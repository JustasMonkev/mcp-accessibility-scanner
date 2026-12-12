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

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { makeTempDir, startHttpServer } from './helpers/fixtures.js';
import { resolveCLIConfig, resolveConfig } from '../src/config.js';
import { createConnection } from '../src/index.js';
import { createServer, type Server } from '../src/mcp/server.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';
import { Telemetry } from '../src/telemetry.js';
import { observations, measure } from '../src/utils/telemetry.js';

import type { Config } from '../config.js';
import type { Page } from 'playwright-core';

let outputDir: string;
const traceId = '1234567890abcdef1234567890abcdef';
const traceparent = `00-${traceId}-1111111111111111-01`;
const page = {
  url: () => 'https://user:SECRET@private.test/path?query=SECRET#SECRET',
  screenshot: async () => Buffer.from('PRIVATE_PNG'),
  isClosed: () => false,
} as unknown as Page;

beforeEach(async () => {
  outputDir = await makeTempDir('scanner-telemetry-');
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', '');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function start(options: Config['telemetry'] = {}) {
  return new Telemetry(await resolveConfig({ outputDir, telemetry: { enabled: true, ...options } })).initialize();
}

async function connectClient(server: Server) {
  const client = new Client({ name: 'test', version: '1' });
  onTestFinished(() => client.close());
  await client.connect(new InProcessTransport(server));
  return client;
}

function connect(telemetry: Telemetry, session?: object) {
  return connectClient(createServer('scanner', '1', {
    listTools: async () => [],
    callTool: async name => {
      if (name === 'scan_page')
        await measure('page.scan', async () => observations.getStore()?.page(page, false, { totalRules: 1, byImpact: { critical: 2, SECRET: 1 } }));
      if (name === 'audit_site')
        throw new Error('SECRET raw error');
      return { content: [{ type: 'text', text: 'SECRET result' }] };
    },
  }, false, { telemetry, telemetrySession: id => id === 'bs_SECRET' ? session : undefined }));
}

async function summary(client: Client, browserSessionId?: string) {
  const { contents } = await client.readResource({ uri: 'telemetry://current/summary', _meta: { browserSessionId } });
  if (!('text' in contents[0]))
    throw new Error('Expected JSON telemetry');
  return JSON.parse(contents[0].text);
}

async function runDirs() {
  const root = path.join(outputDir, 'telemetry');
  return (await fs.readdir(root)).filter(name => name.startsWith('run-')).map(name => path.join(root, name));
}

describe('scanner telemetry', () => {
  it('is off by default, including resources, and merges each CLI layer independently', async () => {
    const client = await connectClient(await createConnection({ outputDir }));
    expect((await client.listResources()).resources.some(r => r.uri.startsWith('telemetry:'))).toBe(false);
    expect(await fs.readdir(outputDir)).toEqual([]);
    const config = path.join(outputDir, 'config.json');
    await fs.writeFile(config, JSON.stringify({ telemetry: { enabled: false, screenshots: 'off', maxScreenshots: 5 } }));
    vi.stubEnv('PLAYWRIGHT_MCP_OTEL', '1');
    vi.stubEnv('PLAYWRIGHT_MCP_OTEL_DETAIL', 'standard');
    const resolved = await resolveCLIConfig({ config, otelDetail: 'detailed' });
    expect(resolved.telemetry).toEqual({ enabled: true, screenshots: 'off', maxScreenshots: 5, detail: 'detailed' });
    await expect(resolveCLIConfig({ otelMaxStorageMb: 0 })).rejects.toThrow('maxStorageMb');
    await expect(resolveCLIConfig({ otelScreenshots: 'invalid' })).rejects.toThrow('screenshots');
  });

  it('isolates concurrent resources, redacts local events and preserves tool results and trace parents', async () => {
    const telemetry = await start({ maxScreenshots: 1 });
    const first = await connect(telemetry);
    const second = await connect(telemetry);
    expect((await first.listResources()).resources.map(r => r.uri).sort()).toEqual(['telemetry://current/errors', 'telemetry://current/performance', 'telemetry://current/summary']);
    const [ok, error] = await Promise.all([
      first.callTool({ name: 'scan_page', arguments: { input: 'SECRET' }, _meta: { traceparent } }),
      second.callTool({ name: 'audit_site' }),
    ]);
    expect(ok.content).toEqual([{ type: 'text', text: 'SECRET result' }]);
    expect(error.isError).toBe(true);
    await first.callTool({ name: 'scan_page' });
    const stats = await summary(first);
    expect(stats).toMatchObject({ calls: 2, pagesScanned: 2, violations: { critical: 4 }, errors: [] });
    expect(JSON.stringify(stats)).not.toMatch(/SECRET|private.test|png|traceId/);
    expect(await summary(second)).toMatchObject({ calls: 1, errors: [{ tool: 'audit_site', error: 1 }] });
    await telemetry.shutdown();
    const dirs = await runDirs();
    expect(dirs).toHaveLength(2);
    const lines = (await Promise.all(dirs.map(dir => fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')))).join('');
    expect(lines).not.toMatch(/SECRET|query=|user:/);
    const events = lines.trim().split('\n').map(line => JSON.parse(line));
    expect(events).toHaveLength(3);
    const scan = events.find(e => e.traceId === traceId);
    expect(scan).toMatchObject({ status: 'success', pages: [{ url: 'https://private.test/path', screenshot: expect.stringMatching(/^screenshots\//) }] });
    expect(scan.phases.find((p: { name: string }) => p.name === 'page.scan').parentSpanId).toBe(scan.spanId);
    expect(events.filter(e => e.pages[0]?.screenshot)).toHaveLength(1);
  });

  it('allows only a live session handle to bridge independent HTTP-style server instances', async () => {
    const telemetry = await start({ screenshots: 'off' });
    const key = {};
    const a = await connect(telemetry, key);
    const b = await connect(telemetry, key);
    await a.callTool({ name: 'scan_page', arguments: { browserSessionId: 'bs_SECRET' } });
    expect((await summary(a)).calls).toBe(0);
    expect((await summary(b, 'bs_SECRET')).calls).toBe(1);
    expect((await summary(b, 'bs_bad')).calls).toBe(0);
    expect((await summary(await connect(telemetry), 'bs_SECRET')).calls).toBe(0);
    await telemetry.shutdown();
  });

  it('rotates idle runs but never splits active work or treats cancellation as success', async () => {
    const telemetry = await start();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const session = {};
    const signal = AbortSignal.abort();
    await telemetry.call(session, 'scan_page', async () => {
      clock.mockReturnValue(now + 1800001);
      await telemetry.call(session, 'webmcp_SECRET', async () => ({}), signal);
    });
    clock.mockReturnValue(now + 3600002);
    const timeout = new DOMException('SECRET', 'TimeoutError');
    await expect(telemetry.call(session, 'audit_site', async () => { throw timeout; })).rejects.toBe(timeout);
    await telemetry.shutdown();
    const dirs = await runDirs();
    expect(dirs).toHaveLength(2);
    const text = (await Promise.all(dirs.map(dir => fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')))).join('');
    expect(text).toContain('"status":"cancelled"');
    expect(text).toContain('"status":"timeout"');
    expect(text).not.toContain('SECRET');
  });

  it('preserves the scan when screenshots or local persistence fail', async () => {
    await fs.writeFile(path.join(outputDir, 'telemetry'), 'not a directory');
    const telemetry = await start();
    const broken = { ...page, screenshot: async () => { throw new Error('SECRET'); } } as Page;
    const work = vi.fn(async () => {
      await observations.getStore()?.page(broken, false);
      return 'result';
    });
    expect(await telemetry.call({}, 'scan_page', work)).toBe('result');
    expect(work).toHaveBeenCalledOnce();
    await telemetry.shutdown();
    expect(await fs.readFile(path.join(outputDir, 'telemetry'), 'utf8')).toBe('not a directory');
  });

  it('reserves the shared budget for events and summaries across concurrent writers', async () => {
    const writers = await Promise.all([start({ maxTotalStorageMb: 1 }), start({ maxTotalStorageMb: 1 })]);
    const big = { ...page, screenshot: async () => Buffer.alloc(640 * 1024) } as Page;
    await Promise.all(writers.map(writer => writer.call({}, 'scan_page', async () => observations.getStore()?.page(big, false))));
    await Promise.all(writers.map(writer => writer.shutdown()));
    const dirs = await runDirs();
    expect(dirs).toHaveLength(2);
    const events = await Promise.all(dirs.map(async dir => JSON.parse(await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8'))));
    expect(events.filter(event => event.pages[0].screenshot)).toHaveLength(1);
    const summaries = await Promise.all(dirs.map(async dir => JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf8'))));
    expect(summaries.map(item => item.health.screenshotsSkipped).sort()).toEqual([0, 1]);
    expect(summaries.map(item => item.calls)).toEqual([1, 1]);
  });

  it('expires only eligible files from inactive scanner-owned runs when requested', async () => {
    const old = await start();
    await old.call({}, 'scan_page', async () => observations.getStore()?.page(page, false));
    await old.shutdown();
    const [dir] = await runDirs();
    const saved = path.join(dir, 'my-report.md');
    await fs.writeFile(saved, 'user file');
    const stamp = new Date(Date.now() - 3 * 86400000);
    for (const file of await fs.readdir(dir, { recursive: true }))
      await fs.utimes(path.join(dir, file), stamp, stamp);
    const writeRun = async (retentionDays?: number) => {
      const writer = await start({ retentionDays });
      await writer.call({}, 'scan_page', async () => ({}));
      await writer.shutdown();
    };
    await writeRun(1);
    expect(await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).toContain('scan_page');
    await fs.rename(path.join(dir, '.scanner-' + process.pid), path.join(dir, '.scanner-2147483647'));
    await writeRun();
    expect(await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).toContain('scan_page');
    await writeRun(1);
    expect(await fs.readdir(dir)).toEqual(['my-report.md']);
    expect(await fs.readFile(saved, 'utf8')).toBe('user file');
  });

  it('uses the host provider without registering or shutting it down', async () => {
    const { trace } = await import('@opentelemetry/api');
    const { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace');
    const exporter = new InMemorySpanExporter();
    const host = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const close = vi.spyOn(host, 'shutdown');
    vi.spyOn(trace, 'getTracer').mockReturnValue(host.getTracer('host'));
    const telemetry = await new Telemetry(await resolveConfig({ outputDir, telemetry: { enabled: true } })).initialize(true);
    try {
      await telemetry.call({}, 'scan_page', () => measure('axe.execute', async () => ({}), true), undefined, traceparent);
      await telemetry.shutdown();
      await host.forceFlush();
      expect(close).not.toHaveBeenCalled();
      expect(exporter.getFinishedSpans().map(span => span.name)).toEqual(['tools/call scan_page']);
      expect(exporter.getFinishedSpans()[0].spanContext().traceId).toBe(traceId);
    } finally {
      await host.shutdown();
    }
  });

  it.runIf(existsSync(chromium.executablePath()))('links real Axe findings, phases and local PNGs without exposing them as resources', async () => {
    const browser = await chromium.launch({ channel: 'chromium', headless: true });
    onTestFinished(() => browser.close());
    const context = await browser.newContext();
    await context.route('https://private.test/**', route => route.fulfill({
      contentType: 'text/html', body: '<title>Private demo</title><img><button></button>',
    }));
    const client = await connectClient(await createConnection({ outputDir, telemetry: { enabled: true, detail: 'detailed' } }, async () => context));
    await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://private.test/?token=SECRET' } });
    await client.callTool({ name: 'scan_page' });
    const stats = await summary(client);
    expect(stats.violations.critical).toBeGreaterThan(0);
    expect(stats.performance.phaseMs).toHaveProperty('axe.execute');
    expect(JSON.stringify(stats)).not.toMatch(/Private demo|screenshots|png/);
    await client.callTool({ name: 'get_scan_findings', arguments: { scanId: 'missing', ruleId: 'image-alt', outcome: 'violation' } });
    await vi.waitFor(async () => {
      const [dir] = await runDirs();
      const events = await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8');
      expect(events).not.toContain('SECRET');
      const [, scan, lookup] = events.trim().split('\n').map(line => JSON.parse(line));
      expect(lookup).toMatchObject({ tool: 'get_scan_findings', status: 'error', pages: [] });
      expect(scan.status).toBe('success');
      const buffer = await fs.readFile(path.join(dir, scan.pages[0].screenshot));
      expect(buffer.subarray(1, 4).toString()).toBe('PNG');
      expect(await fs.readFile(path.join(dir, 'summary.md'), 'utf8')).toContain('get_scan_findings');
    });
  });

  it('exports only allowlisted traces and metrics to an explicit OTLP receiver', async () => {
    const received = new Map<string, string>();
    const { origin } = await startHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        received.set(String(request.url), Buffer.concat(chunks).toString());
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', origin);
    const telemetry = await start({ detail: 'detailed' });
    const client = await connect(telemetry);
    await client.callTool({ name: 'scan_page', arguments: { input: 'SECRET' }, _meta: { traceparent, baggage: 'SECRET' } });
    await client.callTool({ name: 'webmcp_SECRET' });
    await client.callTool({ name: 'audit_site' });
    await telemetry.shutdown();
    expect(received.get('/v1/traces')).toContain('tools/call scan_page');
    expect(received.get('/v1/metrics')).toContain('scanner.tool.calls');
    expect([...received.values()].join('')).not.toMatch(/SECRET|private.test|PRIVATE_PNG|screenshots\/|baggage/);
  });
});
