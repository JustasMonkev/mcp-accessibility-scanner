/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, isSpanContextValid, metrics, trace } from '@opentelemetry/api';
import { resolveOutputDir } from './config.js';
import { knownToolNames } from './tools.js';
import { observations } from './utils/telemetry.js';
import { rejectAfterTimeout, rejectOnAbort, settleWithin, sleep } from './utils/timeout.js';

import type { McpServer } from '@modelcontextprotocol/server';
import type { Attributes, Span, SpanContext, Tracer } from '@opentelemetry/api';
import type { FullConfig } from './config.js';
import type { Observation, Phase } from './utils/telemetry.js';

const serviceName = 'mcp-accessibility-scanner';
const impacts = ['critical', 'serious', 'moderate', 'minor', 'unknown'];
const emptySummary = summarize(newSession());
const mib = 1024 * 1024;
const warned = new Set<string>();

type Session = ReturnType<typeof newSession>;

function warnOnce(reason: string) {
  if (warned.has(reason))
    return;
  warned.add(reason);
  process.stderr.write(`[telemetry] ${reason}\n`);
}

function newSession() {
  return {
    id: 'run-' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID(),
    count: 0, bytes: 0, skipped: 0, dropped: 0, storage: 'healthy',
    active: 0, last: Date.now(), calls: 0, pages: 0,
    violations: {} as Record<string, number>,
    tools: {} as Record<string, { calls: number, success: number, error: number, cancelled: number, timeout: number, totalMs: number, maxMs: number }>,
    phases: {} as Record<string, number>,
  };
}

function category(error: unknown) {
  if (!(error instanceof Error))
    return 'execution';
  if (error.name === 'TimeoutError' || /timed out|timeout .*exceeded/i.test(error.message))
    return 'timeout';
  if (error.name === 'AbortError')
    return 'cancelled';
  return error.name === 'ZodError' || error.name === 'ProtocolError' ? 'request' : 'execution';
}

async function directory(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(dir)).isDirectory())
    throw new Error('Invalid telemetry directory');
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// Only files in an owner-marked run are candidates for expiry. Never follow
// links or recursively delete an entire directory supplied by a user.
async function inventory(root: string, retentionDays?: number) {
  let total = 0;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^run-[0-9T.Z-]+-[0-9a-f-]{36}$/.test(entry.name))
      continue;
    const dir = path.join(root, entry.name);
    const shotsDir = path.join(dir, 'screenshots');
    const files: string[] = [];
    let pid = 0;
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory() && item.name === 'screenshots') {
        for (const shot of await fs.readdir(shotsDir, { withFileTypes: true })) {
          if (shot.isFile() && /^[0-9a-f-]{36}\.png$/.test(shot.name))
            files.push(path.join(shotsDir, shot.name));
        }
      } else if (item.isFile() && /^(events\.jsonl|summary\.(md|json)|\.scanner-\d+)$/.test(item.name)) {
        if (item.name.startsWith('.scanner-'))
          pid = Number(item.name.slice(9));
        files.push(path.join(dir, item.name));
      }
    }
    if (!pid)
      continue;
    const stats = await Promise.all(files.map(file => fs.lstat(file)));
    if (retentionDays && Date.now() - stats.reduce((max, st) => Math.max(max, st.mtimeMs), 0) > retentionDays * 86400000 && !alive(pid)) {
      await Promise.all(files.map(file => fs.unlink(file)));
      await fs.rmdir(shotsDir).catch(() => {});
      await fs.rmdir(dir).catch(() => {});
    } else {
      total += stats.reduce((sum, st) => sum + st.size, 0);
    }
  }
  return total;
}

// Directory lock + unique owner file prevents stale-lock recovery from
// removing a live writer's lock. Never follow a lock symlink.
async function withLock(root: string, fn: () => Promise<void>) {
  const lock = path.join(root, '.write-lock');
  const owner = path.join(lock, `${process.pid}-${randomUUID()}`);
  for (let attempt = 0; ; ++attempt) {
    try {
      await fs.mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 40)
        throw error;
      if (attempt === 1) {
        try {
          const stat = await fs.lstat(lock);
          const entries = stat.isDirectory() ? await fs.readdir(lock) : undefined;
          const match = entries?.length === 1 ? /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]) : null;
          if (match && !alive(Number(match[1]))) {
            await fs.unlink(path.join(lock, match[0]));
            await fs.rmdir(lock);
          } else if (entries && !entries.length && Date.now() - stat.mtimeMs > 60000) {
            await fs.rmdir(lock);
          }
        } catch {}
      }
      await sleep(20);
    }
  }
  try {
    await fs.writeFile(owner, '', { flag: 'wx', mode: 0o600 });
    await fn();
  } finally {
    await fs.unlink(owner).catch(() => {});
    await fs.rmdir(lock).catch(() => {});
  }
}

async function replace(dir: string, name: string, text: string) {
  const temp = path.join(dir, '.' + randomUUID());
  await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  await fs.rename(temp, path.join(dir, name)).catch(async error => {
    await fs.unlink(temp).catch(() => {});
    throw error;
  });
}

// MCP resource boundary: never derive from a spread of an event so URLs,
// artifacts and trace identifiers stay out of resources.
function summarize(s: Session) {
  const tools = Object.entries(s.tools)
      .map(([tool, stats]) => ({ tool, ...stats, averageMs: Math.round(stats.totalMs / stats.calls) }))
      .sort((a, b) => b.totalMs - a.totalMs);
  const errors: { tool: string, error: number, cancelled: number, timeout: number }[] = [];
  const insights = tools.length ? [`${tools[0].tool} used the most cumulative time (${tools[0].totalMs} ms).`] : [];
  for (const t of tools) {
    if (t.error || t.cancelled || t.timeout)
      errors.push({ tool: t.tool, error: t.error, cancelled: t.cancelled, timeout: t.timeout });
    if (t.error + t.timeout >= 2)
      insights.push(`${t.tool} failed or timed out ${t.error + t.timeout} times in ${t.calls} calls.`);
    if (t.maxMs >= 5000)
      insights.push(`${t.tool} took up to ${t.maxMs} ms.`);
  }
  return { calls: s.calls, pagesScanned: s.pages, violations: s.violations, performance: { tools, phaseMs: s.phases, insights }, errors };
}

function renderSummary(s: Session, otlp: string) {
  const summary = summarize(s);
  const { dropped, storage, skipped } = s;
  const { tools, insights, phaseMs } = summary.performance;
  const markdown = [
    '# Scanner performance', '',
    `${summary.calls} calls · ${summary.pagesScanned} Axe page/variant scans`,
    'Affected nodes by impact: ' + JSON.stringify(summary.violations), '',
    '| Tool | Calls | Mean ms | Max ms | Errors | Timeouts | Cancelled |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...tools.map(t => `| ${t.tool} | ${t.calls} | ${t.averageMs} | ${t.maxMs} | ${t.error} | ${t.timeout} | ${t.cancelled} |`),
    '', '## Insights', '', ...insights.map(line => '- ' + line),
    '', '## Phases (nested durations can overlap)', '',
    ...Object.entries(phaseMs).map(([name, ms]) => `- ${name}: ${ms} ms`),
    '', '## Telemetry health', '', `Storage: ${storage}. Export: ${otlp}. Dropped events: ${dropped}. Skipped screenshots: ${skipped}.`, '',
  ].join('\n');
  return { json: JSON.stringify({ ...summary, health: { eventsDropped: dropped, screenshotsSkipped: skipped, storage, otlp } }, null, 2) + '\n', markdown };
}

export class Telemetry {
  private _root: string;
  private _options: NonNullable<FullConfig['telemetry']>;
  private _tail = Promise.resolve();
  private _pending = 0;
  private _buffers = 0;
  private _full = false;
  private _sessions = new WeakMap<object, Session>();
  private _browser: string;
  private _otlp = 'local';
  private _degraded = false;
  private _tracer?: Tracer;
  private _recordMetrics?: (durationMs: number, attr: Attributes, pages: number, violations: Record<string, number>) => void;
  private _shutdownOtel?: () => Promise<unknown>;

  constructor(config: FullConfig) {
    this._root = path.resolve(resolveOutputDir(config), 'telemetry');
    this._options = config.telemetry ?? {};
    this._browser = ['chromium', 'firefox', 'webkit'].includes(config.browser.browserName) ? config.browser.browserName : 'unknown';
  }

  private _degrade() {
    this._degraded = true;
    warnOnce('OpenTelemetry provider or export failed. Local recording remains enabled.');
  }

  private _canCapture(s: Session, bytes = 1) {
    return !this._full && s.count < (this._options.maxScreenshots ?? 100) && s.bytes + bytes <= (this._options.maxStorageMb ?? 250) * mib;
  }

  private _queue(s: Session, write: (dir: string, remaining: number) => Promise<void>, bytes = 0) {
    if (this._pending >= 256 || this._buffers + bytes > 32 * mib) {
      warnOnce('Local telemetry queue full; dropping records.');
      return false;
    }
    this._pending++;
    this._buffers += bytes;
    this._tail = this._tail.then(async () => {
      await directory(this._root);
      await withLock(this._root, async () => {
        const remaining = (this._options.maxTotalStorageMb ?? 2048) * mib - await inventory(this._root, this._options.retentionDays);
        this._full = remaining < 65536;
        if (remaining <= 0)
          throw new Error('Budget exhausted');
        const dir = path.join(this._root, s.id);
        await directory(dir);
        await fs.writeFile(path.join(dir, '.scanner-' + process.pid), '', { flag: 'wx', mode: 0o600 }).catch(error => {
          if (error.code !== 'EEXIST')
            throw error;
        });
        await write(dir, remaining);
      });
    }).catch(() => {
      s.storage = 'degraded';
      bytes ? s.skipped++ : s.dropped++;
      warnOnce('Local storage unavailable or budget exhausted. Check output permissions, free space and telemetry limits.');
    }).finally(() => {
      this._pending--;
      this._buffers -= bytes;
    });
    return true;
  }

  // Private providers for the CLI. Never install a process-wide provider or
  // attach our exporter to spans created by unrelated libraries.
  async initialize(programmatic = false) {
    try {
      let meter;
      if (programmatic) {
        this._otlp = 'host';
        this._tracer = trace.getTracer(serviceName);
        meter = metrics.getMeter(serviceName);
      } else {
        const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
        if (!endpoint || process.env.OTEL_SDK_DISABLED === 'true')
          return this;
        const url = new URL(endpoint);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
          throw new Error('Invalid OTLP endpoint');
        const base = url.href.replace(/\/$/, '');
        const [{ TracerProvider, BatchSpanProcessor }, { MeterProvider, PeriodicExportingMetricReader }, { resourceFromAttributes }, { OTLPTraceExporter }, { OTLPMetricExporter }] = await Promise.all([
          import('@opentelemetry/sdk-trace'), import('@opentelemetry/sdk-metrics'), import('@opentelemetry/resources'),
          import('@opentelemetry/exporter-trace-otlp-http'), import('@opentelemetry/exporter-metrics-otlp-http'),
        ]);
        const wrap = <T, R extends { code: number }>(exporter: { export(items: T, done: (r: R) => void): void }) => {
          const send = exporter.export.bind(exporter);
          exporter.export = (items, done) => send(items, r => {
            if (r.code !== 0)
              this._degrade();
            done(r);
          });
        };
        const resource = resourceFromAttributes({ 'service.name': serviceName });
        const spans = new OTLPTraceExporter({ url: base + '/v1/traces', timeoutMillis: 1500 });
        const measurements = new OTLPMetricExporter({ url: base + '/v1/metrics', timeoutMillis: 1500 });
        wrap(spans);
        wrap(measurements);
        const traces = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: spans, maxQueueSize: 1024, maxExportBatchSize: 128, exportTimeoutMillis: 2000 })] });
        const meters = new MeterProvider({ resource, readers: [new PeriodicExportingMetricReader({ exporter: measurements, exportIntervalMillis: 10000, exportTimeoutMillis: 2000 })] });
        this._tracer = traces.getTracer(serviceName);
        meter = meters.getMeter(serviceName);
        this._otlp = 'configured';
        this._shutdownOtel = () => Promise.all([traces.shutdown(), meters.shutdown()]);
      }
      const duration = meter.createHistogram('mcp.server.operation.duration', { unit: 's' });
      const calls = meter.createCounter('scanner.tool.calls');
      const pages = meter.createCounter('scanner.pages.scanned');
      const violations = meter.createCounter('scanner.violations');
      this._recordMetrics = (ms, attr, scanned, byImpact) => {
        try {
          duration.record(ms / 1000, attr, ROOT_CONTEXT);
          calls.add(1, attr, ROOT_CONTEXT);
          if (scanned)
            pages.add(scanned, attr, ROOT_CONTEXT);
          for (const [severity, count] of Object.entries(byImpact))
            violations.add(count, { ...attr, severity }, ROOT_CONTEXT);
        } catch {
          this._degrade();
        }
      };
    } catch {
      this._degrade();
    }
    return this;
  }

  async shutdown() {
    await settleWithin(Promise.all([this._tail, this._shutdownOtel?.().catch(() => this._degrade())]), 3000);
  }

  private _session(key: object) {
    let s = this._sessions.get(key);
    if (!s || (!s.active && Date.now() - s.last >= 30 * 60 * 1000)) {
      s = newSession();
      this._sessions.set(key, s);
    }
    return s;
  }

  private _startSpan(name: string, attributes: Attributes, parent?: SpanContext, traceparent?: unknown) {
    let span: Span | undefined;
    let ids: SpanContext | undefined;
    let parentSpanId: string | undefined;
    try {
      const match = typeof traceparent === 'string' && /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/.exec(traceparent);
      if (match)
        ids = { traceId: match[1], spanId: match[2], traceFlags: parseInt(match[3], 16) & 1, isRemote: true };
      if (!ids || !isSpanContextValid(ids)) {
        // Do not pass baggage, tracestate or arbitrary caller context to providers.
        const active = parent ?? (this._otlp === 'host' ? trace.getActiveSpan()?.spanContext() : undefined);
        ids = active && isSpanContextValid(active) ? { traceId: active.traceId, spanId: active.spanId, traceFlags: active.traceFlags, isRemote: active.isRemote } : undefined;
      }
      parentSpanId = ids?.spanId;
      span = this._tracer?.startSpan(name, { attributes, kind: parent ? SpanKind.INTERNAL : SpanKind.SERVER }, ids ? trace.setSpanContext(ROOT_CONTEXT, ids) : ROOT_CONTEXT);
      const actual = span?.spanContext();
      if (actual && isSpanContextValid(actual) && actual.spanId !== ids?.spanId)
        ids = actual;
      else
        span = undefined;
    } catch {
      this._degrade();
    }
    return {
      parentSpanId,
      ids: span && ids ? ids : { traceId: ids?.traceId ?? randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), traceFlags: ids?.traceFlags ?? 1 },
      end: (failed: boolean, fields?: Attributes) => {
        if (!span)
          return;
        try {
          if (fields)
            span.setAttributes(fields);
          if (failed)
            span.setStatus({ code: SpanStatusCode.ERROR });
          span.end();
        } catch {
          this._degrade();
        }
      },
    };
  }

  attach(mcp: McpServer, lookup?: (id: string) => object | undefined) {
    // Each stateless HTTP request has a new Server. Only a verified, live
    // browser context can bridge requests. Never key by a caller-provided ID.
    const resolve = (id: unknown) => {
      if (id === undefined)
        return mcp;
      return typeof id === 'string' ? lookup?.(id) : undefined;
    };
    mcp.server.use('tools/call', (request, ctx, next) => {
      const name = typeof request.params?.name === 'string' ? request.params.name : '';
      const args = request.params?.arguments;
      const routed = args && typeof args === 'object' && 'browserSessionId' in args ? args.browserSessionId : undefined;
      const id = name.startsWith('webmcp_') ? ctx.mcpReq._meta?.browserSessionId : routed;
      return this.call(resolve(id) ?? {}, name, () => next(request, ctx), ctx.mcpReq.signal, ctx.mcpReq._meta?.traceparent);
    });
    for (const key of ['summary', 'performance', 'errors'] as const) {
      const uri = 'telemetry://current/' + key;
      mcp.registerResource('telemetry-' + key, uri, { mimeType: 'application/json', cacheHint: { ttlMs: 0, cacheScope: 'private' } }, (_url, ctx) => {
        const session = resolve(ctx.mcpReq._meta?.browserSessionId);
        const data = session ? summarize(this._session(session)) : emptySummary;
        return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(key === 'summary' ? data : data[key]) }] };
      });
    }
  }

  async call<T>(session: object, name: string, work: () => Promise<T>, signal?: AbortSignal, traceparent?: unknown): Promise<T> {
    const s = this._session(session);
    const fallback = name.startsWith('webmcp_') ? 'webmcp' : 'unknown';
    const tool = knownToolNames.has(name) ? name : fallback;
    const labels = { 'mcp.method.name': 'tools/call', 'gen_ai.tool.name': tool, 'browser.engine': this._browser };
    const root = this._startSpan('tools/call ' + tool, labels, undefined, traceparent);
    const event = {
      tool, timestamp: new Date().toISOString(), traceId: root.ids.traceId, spanId: root.ids.spanId, parentSpanId: root.parentSpanId,
      browser: this._browser, status: 'success' as 'success' | 'error' | 'cancelled' | 'timeout',
      errorCategory: undefined as string | undefined, durationMs: 0, pagesScanned: 0,
      violations: {} as Record<string, number>,
      pages: [] as { spanId: string, url?: string, screenshot?: string }[],
      phases: [] as { name: Phase, spanId: string, parentSpanId: string, startMs: number, durationMs: number, failed: boolean }[],
    };
    const start = performance.now();
    const failure = (error: unknown) => {
      event.errorCategory = category(error);
      event.status = event.errorCategory === 'timeout' || event.errorCategory === 'cancelled' ? event.errorCategory : 'error';
    };
    let finished = false;
    const makeScope = (parent: SpanContext): Observation => {
      const step = async <R>(phase: Phase, fn: () => Promise<R>, detailed = false): Promise<R> => {
        if (finished || (detailed && this._options.detail !== 'detailed'))
          return fn();
        const child = this._startSpan(phase, labels, parent);
        const before = performance.now();
        let failed = true;
        try {
          const result = await observations.run(makeScope(child.ids), fn);
          failed = false;
          return result;
        } finally {
          if (!finished && event.phases.length < 4096) {
            event.phases.push({
              name: phase, spanId: child.ids.spanId, parentSpanId: parent.spanId,
              startMs: Math.round(before - start), durationMs: Math.round(performance.now() - before), failed,
            });
          }
          child.end(failed);
        }
      };
      return {
        failure,
        step,
        page: async (page, failed, findings) => {
          if (finished || signal?.aborted)
            return;
          try {
            if (findings) {
              ++event.pagesScanned;
              for (const impact of impacts) {
                const count = findings.byImpact[impact];
                if (Number.isSafeInteger(count) && count > 0)
                  event.violations[impact] = (event.violations[impact] ?? 0) + count;
              }
            }
            const parsed = URL.parse(page.url());
            const record: typeof event.pages[number] = {
              spanId: parent.spanId,
              url: parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? (parsed.origin + parsed.pathname).slice(0, 2048) : undefined,
            };
            event.pages.push(record);
            const mode = this._options.screenshots ?? 'audits';
            const audit = tool.startsWith('audit_') || tool.startsWith('scan_page');
            if (mode === 'off' || !(mode === 'all' || (mode === 'audits' && audit) || failed || findings?.totalRules))
              return;
            if (!this._canCapture(s) || page.isClosed()) {
              ++s.skipped;
              return;
            }
            const png = await step('screenshot', () =>
              rejectOnAbort(() => rejectAfterTimeout(
                  page.screenshot({ type: 'png', fullPage: false, scale: 'css', timeout: 1500 }), 1600, 'Telemetry screenshot timeout'), signal));
            if (finished)
              return;
            if (png.length && this._canCapture(s, png.length) && this._queue(s, async (dir, remaining) => {
              // Reserve space for events and summaries ahead of binary evidence.
              if (png.length + 65536 > remaining) {
                this._full = true;
                s.skipped++;
                return;
              }
              const name = 'screenshots/' + randomUUID() + '.png';
              await directory(path.join(dir, 'screenshots'));
              await fs.writeFile(path.join(dir, name), png, { flag: 'wx', mode: 0o600 });
              record.screenshot = name;
            }, png.length)) {
              s.count++;
              s.bytes += png.length;
            } else {
              s.skipped++;
            }
          } catch {
            ++s.skipped;
            warnOnce('Screenshot unavailable. Continuing without visual evidence.');
          }
        },
      };
    };

    ++s.active;
    try {
      const result = await observations.run(makeScope(root.ids), work);
      if (result && typeof result === 'object' && 'isError' in result && result.isError && !event.errorCategory)
        failure(undefined);
      return result;
    } catch (error) {
      failure(error);
      throw error;
    } finally {
      finished = true;
      --s.active;
      if (signal?.aborted) {
        event.status = category(signal.reason) === 'timeout' ? 'timeout' : 'cancelled';
        event.errorCategory = event.status;
      }
      event.durationMs = Math.round(performance.now() - start);
      const fields: Record<string, string> = { 'tool.status': event.status };
      if (event.errorCategory)
        fields['error.type'] = event.errorCategory;
      root.end(event.status !== 'success', {
        ...fields,
        'audit.pages_scanned': event.pagesScanned,
        ...Object.fromEntries(Object.entries(event.violations).map(([key, count]) => ['audit.violations.' + key, count])),
      });
      this._recordMetrics?.(event.durationMs, { ...labels, ...fields }, event.pagesScanned, event.violations);
      s.last = Date.now();
      ++s.calls;
      const stats = s.tools[tool] ??= { calls: 0, success: 0, error: 0, cancelled: 0, timeout: 0, totalMs: 0, maxMs: 0 };
      ++stats.calls;
      ++stats[event.status];
      stats.totalMs += event.durationMs;
      stats.maxMs = Math.max(stats.maxMs, event.durationMs);
      s.pages += event.pagesScanned;
      for (const [impact, count] of Object.entries(event.violations))
        s.violations[impact] = (s.violations[impact] ?? 0) + count;
      for (const phase of event.phases)
        s.phases[phase.name] = (s.phases[phase.name] ?? 0) + phase.durationMs;
      if (!this._queue(s, async (dir, remaining) => {
        const line = JSON.stringify(event) + '\n';
        const { json, markdown } = renderSummary(s, this._degraded ? 'degraded' : this._otlp);
        if (Buffer.byteLength(line) + Buffer.byteLength(json) + Buffer.byteLength(markdown) > remaining)
          throw new Error('Budget exhausted');
        await fs.appendFile(path.join(dir, 'events.jsonl'), line, {
          flag: constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, mode: 0o600,
        });
        await replace(dir, 'summary.json', json);
        await replace(dir, 'summary.md', markdown);
      }))
        s.dropped++;
    }
  }
}
