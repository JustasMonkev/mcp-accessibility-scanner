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

import { randomBytes } from 'node:crypto';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, isSpanContextValid, metrics, trace } from '@opentelemetry/api';
import { resolveOutputDir, type FullConfig } from './config.js';
import { Session, TelemetryStorage } from './telemetryStorage.js';
import { knownToolNames } from './tools.js';
import { measure, observations, warnOnce } from './utils/telemetry.js';
import { rejectAfterTimeout, rejectOnAbort, settleWithin } from './utils/timeout.js';

import type { McpServer } from '@modelcontextprotocol/server';
import type { Attributes, SpanContext, Tracer } from '@opentelemetry/api';
import type { PageEvidence, Recording, ToolEvent } from './telemetryStorage.js';
import type { Findings, Observation, ObservedPage, Phase } from './utils/telemetry.js';

const serviceName = 'mcp-accessibility-scanner';
const impacts = ['critical', 'serious', 'moderate', 'minor', 'unknown'];
const emptySummary = new Session().summary();

type ToolCall = Recording & {
  root: { ids: SpanContext, start: number, end(failed: boolean, fields: Attributes): void };
  labels: Attributes;
  signal?: AbortSignal;
};

function bestEffort<T>(record: () => T, onError = () => warnOnce('Telemetry unavailable. Continuing without this measurement.')) {
  try {
    return record();
  } catch {
    onError();
  }
}

function category(error: unknown, signal?: AbortSignal) {
  const reason = signal?.aborted ? signal.reason : error;
  if (reason instanceof Error && (reason.name === 'TimeoutError' || /timed out|timeout .*exceeded/i.test(reason.message)))
    return 'timeout';
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
    return 'cancelled';
  return error instanceof Error && (error.name === 'ZodError' || error.name === 'ProtocolError') ? 'request' : 'execution';
}

export class Telemetry {
  private readonly _storage: TelemetryStorage;
  private readonly _options: NonNullable<FullConfig['telemetry']>;
  private _sessions = new WeakMap<WeakKey, Session>();
  private _active = new Set<ToolCall>();
  private _idle = Promise.withResolvers<void>();
  private _shutdown?: Promise<void>;
  private _browser: string;
  private _otlp = 'local';
  private _degraded = false;
  private _tracer?: Tracer;
  private _recordMetrics?: (event: ToolEvent, attributes: Attributes) => void;
  private _shutdownOtel?: () => Promise<unknown>;
  private _spanSessions = new WeakMap<object, Session>();
  private _metricSessions = new Set<Session>();
  private _pendingExports = new Set<Set<Session>>();

  constructor(config: FullConfig) {
    this._options = config.telemetry ?? {};
    this._storage = new TelemetryStorage(resolveOutputDir(config), this._options);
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
      const { traces, meters } = programmatic ? { traces: trace, meters: metrics } : await this._exporters(endpoint);
      this._otlp = programmatic ? 'host' : 'configured';
      this._tracer = traces.getTracer(serviceName);
      const meter = meters.getMeter(serviceName);
      const duration = meter.createHistogram('mcp.server.operation.duration', { unit: 's' });
      const calls = meter.createCounter('scanner.tool.calls');
      const pages = meter.createCounter('scanner.pages.scanned');
      const violations = meter.createCounter('scanner.violations');
      this._recordMetrics = (event, attr) => bestEffort(() => {
        duration.record(event.durationMs / 1000, attr, ROOT_CONTEXT);
        calls.add(1, attr, ROOT_CONTEXT);
        if (event.pagesScanned)
          pages.add(event.pagesScanned, attr, ROOT_CONTEXT);
        for (const [severity, count] of Object.entries(event.violations))
          violations.add(count, { ...attr, severity }, ROOT_CONTEXT);
      }, this._degrade);
    } catch {
      this._degrade();
    }
    return this;
  }

  private async _exporters(endpoint: string) {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error('Invalid OTLP endpoint');
    const base = url.href.replace(/\/$/, '');
    const [{ TracerProvider, BatchSpanProcessor }, { MeterProvider, PeriodicExportingMetricReader }, { resourceFromAttributes }, { OTLPTraceExporter }, { OTLPMetricExporter }] = await Promise.all([
      import('@opentelemetry/sdk-trace'), import('@opentelemetry/sdk-metrics'), import('@opentelemetry/resources'),
      import('@opentelemetry/exporter-trace-otlp-http'), import('@opentelemetry/exporter-metrics-otlp-http'),
    ]);
    const wrap = <T, R extends { code: number }>(exporter: { export(items: T, done: (r: R) => void): void }, sessionsFor: (items: T) => Set<Session>) => {
      const send = exporter.export.bind(exporter);
      exporter.export = (items, done) => {
        const batch = sessionsFor(items);
        if (batch.size)
          this._pendingExports.add(batch);
        send(items, r => {
          if (r.code === 0)
            this._pendingExports.delete(batch);
          else
            this._degrade();
          done(r);
        });
      };
    };
    const resource = resourceFromAttributes({ 'service.name': serviceName });
    const spans = new OTLPTraceExporter({ url: base + '/v1/traces', timeoutMillis: 1500 });
    const measurements = new OTLPMetricExporter({ url: base + '/v1/metrics', timeoutMillis: 1500 });
    wrap(spans, items => {
      // The SDK queues the span objects themselves. A session can have spans
      // in several batches, and a dropped span must not keep its session alive.
      const sessions = new Set<Session>();
      for (const span of items) {
        const session = this._spanSessions.get(span);
        if (session)
          sessions.add(session);
      }
      return sessions;
    });
    wrap(measurements, () => {
      const sessions = this._metricSessions;
      this._metricSessions = new Set();
      return sessions;
    });
    const traces = new TracerProvider({ resource, spanProcessors: [new BatchSpanProcessor({ exporter: spans, maxQueueSize: 1024, maxExportBatchSize: 128, exportTimeoutMillis: 2000 })] });
    const meters = new MeterProvider({ resource, readers: [new PeriodicExportingMetricReader({ exporter: measurements, exportIntervalMillis: 10000, exportTimeoutMillis: 2000 })] });
    this._shutdownOtel = () => Promise.all([traces.shutdown().catch(this._degrade), meters.shutdown().catch(this._degrade)]);
    return { traces, meters };
  }

  shutdown() {
    return this._shutdown ??= settleWithin(this._drain(), 3000);
  }

  private async _drain() {
    if (this._active.size) {
      await settleWithin(this._idle.promise, 1000);
      for (const call of this._active) {
        call.event.errorCategory = 'cancelled';
        this._finish(call);
      }
    }
    await Promise.all([this._storage.flush(), this._shutdownOtel?.()]);
    if (this._degraded) {
      const sessions = new Set(this._metricSessions);
      for (const batch of this._pendingExports) {
        for (const session of batch)
          sessions.add(session);
      }
      await this._storage.reconcileExportFailure(sessions);
    }
  }

  private _session(key: WeakKey) {
    let session = this._sessions.get(key);
    if (!session || (Date.now() - session.last >= 30 * 60 * 1000 && !this._active.values().some(call => call.session === session))) {
      session = new Session();
      this._sessions.set(key, session);
    }
    return session;
  }

  private _parent(traceparent: unknown): SpanContext | undefined {
    const match = typeof traceparent === 'string' && /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/.exec(traceparent);
    if (match) {
      const remote = { traceId: match[1], spanId: match[2], traceFlags: parseInt(match[3], 16) & 1, isRemote: true };
      if (isSpanContextValid(remote))
        return remote;
    }
    const active = this._otlp === 'host' && trace.getActiveSpan()?.spanContext();
    if (active && isSpanContextValid(active))
      return { traceId: active.traceId, spanId: active.spanId, traceFlags: active.traceFlags, isRemote: active.isRemote };
  }

  private _startSpan(session: Session, name: string, attributes: Attributes, parent?: SpanContext, kind = SpanKind.INTERNAL) {
    const start = performance.now();
    const span = bestEffort(() => {
      const context = parent ? trace.setSpanContext(ROOT_CONTEXT, parent) : ROOT_CONTEXT;
      const handle = this._tracer?.startSpan(name, { attributes, kind }, context);
      const ids = handle?.spanContext();
      if (handle && ids && isSpanContextValid(ids) && ids.spanId !== parent?.spanId) {
        if (this._otlp === 'configured' && !this._degraded)
          this._spanSessions.set(handle, session);
        return { handle, ids };
      }
    }, this._degrade);
    return {
      start,
      ids: span?.ids ?? { traceId: parent?.traceId ?? randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), traceFlags: parent?.traceFlags ?? 1 },
      end: (failed: boolean, fields?: Attributes) => bestEffort(() => {
        if (fields)
          span?.handle.setAttributes(fields);
        if (failed)
          span?.handle.setStatus({ code: SpanStatusCode.ERROR });
        span?.handle.end();
      }, this._degrade),
    };
  }

  attach(mcp: McpServer, lookup?: (id: string) => object | undefined) {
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
        const data = session ? this._session(session).summary() : emptySummary;
        return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(key === 'summary' ? data : data[key]) }] };
      });
    }
  }

  async call<T>(key: WeakKey, name: string, work: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal, traceparent?: unknown): Promise<T> {
    const call = !this._shutdown && bestEffort(() => this._begin(key, name, signal, traceparent));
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

  private _begin(key: WeakKey, name: string, signal?: AbortSignal, traceparent?: unknown): ToolCall {
    const session = this._session(key);
    const fallback = name.startsWith('webmcp_') ? 'webmcp' : 'unknown';
    const tool = knownToolNames.has(name) ? name : fallback;
    const labels = { 'mcp.method.name': 'tools/call', 'gen_ai.tool.name': tool, 'browser.engine': this._browser };
    const parent = bestEffort(() => this._parent(traceparent), this._degrade);
    const root = this._startSpan(session, 'tools/call ' + tool, labels, parent, SpanKind.SERVER);
    const event: ToolEvent = {
      tool, browser: this._browser, timestamp: new Date().toISOString(),
      traceId: root.ids.traceId, spanId: root.ids.spanId, parentSpanId: parent?.spanId,
      status: 'success', durationMs: 0, pagesScanned: 0, violations: {}, pages: [], phases: [],
    };
    return { session, event, labels, signal, root, images: new Map(), requestedImages: 0 };
  }

  private _scope(call: ToolCall, parent: SpanContext): Observation {
    const { event } = call;
    return {
      failure: error => {
        if (this._active.has(call))
          event.errorCategory = bestEffort(() => category(error, call.signal)) ?? 'execution';
      },
      step: (phase, work, detailed) => this._step(call, parent, phase, work, detailed),
      page: (...args) => this._page(call, parent.spanId, ...args),
    };
  }

  private async _step<T>(call: ToolCall, parent: SpanContext, phase: Phase, work: () => Promise<T>, detailed = false) {
    if (!this._active.has(call) || (detailed && this._options.detail !== 'detailed'))
      return work();
    const child = bestEffort(() => this._startSpan(call.session, phase, call.labels, parent));
    if (!child)
      return work();
    let failed = true;
    try {
      const result = await observations.run(this._scope(call, child.ids), work);
      failed = false;
      return result;
    } finally {
      child.end(failed);
      if (this._active.has(call) && call.event.phases.length < 4096) {
        bestEffort(() => call.event.phases.push({
          name: phase, spanId: child.ids.spanId, parentSpanId: parent.spanId,
          startMs: Math.round(child.start - call.root.start), durationMs: Math.round(performance.now() - child.start), failed,
        }));
      }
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
          if (Number.isSafeInteger(count) && count > 0)
            event.violations[impact] = (event.violations[impact] ?? 0) + count;
        }
      }
      const record: PageEvidence = { spanId };
      const url = URL.parse(page.url());
      if (url && (url.protocol === 'https:' || url.protocol === 'http:'))
        record.url = (url.origin + url.pathname).slice(0, 2048);
      event.pages.push(record);

      const mode = this._options.screenshots ?? 'audits';
      const audit = event.tool.startsWith('audit_') || event.tool.startsWith('scan_page');
      const capture = mode === 'all' || (mode === 'audits' && audit) || failed || findings?.totalRules;
      if (mode === 'off' || !capture)
        return;
      ++call.requestedImages;
      if (!this._storage.canCapture(session.usage) || page.isClosed())
        return;
      const png = await measure('screenshot', () => rejectOnAbort(() => rejectAfterTimeout(
          page.screenshot({ type: 'png', fullPage: false, scale: 'css', timeout: 1500 }), 1600, 'Telemetry screenshot timeout'), signal));
      if (this._active.has(call))
        this._storage.buffer(call, record, png);
    } catch {
      warnOnce('Screenshot unavailable. Continuing without visual evidence.');
    }
  }

  private _finish(call: ToolCall) {
    if (!this._active.delete(call))
      return;
    bestEffort(() => this._record(call), () => {
      this._storage.release(call);
      warnOnce('Could not finish telemetry for this call.');
    });
    if (this._shutdown && !this._active.size)
      this._idle.resolve();
  }

  private _record(call: ToolCall) {
    const { event, session, labels, root } = call;
    event.durationMs = Math.round(performance.now() - root.start);
    const reason = event.errorCategory;
    if (reason)
      event.status = reason === 'timeout' || reason === 'cancelled' ? reason : 'error';
    const fields: Attributes = { 'tool.status': event.status };
    if (reason)
      fields['error.type'] = reason;
    const audit: Attributes = { 'audit.pages_scanned': event.pagesScanned };
    for (const [impact, count] of Object.entries(event.violations))
      audit['audit.violations.' + impact] = count;
    if (this._otlp === 'configured' && !this._degraded)
      this._metricSessions.add(session);
    root.end(event.status !== 'success', { ...fields, ...audit });
    this._recordMetrics?.(event, { ...labels, ...fields });
    session.record(event);
    this._storage.enqueue(call, this._degraded ? 'degraded' : this._otlp);
  }
}
