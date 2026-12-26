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
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, isSpanContextValid, metrics, trace } from '@opentelemetry/api';
import { resolveOutputDir, type FullConfig } from '@/config';
import { knownToolNames } from '@/tools';
import { logUnhandledError } from '@/utils/log';
import { measure, observations, warnOnce, type Findings, type Observation, type ObservedPage, type Phase } from '@/utils/telemetry';
import { rejectAfterTimeout, settleWithin, sleep } from '@/utils/timeout';
import { isHttpUrl } from '@/utils/url/httpUrl';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Attributes, SpanContext, Tracer } from '@opentelemetry/api';

const serviceName = 'mcp-accessibility-scanner';
const impacts = ['critical', 'serious', 'moderate', 'minor', 'unknown'];
const mib = 1024 * 1024;
const tempSummaryRe = /^\.scanner-summary-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

type PageEvidence = { spanId: string, url?: string, screenshot?: string };
type ToolCall = {
  session: Session; images: Map<PageEvidence, Buffer>; requestedImages: number; labels: Attributes; signal?: AbortSignal;
  root: { ids: SpanContext, start: number, end(failed: boolean, fields?: Attributes): void };
  event: {
    tool: string; timestamp: string; traceId: string; spanId: string; parentSpanId?: string; browser: string;
    status: 'success' | 'error' | 'cancelled' | 'timeout'; errorCategory?: string; durationMs: number;
    pagesScanned: number; violations: Record<string, number>; pages: PageEvidence[];
    phases: { name: Phase, spanId: string, parentSpanId: string, startMs: number, durationMs: number, failed: boolean }[];
  };
};

const errCode = (error: unknown) => error instanceof Error && 'code' in error ? String(error.code) : undefined;
const isContention = (error: unknown) => ['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(errCode(error) ?? '');
const lstatOrNone = (filePath: string) => fs.lstat(filePath).catch(() => undefined);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return errCode(error) !== 'ESRCH'; } };
const addCount = (map: Record<string, number>, key: string, delta: number) => { map[key] = (map[key] ?? 0) + delta; };
const bestEffort = <T>(fn: () => T, onErr = () => warnOnce('Telemetry unavailable. Continuing without this measurement.')) => {
  try { return fn(); } catch { onErr(); }
};

function category(error: unknown, signal?: AbortSignal) {
  const reason = signal?.aborted ? signal.reason : error;
  if (reason instanceof Error && (reason.name === 'TimeoutError' || /timed out|timeout .*exceeded/i.test(reason.message)))
    return 'timeout';
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
    return 'cancelled';
  return error instanceof Error && (error.name === 'ZodError' || error.name === 'ProtocolError') ? 'request' : 'execution';
}

class Session {
  readonly id = `run-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`;
  usage = { count: 0, bytes: 0 };
  skipped = 0;
  dropped = 0;
  storage = 'healthy';
  last = Date.now();
  private _pages = 0;
  private _violations: Record<string, number> = {};
  private _phases: Record<string, number> = {};
  private _tools: Record<string, { calls: number, success: number, error: number, cancelled: number, timeout: number, totalMs: number, maxMs: number }> = {};

  record(event: ToolCall['event']) {
    this.last = Date.now();
    const stats = this._tools[event.tool] ??= { calls: 0, success: 0, error: 0, cancelled: 0, timeout: 0, totalMs: 0, maxMs: 0 };
    ++stats.calls;
    ++stats[event.status];
    stats.totalMs += event.durationMs;
    stats.maxMs = Math.max(stats.maxMs, event.durationMs);
    this._pages += event.pagesScanned;
    for (const [impact, count] of Object.entries(event.violations))
      addCount(this._violations, impact, count);
    for (const { name, durationMs } of event.phases)
      addCount(this._phases, name, durationMs);
  }

  summary() {
    const tools = Object.entries(this._tools).map(([tool, stats]) => ({ tool, ...stats, averageMs: Math.round(stats.totalMs / stats.calls) })).sort((a, b) => b.totalMs - a.totalMs);
    const errors = tools.flatMap(({ tool, error, cancelled, timeout }) => error || cancelled || timeout ? [{ tool, error, cancelled, timeout }] : []);
    const insights = tools.length ? [`${tools[0].tool} used the most cumulative time (${tools[0].totalMs} ms).`] : [];
    for (const entry of tools) {
      entry.error + entry.timeout >= 2 && insights.push(`${entry.tool} failed or timed out ${entry.error + entry.timeout} times in ${entry.calls} calls.`);
      entry.maxMs >= 5000 && insights.push(`${entry.tool} took up to ${entry.maxMs} ms.`);
    }
    return { calls: tools.reduce((total, entry) => total + entry.calls, 0), pagesScanned: this._pages, violations: { ...this._violations }, performance: { tools, phaseMs: { ...this._phases }, insights }, errors };
  }

  render(otlp: string, skipped = this.skipped, summary = this.summary()) {
    const { tools, insights, phaseMs } = summary.performance;
    const markdown = [
      '# Scanner performance', '', `${summary.calls} calls · ${summary.pagesScanned} Axe page/variant scans`,
      `Affected nodes by impact: ${JSON.stringify(summary.violations)}`, '',
      '| Tool | Calls | Mean ms | Max ms | Errors | Timeouts | Cancelled |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
      ...tools.map(entry => `| ${entry.tool} | ${entry.calls} | ${entry.averageMs} | ${entry.maxMs} | ${entry.error} | ${entry.timeout} | ${entry.cancelled} |`),
      '', '## Insights', '', ...insights.map(line => `- ${line}`),
      '', '## Phases (nested durations can overlap)', '', ...Object.entries(phaseMs).map(([name, ms]) => `- ${name}: ${ms} ms`),
      '', '## Telemetry health', '', `Storage: ${this.storage}. Export: ${otlp}. Dropped events: ${this.dropped}. Skipped screenshots: ${skipped}.`, '',
    ].join('\n');
    const json = JSON.stringify({ ...summary, health: { eventsDropped: this.dropped, screenshotsSkipped: skipped, storage: this.storage, otlp } }, null, 2) + '\n';
    return { json, markdown, bytes: Buffer.byteLength(json) + Buffer.byteLength(markdown) };
  }
}

const emptySummary = new Session().summary();

export class Telemetry {
  private readonly _root: string;
  private readonly _options: NonNullable<FullConfig['telemetry']>;
  private readonly _browser: string;
  private _sessions = new WeakMap<WeakKey, Session>();
  private _active = new Set<ToolCall>();
  private _idle = Promise.withResolvers<void>();
  private _shutdown?: Promise<void>;
  private _otlp = 'local';
  private _degraded = false;
  private _tracer?: Tracer;
  private _recordMetrics?: (event: ToolCall['event'], attributes: Attributes) => void;
  private _shutdownOtel?: () => Promise<unknown>;
  private _spanSessions = new WeakMap<object, Session>();
  private _metricSessions = new Set<Session>();
  private _pendingExports = new Set<Set<Session>>();
  private _buffered = 0;
  private _pending = 0;
  private _tail = Promise.resolve();

  constructor(config: FullConfig) {
    this._options = config.telemetry ?? {};
    this._root = path.resolve(resolveOutputDir(config), 'telemetry');
    this._browser = ['chromium', 'firefox', 'webkit'].includes(config.browser.browserName) ? config.browser.browserName : 'unknown';
  }

  private _degrade = () => {
    this._degraded = true;
    warnOnce('OpenTelemetry provider or export failed. Local recording remains enabled.');
  };

  async initialize(programmatic = false) {
    try {
      const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ?? '';
      if (!programmatic && (!endpoint || process.env.OTEL_SDK_DISABLED === 'true'))
        return this;
      let traces: Pick<typeof trace, 'getTracer'> = trace;
      let meters: Pick<typeof metrics, 'getMeter'> = metrics;
      if (!programmatic) {
        const url = new URL(endpoint);
        if (!isHttpUrl(url) || url.username || url.password || url.search || url.hash)
          throw new Error('Invalid OTLP endpoint');
        const base = url.href.replace(/\/$/, '');
        const [{ TracerProvider, BatchSpanProcessor }, { MeterProvider, PeriodicExportingMetricReader }, { resourceFromAttributes }, { OTLPTraceExporter }, { OTLPMetricExporter }] = await Promise.all([
          import('@opentelemetry/sdk-trace'), import('@opentelemetry/sdk-metrics'), import('@opentelemetry/resources'),
          import('@opentelemetry/exporter-trace-otlp-http'), import('@opentelemetry/exporter-metrics-otlp-http'),
        ]);
        const wrap = <T, R extends { code: number }>(exporter: { export(items: T, done: (result: R) => void): void }, sessionsFor: (items: T) => Set<Session>) => {
          const send = exporter.export.bind(exporter);
          exporter.export = (items, done) => {
            const batch = sessionsFor(items);
            batch.size && this._pendingExports.add(batch);
            send(items, result => { result.code === 0 ? this._pendingExports.delete(batch) : this._degrade(); done(result); });
          };
        };
        const resource = resourceFromAttributes({ 'service.name': serviceName });
        const spans = new OTLPTraceExporter({ url: `${base}/v1/traces`, timeoutMillis: 1500 });
        const measurements = new OTLPMetricExporter({ url: `${base}/v1/metrics`, timeoutMillis: 1500 });
        wrap(spans, items => new Set(items.flatMap(span => { const session = this._spanSessions.get(span); return session ? [session] : []; })));
        wrap(measurements, () => { const sessions = this._metricSessions; this._metricSessions = new Set(); return sessions; });
        const tp = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: spans, maxQueueSize: 1024, maxExportBatchSize: 128, exportTimeoutMillis: 2000 })] });
        const mp = new MeterProvider({ resource, readers: [new PeriodicExportingMetricReader({ exporter: measurements, exportIntervalMillis: 10000, exportTimeoutMillis: 2000 })] });
        this._shutdownOtel = () => Promise.all([tp.shutdown().catch(this._degrade), mp.shutdown().catch(this._degrade)]);
        traces = tp;
        meters = mp;
      }
      this._otlp = programmatic ? 'host' : 'configured';
      this._tracer = traces.getTracer(serviceName);
      const meter = meters.getMeter(serviceName);
      const duration = meter.createHistogram('mcp.server.operation.duration', { unit: 's' });
      const [calls, pages, violations] = ['scanner.tool.calls', 'scanner.pages.scanned', 'scanner.violations'].map(name => meter.createCounter(name));
      this._recordMetrics = (event, attr) => bestEffort(() => {
        duration.record(event.durationMs / 1000, attr, ROOT_CONTEXT);
        calls.add(1, attr, ROOT_CONTEXT);
        event.pagesScanned && pages.add(event.pagesScanned, attr, ROOT_CONTEXT);
        for (const [severity, count] of Object.entries(event.violations))
          violations.add(count, { ...attr, severity }, ROOT_CONTEXT);
      }, this._degrade);
    } catch {
      this._degrade();
    }
    return this;
  }

  shutdown() { return this._shutdown ??= settleWithin(this._drain(), 3000); }

  private async _drain() {
    if (this._active.size) {
      await settleWithin(this._idle.promise, 1000);
      for (const call of this._active) {
        call.event.errorCategory = 'cancelled';
        this._finish(call);
      }
    }
    await Promise.all([this._tail, this._shutdownOtel?.()]);
    const failed = this._degraded ? new Set([...this._metricSessions, ...[...this._pendingExports].flatMap(b => [...b])]) : undefined;
    if (!failed?.size)
      return;
    try {
      await this._locked(async () => {
        const limit = (this._options.maxTotalStorageMb ?? 2048) * mib;
        let remaining = 0;
        for (const session of failed) {
          const dir = path.join(this._root, session.id);
          if (!(await lstatOrNone(dir))?.isDirectory() || !(await lstatOrNone(path.join(dir, `.scanner-${process.pid}`)))?.isFile())
            continue;
          const rendered = session.render('degraded');
          if (remaining < rendered.bytes)
            remaining = limit - await inventory(this._root);
          await writeSummaries(dir, session, rendered, remaining);
          remaining -= rendered.bytes;
        }
      });
    } catch {
      warnOnce('Could not update telemetry summaries.');
    }
  }

  private _session(key: WeakKey) {
    let session = this._sessions.get(key);
    if (!session || (Date.now() - session.last >= 30 * 60 * 1000 && !this._active.values().some(call => call.session === session)))
      this._sessions.set(key, session = new Session());
    return session;
  }

  private _parent(traceparent: unknown): SpanContext | undefined {
    const match = typeof traceparent === 'string' && /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/.exec(traceparent);
    const remote = match ? { traceId: match[1], spanId: match[2], traceFlags: parseInt(match[3], 16) & 1, isRemote: true } : undefined;
    if (remote && isSpanContextValid(remote))
      return remote;
    const active = this._otlp === 'host' ? trace.getActiveSpan()?.spanContext() : undefined;
    if (active && isSpanContextValid(active))
      return { traceId: active.traceId, spanId: active.spanId, traceFlags: active.traceFlags, isRemote: active.isRemote };
  }

  private _startSpan(session: Session, name: string, attributes: Attributes, parent?: SpanContext, kind = SpanKind.INTERNAL) {
    const start = performance.now();
    const span = bestEffort(() => {
      const handle = this._tracer?.startSpan(name, { attributes, kind }, parent ? trace.setSpanContext(ROOT_CONTEXT, parent) : ROOT_CONTEXT);
      const ids = handle?.spanContext();
      if (!handle || !ids || !isSpanContextValid(ids) || ids.spanId === parent?.spanId)
        return;
      this._otlp === 'configured' && !this._degraded && this._spanSessions.set(handle, session);
      return { handle, ids };
    }, this._degrade);
    return {
      start,
      ids: span?.ids ?? { traceId: parent?.traceId ?? randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), traceFlags: parent?.traceFlags ?? 1 },
      end: (failed: boolean, fields?: Attributes) => span && bestEffort(() => {
        fields && span.handle.setAttributes(fields);
        failed && span.handle.setStatus({ code: SpanStatusCode.ERROR });
        span.handle.end();
      }, this._degrade),
    };
  }

  attach(mcp: McpServer, lookup?: (id: string) => object | undefined) {
    const resolve = (id: unknown) => id === undefined ? mcp : (typeof id === 'string' && lookup?.(id)) || undefined;
    mcp.server.use('tools/call', (request, ctx, next) => {
      const name = typeof request.params?.name === 'string' ? request.params.name : '';
      const args = request.params?.arguments;
      const routed = args && typeof args === 'object' && 'browserSessionId' in args ? args.browserSessionId : undefined;
      const id = name.startsWith('webmcp_') ? ctx.mcpReq._meta?.browserSessionId : routed;
      return this.call(resolve(id) ?? {}, name, () => next(request, ctx), ctx.mcpReq.signal, ctx.mcpReq._meta?.traceparent);
    });
    for (const key of ['summary', 'performance', 'errors'] as const) {
      const uri = `telemetry://current/${key}`;
      mcp.registerResource(`telemetry-${key}`, uri, { mimeType: 'application/json', cacheHint: { ttlMs: 0, cacheScope: 'private' } }, (_url, ctx) => {
        const session = resolve(ctx.mcpReq._meta?.browserSessionId);
        const data = session ? this._session(session).summary() : emptySummary;
        return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(key === 'summary' ? data : data[key]) }] };
      });
    }
  }

  async call<T>(key: WeakKey, name: string, work: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal, traceparent?: unknown): Promise<T> {
    const call = !this._shutdown && bestEffort((): ToolCall => {
      const session = this._session(key);
      const tool = knownToolNames.has(name) ? name : (name.startsWith('webmcp_') && 'webmcp') || 'unknown';
      const labels = { 'mcp.method.name': 'tools/call', 'gen_ai.tool.name': tool, 'browser.engine': this._browser };
      const parent = bestEffort(() => this._parent(traceparent), this._degrade);
      const root = this._startSpan(session, `tools/call ${tool}`, labels, parent, SpanKind.SERVER);
      return {
        session, labels, signal, root, images: new Map(), requestedImages: 0,
        event: {
          tool, browser: this._browser, timestamp: new Date().toISOString(), traceId: root.ids.traceId, spanId: root.ids.spanId,
          parentSpanId: parent?.spanId, status: 'success', durationMs: 0, pagesScanned: 0, violations: {}, pages: [], phases: [],
        },
      };
    });
    if (!call)
      return work(signal);
    const scope = this._scope(call, call.root.ids);
    this._active.add(call);
    try {
      const result = await observations.run(scope, work, signal);
      if (bestEffort(() => result && typeof result === 'object' && 'isError' in result && result.isError))
        call.event.errorCategory ??= 'execution';
      return result;
    } catch (error) {
      scope.failure(error);
      throw error;
    } finally {
      this._finish(call);
    }
  }

  private _scope(call: ToolCall, parent: SpanContext): Observation {
    return {
      failure: error => { this._active.has(call) && (call.event.errorCategory = bestEffort(() => category(error, call.signal)) ?? 'execution'); },
      step: (phase, work, detailed) => this._step(call, parent, phase, work, detailed),
      page: (...args) => this._page(call, parent.spanId, ...args),
    };
  }

  private async _step<T>(call: ToolCall, parent: SpanContext, phase: Phase, work: () => Promise<T>, detailed = false) {
    const child = this._active.has(call) && (!detailed || this._options.detail === 'detailed')
      ? bestEffort(() => this._startSpan(call.session, phase, call.labels, parent))
      : undefined;
    if (!child)
      return work();
    let failed = true;
    try {
      const result = await observations.run(this._scope(call, child.ids), work);
      failed = false;
      return result;
    } finally {
      child.end(failed);
      this._active.has(call) && call.event.phases.length < 4096 && bestEffort(() => call.event.phases.push({
        name: phase, spanId: child.ids.spanId, parentSpanId: parent.spanId,
        startMs: Math.round(child.start - call.root.start), durationMs: Math.round(performance.now() - child.start), failed,
      }));
    }
  }

  private async _page(call: ToolCall, spanId: string, page: ObservedPage, failed: boolean, findings?: Findings) {
    const { event, session, signal } = call;
    if (!this._active.has(call) || signal?.aborted)
      return;
    try {
      if (findings) {
        ++event.pagesScanned;
        for (const impact of impacts) {
          const count = findings.byImpact[impact];
          Number.isSafeInteger(count) && count > 0 && addCount(event.violations, impact, count);
        }
      }
      const url = URL.parse(page.url());
      const record: PageEvidence = { spanId, ...(url && isHttpUrl(url) ? { url: (url.origin + url.pathname).slice(0, 2048) } : undefined) };
      event.pages.push(record);
      const mode = this._options.screenshots ?? 'audits';
      const audit = event.tool.startsWith('audit_') || event.tool.startsWith('scan_page');
      if (mode === 'off' || !(mode === 'all' || (mode === 'audits' && audit) || failed || findings?.totalRules))
        return;
      ++call.requestedImages;
      if (!this._canCapture(session.usage) || page.isClosed())
        return;
      const png = await measure('screenshot', () => rejectAfterTimeout(
          page.screenshot({ type: 'png', fullPage: false, scale: 'css', timeout: 1500 }), 1600, 'Telemetry screenshot timeout', signal));
      if (this._active.has(call) && png.length && this._buffered + png.length <= 32 * mib && this._canCapture(session.usage, png.length)) {
        call.images.set(record, png);
        this._buffered += png.length;
      }
    } catch {
      warnOnce('Screenshot unavailable. Continuing without visual evidence.');
    }
  }

  private _finish(call: ToolCall) {
    if (!this._active.delete(call))
      return;
    bestEffort(() => {
      const { event, session, labels, root } = call;
      event.durationMs = Math.round(performance.now() - root.start);
      const reason = event.errorCategory;
      if (reason)
        event.status = reason === 'timeout' || reason === 'cancelled' ? reason : 'error';
      const fields: Attributes = { 'tool.status': event.status, ...(reason ? { 'error.type': reason } : undefined) };
      const attrs: Attributes = { ...fields, 'audit.pages_scanned': event.pagesScanned };
      for (const [impact, count] of Object.entries(event.violations))
        attrs[`audit.violations.${impact}`] = count;
      this._otlp === 'configured' && !this._degraded && this._metricSessions.add(session);
      root.end(event.status !== 'success', attrs);
      this._recordMetrics?.(event, { ...labels, ...fields });
      session.record(event);
      this._enqueue(call, this._degraded ? 'degraded' : this._otlp);
    }, () => {
      this._release(call);
      warnOnce('Could not finish telemetry for this call.');
    });
    this._shutdown && !this._active.size && this._idle.resolve();
  }

  private _canCapture = (usage: Session['usage'], bytes = 1) =>
    usage.count < (this._options.maxScreenshots ?? 100) && usage.bytes + bytes <= (this._options.maxStorageMb ?? 250) * mib;

  private _release({ session, images, requestedImages }: ToolCall, saved?: Session['usage']) {
    for (const png of images.values())
      this._buffered -= png.length;
    images.clear();
    session.skipped += requestedImages - (saved ? saved.count - session.usage.count : 0);
    saved ? session.usage = saved : ++session.dropped;
  }

  private _enqueue(record: ToolCall, exportStatus: string) {
    if (this._pending >= 256) {
      this._release(record);
      return warnOnce('Local telemetry queue full; dropping records.');
    }
    ++this._pending;
    this._tail = this._tail.then(() => this._locked(async () => {
      const remaining = (this._options.maxTotalStorageMb ?? 2048) * mib - await inventory(this._root, this._options.retentionDays);
      await this._writeRecord(record, exportStatus, remaining);
    })).catch(() => {
      record.session.storage = 'degraded';
      this._release(record);
      warnOnce('Local storage unavailable or budget exhausted. Check output permissions, free space and telemetry limits.');
    }).finally(() => --this._pending);
  }

  private async _locked(write: () => Promise<void>) {
    await ensureDir(this._root);
    const lock = path.join(this._root, '.write-lock');
    const owner = `${process.pid}-${randomUUID()}`;
    let dir = await fs.mkdtemp(path.join(this._root, '.writer-'));
    try {
      await fs.writeFile(path.join(dir, owner), '', { flag: 'wx', mode: 0o600 });
      for (let attempt = 0; ; ++attempt) {
        try {
          await fs.rename(dir, lock);
          dir = lock;
          break;
        } catch (error) {
          if (attempt >= 40 || !isContention(error))
            throw error;
          if (!attempt && (await lstatOrNone(lock))?.isDirectory()) {
            const entries = await fs.readdir(lock).catch(() => undefined);
            const match = entries?.length === 1 ? /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]) : undefined;
            if (entries?.length === 0 || (match && !alive(Number(match[1])))) {
              match && await fs.unlink(path.join(lock, match[0])).catch(() => {});
              await fs.rmdir(lock).catch(() => {});
            }
          }
          await sleep(20);
        }
      }
      await write();
    } finally {
      await fs.rm(path.join(dir, owner), { force: true }).catch(logUnhandledError);
      await fs.rmdir(dir).catch(logUnhandledError);
    }
  }

  private async _writeRecord(record: ToolCall, exportStatus: string, remaining: number) {
    const { session, event, images } = record;
    const dir = path.join(this._root, session.id);
    const summary = session.summary();
    const reserved = session.render(exportStatus, session.skipped + record.requestedImages, summary);
    remaining -= Buffer.byteLength(JSON.stringify(event)) + 1;
    if (remaining < reserved.bytes)
      throw new Error('Budget exhausted');
    await ensureDir(dir);
    await fs.writeFile(path.join(dir, `.scanner-${process.pid}`), '', { flag: 'wx', mode: 0o600 }).catch(error => {
      if (errCode(error) !== 'EEXIST')
        throw error;
    });
    const usage = { ...session.usage };
    for (const [page, png] of images) {
      const name = `screenshots/${randomUUID()}.png`;
      const size = png.length + Buffer.byteLength(`,"screenshot":"${name}"`);
      if (remaining - size < reserved.bytes || !this._canCapture(usage, png.length))
        continue;
      try {
        await ensureDir(path.join(dir, 'screenshots'));
        await writeArtifact(path.join(dir, name), png);
        page.screenshot = name;
        ++usage.count;
        usage.bytes += png.length;
        remaining -= size;
      } catch {
        session.storage = 'degraded';
        warnOnce('Could not write telemetry screenshot.');
      }
    }
    try {
      await using file = await fs.open(path.join(dir, 'events.jsonl'), constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      const { size } = await file.stat();
      try { await fs.appendFile(file, JSON.stringify(event) + '\n'); } catch (error) { await file.truncate(size); throw error; }
    } catch (error) {
      for (const { screenshot } of images.keys())
        screenshot && await fs.unlink(path.join(dir, screenshot)).catch(logUnhandledError);
      throw error;
    }
    this._release(record, usage);
    await writeSummaries(dir, session, session.render(exportStatus, session.skipped, summary), remaining);
  }
}

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(dir)).isDirectory())
    throw new Error('Invalid telemetry directory');
}

async function writeArtifact(file: string, data: string | Buffer, replace = false) {
  const target = replace ? path.join(path.dirname(file), `.scanner-summary-${randomUUID()}.tmp`) : file;
  const handle = await fs.open(target, 'wx', 0o600);
  try {
    await using created = handle;
    await fs.writeFile(created, data);
    replace && await fs.rename(target, file);
  } catch (error) {
    await fs.unlink(target).catch(() => {});
    throw error;
  }
}

async function writeSummaries(dir: string, session: Session, { json, markdown, bytes }: ReturnType<Session['render']>, remaining: number) {
  try {
    if (bytes > remaining)
      throw new Error('Summary exceeds storage budget');
    for (const [name, content] of [['summary.json', json], ['summary.md', markdown]])
      await writeArtifact(path.join(dir, name), content, true);
  } catch {
    session.storage = 'degraded';
    warnOnce('Could not update telemetry summaries.');
  }
}

async function inventory(root: string, retentionDays?: number) {
  let total = 0;
  const cutoff = retentionDays ? Date.now() - retentionDays * 86400000 : 0;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^run-[0-9T.Z-]+-[0-9a-f-]{36}$/.test(entry.name))
      continue;
    const dir = path.join(root, entry.name);
    const shotsDir = path.join(dir, 'screenshots');
    const owners: string[] = [];
    const files: string[] = [];
    let hasShots = false;
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory() && item.name === 'screenshots')
        hasShots = true;
      else if (item.isFile() && /^\.scanner-\d+$/.test(item.name))
        owners.push(item.name);
      else if (item.isFile() && (/^(events\.jsonl|summary\.(md|json))$/.test(item.name) || tempSummaryRe.test(item.name)))
        files.push(path.join(dir, item.name));
    }
    if (!owners.length)
      continue;
    if (hasShots) {
      for (const shot of await fs.readdir(shotsDir, { withFileTypes: true }))
        shot.isFile() && /^[0-9a-f-]{36}\.png$/.test(shot.name) && files.push(path.join(shotsDir, shot.name));
    }
    const allFiles = [...files, ...owners.map(owner => path.join(dir, owner))];
    const stats = await Promise.all(allFiles.map(file => fs.lstat(file)));
    if (cutoff && owners.length === 1 && stats.every(st => st.mtimeMs < cutoff) && !alive(Number(owners[0].slice(9)))) {
      for (const file of allFiles)
        await fs.unlink(file);
      if (hasShots)
        await fs.rmdir(shotsDir).catch(logUnhandledError);
      await fs.rmdir(dir).catch(logUnhandledError);
    } else {
      total += stats.reduce((sum, st) => sum + st.size, 0);
    }
  }
  return total;
}
