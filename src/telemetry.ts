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
import { Session, TelemetryStorage } from './telemetryStorage.js';
import { knownToolNames } from './tools.js';
import { measure, observations, warnOnce } from './utils/telemetry.js';
import { rejectAfterTimeout, rejectOnAbort, settleWithin } from './utils/timeout.js';

import type { McpServer } from '@modelcontextprotocol/server';
import type { Attributes, Span, SpanContext, Tracer } from '@opentelemetry/api';
import type { FullConfig } from './config.js';
import type { PageEvidence, Screenshots, ToolEvent } from './telemetryStorage.js';
import type { Findings, Observation, ObservedPage, Phase } from './utils/telemetry.js';

const serviceName = 'mcp-accessibility-scanner';
const impacts = ['critical', 'serious', 'moderate', 'minor', 'unknown'];
const emptySummary = new Session().summary();

type ToolCall = {
  root: { ids: SpanContext, end(failed: boolean, fields: Attributes): void };
  session: Session;
  event: ToolEvent;
  images: Screenshots;
  requestedImages: number;
  labels: Attributes;
  signal?: AbortSignal;
  start: number;
  finished: boolean;
};

function bestEffort<T>(record: () => T) {
  try {
    return record();
  } catch {
    warnOnce('Telemetry unavailable. Continuing without this measurement.');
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
  private _options: NonNullable<FullConfig['telemetry']>;
  private _sessions = new WeakMap<WeakKey, Session>();
  private _browser: string;
  private _otlp = 'local';
  private _degraded = false;
  private _tracer?: Tracer;
  private _recordMetrics?: (durationMs: number, attr: Attributes, pages: number, violations: Record<string, number>) => void;
  private _shutdownOtel?: () => Promise<unknown>;

  constructor(config: FullConfig) {
    this._storage = new TelemetryStorage(config);
    this._options = config.telemetry ?? {};
    this._browser = ['chromium', 'firefox', 'webkit'].includes(config.browser.browserName) ? config.browser.browserName : 'unknown';
  }

  private _degrade() {
    this._degraded = true;
    warnOnce('OpenTelemetry provider or export failed. Local recording remains enabled.');
  }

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
    await settleWithin(Promise.all([this._storage.flush(), this._shutdownOtel?.().catch(() => this._degrade())]), 3000);
  }

  private _session(key: WeakKey) {
    let session = this._sessions.get(key);
    if (!session || (!session.active && Date.now() - session.last >= 30 * 60 * 1000)) {
      session = new Session();
      this._sessions.set(key, session);
    }
    return session;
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
    const call = bestEffort(() => this._begin(key, name, signal, traceparent));
    if (!call)
      return work(signal);

    const scope = this._scope(call, call.root.ids);
    ++call.session.active;
    try {
      const result = await observations.run(scope, work, signal);
      if (!call.event.errorCategory && bestEffort(() => result && typeof result === 'object' && 'isError' in result && result.isError)) {
        call.event.status = 'error';
        call.event.errorCategory = 'execution';
      }
      return result;
    } catch (error) {
      scope.failure(error);
      throw error;
    } finally {
      call.finished = true;
      --call.session.active;
      try {
        call.session.skipped += call.requestedImages - call.images.size;
        this._finish(call);
      } catch {
        this._storage.discard(call.session, call.images);
        warnOnce('Could not finish telemetry for this call.');
      }
    }
  }

  private _begin(key: WeakKey, name: string, signal?: AbortSignal, traceparent?: unknown): ToolCall {
    const session = this._session(key);
    const fallback = name.startsWith('webmcp_') ? 'webmcp' : 'unknown';
    const tool = knownToolNames.has(name) ? name : fallback;
    const labels = { 'mcp.method.name': 'tools/call', 'gen_ai.tool.name': tool, 'browser.engine': this._browser };
    const start = performance.now();
    const root = this._startSpan('tools/call ' + tool, labels, undefined, traceparent);
    const event: ToolEvent = {
      tool, browser: this._browser, timestamp: new Date().toISOString(),
      traceId: root.ids.traceId, spanId: root.ids.spanId, parentSpanId: root.parentSpanId,
      status: 'success', durationMs: 0, pagesScanned: 0, violations: {}, pages: [], phases: [],
    };
    return { session, event, labels, signal, start, root, finished: false, images: new Map(), requestedImages: 0 };
  }

  private _scope(call: ToolCall, parent: SpanContext): Observation {
    const { event } = call;
    return {
      failure(error) {
        if (call.finished)
          return;
        const reason = bestEffort(() => category(error, call.signal)) ?? 'execution';
        event.errorCategory = reason;
        event.status = reason === 'timeout' || reason === 'cancelled' ? reason : 'error';
      },
      step: (phase, work, detailed) => {
        if (call.finished || (detailed && this._options.detail !== 'detailed'))
          return work();
        return this._step(call, parent, phase, work);
      },
      page: (...args) => this._page(call, parent.spanId, ...args),
    };
  }

  private async _step<T>(call: ToolCall, parent: SpanContext, phase: Phase, work: () => Promise<T>) {
    const start = bestEffort(() => performance.now());
    if (start === undefined)
      return work();
    const child = this._startSpan(phase, call.labels, parent);
    let failed = true;
    try {
      const result = await observations.run(this._scope(call, child.ids), work);
      failed = false;
      return result;
    } finally {
      child.end(failed);
      if (!call.finished && call.event.phases.length < 4096) {
        bestEffort(() => call.event.phases.push({
          name: phase, spanId: child.ids.spanId, parentSpanId: parent.spanId,
          startMs: Math.round(start - call.start), durationMs: Math.round(performance.now() - start), failed,
        }));
      }
    }
  }

  private async _page(call: ToolCall, spanId: string, page: ObservedPage, failed: boolean, findings?: Findings) {
    const { event, session, signal } = call;
    if (call.finished || signal?.aborted)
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
      if (!this._storage.canCapture(session) || page.isClosed())
        return;
      const png = await measure('screenshot', () => rejectOnAbort(() => rejectAfterTimeout(
          page.screenshot({ type: 'png', fullPage: false, scale: 'css', timeout: 1500 }), 1600, 'Telemetry screenshot timeout'), signal));
      if (!call.finished && this._storage.canCapture(session, png.length))
        this._storage.buffer(call.images, record, png);
    } catch {
      warnOnce('Screenshot unavailable. Continuing without visual evidence.');
    }
  }

  private _finish(call: ToolCall) {
    const { event, session, labels, root } = call;
    event.durationMs = Math.round(performance.now() - call.start);
    const fields: Record<string, string> = { 'tool.status': event.status };
    if (event.errorCategory)
      fields['error.type'] = event.errorCategory;
    root.end(event.status !== 'success', {
      ...fields,
      'audit.pages_scanned': event.pagesScanned,
      ...Object.fromEntries(Object.entries(event.violations).map(([key, count]) => ['audit.violations.' + key, count])),
    });
    this._recordMetrics?.(event.durationMs, { ...labels, ...fields }, event.pagesScanned, event.violations);
    session.record(event);
    this._storage.enqueue(session, event, call.images, this._degraded ? 'degraded' : this._otlp);
  }
}
