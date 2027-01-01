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

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearMcpEnv, makeTempDir, startHttpServer } from '@tests/helpers/fixtures';
import { resolveCLIConfig, resolveConfig } from '@/config';
import { createConnection } from '@/index';
import { createServer, type Server } from '@/mcp/server';
import { InProcessTransport } from '@/mcp/inProcessTransport';
import { Telemetry } from '@/telemetry';
import { observations, measure } from '@/utils/telemetry';

import type { Config } from '@root/config';

let outputDir: string;
const traceId = '1234567890abcdef1234567890abcdef';
const traceparent = `00-${traceId}-1111111111111111-01`;
const page = {
  url: () => 'https://user:SECRET@private.test/path?query=SECRET#SECRET',
  screenshot: async () => Buffer.from('PRIVATE_PNG'),
  isClosed: () => false,
};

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

async function readRun(directory?: string) {
  const dir = directory ?? (await runDirs())[0];
  const summary = JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf8'));
  const lines = await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8');
  const events = lines.trim().split('\n').map(line => JSON.parse(line));
  return { dir, lines, events, summary, health: summary.health };
}

async function finishRun(telemetry: Telemetry) {
  await telemetry.shutdown();
  return readRun();
}

describe('scanner telemetry', () => {
  it('is off by default, including resources, and merges each CLI layer independently', async () => {
    clearMcpEnv();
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
      const cancelled = telemetry.call(session, 'webmcp_SECRET', async request => request?.throwIfAborted(), signal);
      await expect(cancelled).rejects.toBe(signal.reason);
    });
    clock.mockReturnValue(now + 3600002);
    const timeout = new DOMException('SECRET', 'TimeoutError');
    await expect(telemetry.call(session, 'audit_site', async () => { throw timeout; })).rejects.toBe(timeout);
    await telemetry.shutdown();
    const runs = await Promise.all((await runDirs()).map(readRun));
    const groups = runs.map(({ events }) => events.map(event => `${event.tool}:${event.status}`).sort());
    expect(groups).toHaveLength(2);
    expect(groups).toContainEqual(['scan_page:success', 'webmcp:cancelled']);
    expect(groups).toContainEqual(['audit_site:timeout']);
    for (const run of runs)
      expect(run.lines).not.toContain('SECRET');
  });

  it('passes the signal to work without changing a resolved result on late abort', async () => {
    const telemetry = await start();
    const controller = new AbortController();
    const pending = telemetry.call({}, 'scan_page', async signal => signal, controller.signal);
    controller.abort();
    expect(await pending).toBe(controller.signal);
    const { events } = await finishRun(telemetry);
    expect(events).toMatchObject([{ status: 'success' }]);
  });

  it('records MCP cancellation even when the server translates a backend rejection into an error result', async () => {
    const telemetry = await start();
    const started = Promise.withResolvers<void>();
    const client = await connectClient(createServer('scanner', '1', {
      listTools: async () => [],
      callTool: async (_name, _args, ctx) => {
        started.resolve();
        await new Promise(resolve => ctx?.signal.addEventListener('abort', resolve, { once: true }));
        throw new Error('Wait interrupted');
      },
    }, false, { telemetry }));
    const controller = new AbortController();
    const pending = client.callTool({ name: 'browser_wait_for' }, { signal: controller.signal });
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(Error);
    await expect.poll(async () => (await summary(client)).calls).toBe(1);
    await telemetry.shutdown();
    expect((await summary(client)).errors).toEqual([{ tool: 'browser_wait_for', cancelled: 1, error: 0, timeout: 0 }]);
  });

  it('preserves the original result and thrown error if telemetry cannot finish', async () => {
    const telemetry = await start();
    const result = { get isError(): boolean { throw new Error('unreadable result'); } };
    const error = new Error('tool error');
    const clock = vi.spyOn(performance, 'now');
    const failClock = () => clock.mockImplementationOnce(() => { throw new Error('clock failed'); });
    const work = vi.fn(async () => {
      failClock();
      return result;
    });
    await expect(telemetry.call({}, 'scan_page', work)).resolves.toBe(result);
    expect(work).toHaveBeenCalledOnce();
    await expect(telemetry.call({}, 'scan_page', async () => {
      failClock();
      throw error;
    })).rejects.toBe(error);
    await telemetry.shutdown();
  });

  it('charges only saved images against the run limits, even when captures overlap', async () => {
    const telemetry = await start({ maxTotalStorageMb: 1, maxStorageMb: 1, maxScreenshots: 1 });
    const large = { ...page, screenshot: async () => Buffer.alloc(900 * 1024) };
    const small = { ...page, screenshot: async () => Buffer.alloc(140 * 1024) };
    const other = { ...page, url: () => 'https://private.test/' + 'x'.repeat(2048), isClosed: () => true };
    await telemetry.call({}, 'scan_page', async () => {
      const observer = observations.getStore();
      await observer?.page(large, false);
      await Promise.all([observer?.page(small, false), observer?.page(small, false)]);
      for (let i = 0; i < 80; ++i)
        await observer?.page(other, false);
    });
    const { dir, events, health } = await finishRun(telemetry);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event.pages[0].screenshot).toBeUndefined();
    const files = await fs.readdir(path.join(dir, 'screenshots'));
    expect(files).toHaveLength(1);
    expect(event.pages[1].screenshot).toBe('screenshots/' + files[0]);
    expect(event.pages[2].screenshot).toBeUndefined();
    expect(health.screenshotsSkipped).toBe(82);
  });

  it('keeps buffer space for a small image after oversized captures in the same crawl', async () => {
    const telemetry = await start({ maxStorageMb: 1 });
    const png = Buffer.alloc(2 * 1024 * 1024);
    const oversized = { ...page, screenshot: async () => png };
    await telemetry.call({}, 'audit_site', async () => {
      const observer = observations.getStore();
      for (let i = 0; i < 16; ++i)
        await observer?.page(oversized, false);
      await observer?.page(page, false);
    });
    const { dir, events, health } = await finishRun(telemetry);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(await fs.readFile(path.join(dir, event.pages[16].screenshot), 'utf8')).toBe('PRIVATE_PNG');
    expect(health.screenshotsSkipped).toBe(16);
  });

  it('enforces cumulative screenshot bytes across calls and saves the next image that fits exactly', async () => {
    const telemetry = await start({ maxStorageMb: 1 });
    const session = {};
    for (const kb of [640, 512, 384]) {
      const capture = { ...page, screenshot: async () => Buffer.alloc(kb * 1024) };
      await telemetry.call(session, 'scan_page', async () => observations.getStore()?.page(capture, false));
    }
    const { dir, events, health } = await finishRun(telemetry);
    const files = events.map(event => event.pages[0].screenshot);
    expect(files[1]).toBeUndefined();
    expect((await fs.stat(path.join(dir, files[0]))).size).toBe(640 * 1024);
    expect((await fs.stat(path.join(dir, files[2]))).size).toBe(384 * 1024);
    expect(health.screenshotsSkipped).toBe(1);
  });

  it.each(['before', 'after'])('counts an unfinished screenshot once when it resolves %s shutdown and ignores late failures', async timing => {
    const telemetry = await start();
    const session = {};
    const image = Promise.withResolvers<Buffer>();
    const slow = { ...page, screenshot: () => image.promise };
    const { observer, pending } = await telemetry.call(session, 'scan_page', async () => {
      const observer = observations.getStore();
      return { observer, pending: observer?.page(slow, false) };
    });
    observer?.failure(new Error('late'));
    if (timing === 'after')
      await telemetry.shutdown();
    image.resolve(Buffer.from('late'));
    await pending;
    if (timing === 'before') {
      await telemetry.call(session, 'scan_page', async () => {});
      await telemetry.shutdown();
    }
    const { events: [first], health } = await readRun();
    expect(first.status).toBe('success');
    expect(first.pages[0].screenshot).toBeUndefined();
    expect(health.screenshotsSkipped).toBe(1);
  });

  it.each(['off', 'failures'] as const)('drops an oversized event exactly once with screenshots set to %s', async screenshots => {
    const telemetry = await start({ maxTotalStorageMb: 1, screenshots });
    const session = {};
    const long = { ...page, url: () => 'https://private.test/' + 'x'.repeat(2048) };
    await telemetry.call(session, 'scan_page', async () => {
      await observations.getStore()?.page(page, true);
      for (let i = 0; i < 520; ++i)
        await observations.getStore()?.page(long, false);
    });
    await telemetry.call(session, 'browser_close', async () => {});
    const { dir, events, health } = await finishRun(telemetry);
    expect(events).toMatchObject([{ tool: 'browser_close' }]);
    expect((await fs.readdir(dir, { recursive: true })).filter(file => file.endsWith('.png'))).toEqual([]);
    expect(health).toMatchObject({ eventsDropped: 1, screenshotsSkipped: screenshots === 'off' ? 0 : 1, storage: 'degraded' });
  });

  it('reuses the screenshot budget after a failed image write', async () => {
    const telemetry = await start({ maxScreenshots: 1 });
    const session = {};
    const write = fs.writeFile;
    let failed = false;
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (!failed && Buffer.isBuffer(data)) {
        failed = true;
        throw new Error('disk full');
      }
      await write(file, data, options);
    });
    for (let i = 0; i < 2; ++i)
      await telemetry.call(session, 'scan_page', async () => observations.getStore()?.page(page, false));
    const { dir, events: [first, second], health } = await finishRun(telemetry);
    expect(first.pages[0].screenshot).toBeUndefined();
    expect(await fs.readFile(path.join(dir, second.pages[0].screenshot), 'utf8')).toBe('PRIVATE_PNG');
    expect(health.screenshotsSkipped).toBe(1);
  });

  it('preserves the scan when screenshots or local persistence fail', async () => {
    await fs.writeFile(path.join(outputDir, 'telemetry'), 'not a directory');
    const telemetry = await start();
    const broken = { ...page, screenshot: async () => { throw new Error('SECRET'); } };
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
    const lock = path.join(outputDir, 'telemetry', '.write-lock');
    await fs.mkdir(lock, { recursive: true });
    const writers = await Promise.all([start({ maxTotalStorageMb: 1 }), start({ maxTotalStorageMb: 1 })]);
    const big = { ...page, screenshot: async () => Buffer.alloc(640 * 1024) };
    await Promise.all(writers.map(writer => writer.call({}, 'scan_page', async () => observations.getStore()?.page(big, false))));
    await Promise.all(writers.map(writer => writer.shutdown()));
    const runs = await Promise.all((await runDirs()).map(readRun));
    expect(runs).toHaveLength(2);
    expect(runs.filter(run => run.events[0].pages[0].screenshot)).toHaveLength(1);
    expect(runs.map(run => run.health.screenshotsSkipped).sort()).toEqual([0, 1]);
    expect(runs.map(run => run.summary.calls)).toEqual([1, 1]);
    expect(runs.map(run => run.events.length)).toEqual([1, 1]);
  });

  it('takes over the storage lock when its owner dies while a writer waits', async () => {
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    onTestFinished(() => { owner.kill('SIGKILL'); });
    const lock = path.join(outputDir, 'telemetry', '.write-lock');
    await fs.mkdir(lock, { recursive: true });
    await fs.writeFile(path.join(lock, `${owner.pid}-${randomUUID()}`), '');
    const isAlive = vi.spyOn(process, 'kill');
    const telemetry = await start();
    await telemetry.call({}, 'browser_close', async () => {});
    await vi.waitFor(() => expect(isAlive).toHaveBeenCalledWith(owner.pid, 0), { interval: 5 });
    const exited = once(owner, 'exit');
    owner.kill('SIGKILL');
    await exited;
    await telemetry.shutdown();
    const runs = await Promise.all((await runDirs()).map(readRun));
    expect(runs.map(run => [run.events.length, run.health.storage])).toEqual([[1, 'healthy']]);
    expect(existsSync(lock)).toBe(false);
  });

  it.each([
    { position: 'first', prior: [] },
    { position: 'second', prior: ['browser_session_open'] },
  ])('recovers from a partial $position append without corrupting the log or leaking screenshots or temporary files', async ({ prior }) => {
    const telemetry = await start({ maxScreenshots: 1, maxStorageMb: 1, screenshots: 'all' });
    const session = {};
    const write = fs.writeFile;
    let failed = false;
    vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (!failed && typeof data === 'string' && data.startsWith('{')) {
        failed = true;
        await write(file, data.slice(0, 10), options);
        throw new Error('incomplete summary');
      }
      return write(file, data, options);
    });
    const append = fs.appendFile;
    const appendSpy = vi.spyOn(fs, 'appendFile');
    for (const tool of prior) {
      appendSpy.mockImplementationOnce(append);
      await telemetry.call(session, tool, async () => {});
    }
    appendSpy.mockImplementationOnce(async (file, data, options) => {
      await append(file, String(data).slice(0, 10), options);
      throw new Error('incomplete event');
    });
    const full = { ...page, screenshot: async () => Buffer.alloc(1024 * 1024) };
    await telemetry.call(session, 'scan_page', async () => observations.getStore()?.page(full, false));
    await telemetry.call(session, 'browser_navigate', async () => observations.getStore()?.page(page, false));
    await telemetry.call(session, 'browser_close', async () => {});
    const { dir, events, health } = await finishRun(telemetry);
    expect(failed).toBe(true);
    expect((await fs.readdir(dir)).filter(file => file.startsWith('.'))).toEqual(['.scanner-' + process.pid]);
    expect(events.map(event => event.tool)).toEqual([...prior, 'browser_navigate', 'browser_close']);
    expect(health).toMatchObject({ eventsDropped: 1, screenshotsSkipped: 1 });
    const files = await fs.readdir(path.join(dir, 'screenshots'));
    expect(files).toHaveLength(1);
    const screenshot = events[prior.length].pages[0].screenshot;
    expect(screenshot).toBe('screenshots/' + files[0]);
    expect(await fs.readFile(path.join(dir, screenshot), 'utf8')).toBe('PRIVATE_PNG');
  });

  it('does not remove an existing screenshot when exclusive creation fails', async () => {
    const telemetry = await start({ screenshots: 'all' });
    const open = fs.open;
    let existing: string | undefined;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (flags === 'wx' && typeof file === 'string' && file.endsWith('.png')) {
        existing = file;
        await fs.writeFile(file, 'original');
      }
      return open(file, flags, mode);
    });
    await telemetry.call({}, 'scan_page', async () => observations.getStore()?.page(page, false));
    const { events } = await finishRun(telemetry);
    expect(events[0].pages[0].screenshot).toBeUndefined();
    expect(existing).toBeDefined();
    expect(await fs.readFile(existing!, 'utf8')).toBe('original');
  });

  it('expires only eligible files from inactive scanner-owned runs when requested', async () => {
    const old = await start();
    await old.call({}, 'scan_page', async () => observations.getStore()?.page(page, false));
    const { dir } = await finishRun(old);
    const saved = path.join(dir, 'my-report.md');
    await fs.writeFile(saved, 'user file');
    const unrelated = '.scanner-summary-not-a-uuid.tmp';
    await fs.writeFile(path.join(dir, unrelated), 'user file');
    const temporary = path.join(dir, `.scanner-summary-${randomUUID()}.tmp`);
    await fs.writeFile(temporary, Buffer.alloc(1024 * 1024));
    const stamp = new Date(Date.now() - 3 * 86400000);
    for (const file of await fs.readdir(dir, { recursive: true }))
      await fs.utimes(path.join(dir, file), stamp, stamp);
    const writeRun = async (retentionDays?: number) => {
      const writer = await start({ retentionDays, maxTotalStorageMb: 1 });
      await writer.call({}, 'scan_page', async () => ({}));
      await writer.shutdown();
    };
    await writeRun(1);
    expect(await runDirs()).toEqual([dir]);
    expect(existsSync(temporary)).toBe(true);
    expect(await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).toContain('scan_page');
    const active = path.join(dir, '.scanner-' + process.pid);
    await fs.link(active, path.join(dir, '.scanner-1000000000'));
    await writeRun(1);
    expect(await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).toContain('scan_page');
    await fs.unlink(active);
    await writeRun();
    expect(await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).toContain('scan_page');
    const unlink = fs.unlink;
    vi.spyOn(fs, 'unlink').mockImplementation(file => String(file).endsWith('.png') ? Promise.reject(new Error('busy')) : unlink(file));
    await writeRun(1);
    expect(await fs.readdir(dir)).toContain('.scanner-1000000000');
    vi.mocked(fs.unlink).mockRestore();
    await writeRun(1);
    expect((await fs.readdir(dir)).sort()).toEqual([unrelated, 'my-report.md']);
    expect(await runDirs()).toHaveLength(2);
    expect(await fs.readFile(saved, 'utf8')).toBe('user file');
  });

  it('uses the host provider without registering or shutting it down', async () => {
    const { trace, createTraceState } = await import('@opentelemetry/api');
    const { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace');
    const exporter = new InMemorySpanExporter();
    const host = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const close = vi.spyOn(host, 'shutdown');
    vi.spyOn(trace, 'getTracer').mockReturnValue(host.getTracer('host'));
    const telemetry = await new Telemetry(await resolveConfig({ outputDir, telemetry: { enabled: true } })).initialize(true);
    onTestFinished(() => host.shutdown());
    await telemetry.call({}, 'scan_page', () => measure('axe.execute', async () => ({}), true), undefined, traceparent);
    const parent = { traceId, spanId: '2222222222222222', traceFlags: 1, isRemote: false };
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(trace.wrapSpanContext({ ...parent, traceState: createTraceState('host=private') }));
    await telemetry.call({}, 'browser_close', async () => ({}));
    await telemetry.shutdown();
    await host.forceFlush();
    expect(close).not.toHaveBeenCalled();
    const spans = exporter.getFinishedSpans();
    expect(spans.map(span => span.name)).toEqual(['tools/call scan_page', 'tools/call browser_close']);
    expect(spans[0].spanContext().traceId).toBe(traceId);
    expect(spans[1].parentSpanContext).toEqual(parent);
    expect(spans[1].spanContext().traceState).toBeUndefined();
  });

  it('waits for pending local telemetry when closing a programmatic connection', async () => {
    const server = await createConnection({ outputDir, telemetry: { enabled: true } });
    const client = await connectClient(server);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const append = fs.appendFile;
    vi.spyOn(fs, 'appendFile').mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      return append(...args);
    });
    await client.callTool({ name: 'browser_close' });
    await started.promise;
    const closed = vi.fn();
    const closing = server.close().then(closed);
    await new Promise(resolve => setImmediate(resolve));
    expect.soft(closed).not.toHaveBeenCalled();
    release.resolve();
    await closing;
    const { dir, events } = await readRun();
    expect(events).toMatchObject([{ tool: 'browser_close' }]);
    expect(await fs.readFile(path.join(dir, 'summary.md'), 'utf8')).toContain('browser_close');
  });

  it.runIf(existsSync(chromium.executablePath()))('links real Axe findings, phases and local PNGs without exposing them as resources', async () => {
    const browser = await chromium.launch({ channel: 'chromium', headless: true });
    onTestFinished(() => browser.close());
    const context = await browser.newContext();
    await context.route('https://private.test/**', route => route.fulfill({
      contentType: 'text/html', body: '<title>Private demo</title><img><button></button>',
    }));
    const server = await createConnection({ outputDir, telemetry: { enabled: true, detail: 'detailed' } }, async () => context);
    const client = await connectClient(server);
    await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://private.test/?token=SECRET' } });
    await client.callTool({ name: 'scan_page' });
    const stats = await summary(client);
    expect(stats.violations.critical).toBeGreaterThan(0);
    expect(stats.performance.phaseMs).toHaveProperty('axe.execute');
    expect(JSON.stringify(stats)).not.toMatch(/Private demo|screenshots|png/);
    await client.callTool({ name: 'get_scan_findings', arguments: { scanId: 'missing', ruleId: 'image-alt', outcome: 'violation' } });
    await server.close();
    const { dir, events } = await readRun();
    expect(JSON.stringify(events)).not.toContain('SECRET');
    const [, scan, lookup] = events;
    expect(lookup).toMatchObject({ tool: 'get_scan_findings', status: 'error', pages: [] });
    expect(scan.status).toBe('success');
    const buffer = await fs.readFile(path.join(dir, scan.pages[0].screenshot));
    expect(buffer.subarray(1, 4).toString()).toBe('PNG');
    expect(await fs.readFile(path.join(dir, 'summary.md'), 'utf8')).toContain('get_scan_findings');
  });

  it('bounds shutdown and records a stalled call once even if it later returns', async () => {
    const telemetry = await start();
    const session = {};
    const client = await connect(telemetry, session);
    const gate = Promise.withResolvers<string>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const call = telemetry.call(session, 'browser_wait_for', () => {
      observations.getStore()?.failure(new Error('execution'));
      return gate.promise;
    });
    const shutdown = telemetry.shutdown();
    await vi.advanceTimersByTimeAsync(1000);
    await shutdown;
    expect((await summary(client, 'bs_SECRET')).calls).toBe(1);
    gate.resolve('done');
    await expect(call).resolves.toBe('done');
    expect((await summary(client, 'bs_SECRET')).calls).toBe(1);
    const { events, summary: persisted } = await readRun();
    expect(events).toMatchObject([{ tool: 'browser_wait_for', status: 'cancelled' }]);
    expect(persisted).toMatchObject({ calls: 1, errors: [{ cancelled: 1 }] });
  });

  it.each(['root', 'child'])('tracks a split run when the batch containing its %s span fails', async failed => {
    const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
    const { OTLPMetricExporter } = await import('@opentelemetry/exporter-metrics-otlp-http');
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:4318');
    vi.stubEnv('OTEL_SDK_DISABLED', 'false');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const release = Promise.withResolvers<void>();
    const traces = vi.spyOn(OTLPTraceExporter.prototype, 'export')
        .mockImplementationOnce((_batch, done) => { void release.promise.then(() => done({ code: 0 })); })
        .mockImplementationOnce((_batch, done) => done({ code: failed === 'child' ? 1 : 0 }))
        .mockImplementation((_batch, done) => done({ code: failed === 'root' ? 1 : 0 }));
    const metrics = vi.spyOn(OTLPMetricExporter.prototype, 'export').mockImplementation((_batch, done) => done({ code: 0 }));
    const telemetry = await start();
    const call = (tool: string, phases: number) => telemetry.call({}, tool, async () => {
      for (let i = 0; i < phases; ++i)
        await measure('tool.execute', async () => {});
    });
    // Hold the first 128 spans in flight. Of the next 129, the last call's
    // child fits in batch two, but its root must wait for shutdown.
    await call('browser_close', 127);
    await call('browser_navigate', 126);
    await call('browser_wait_for', 1);
    release.resolve();
    await vi.advanceTimersByTimeAsync(10000);
    expect(metrics).toHaveBeenCalledOnce();
    expect(traces.mock.calls.map(([batch]) => batch.length)).toEqual([128, 128]);
    await telemetry.shutdown();
    expect(traces.mock.calls[2][0].map(span => span.name)).toEqual(['tools/call browser_wait_for']);
    const runs = await Promise.all((await runDirs()).map(readRun));
    expect(runs).toHaveLength(3);
    for (const { dir, events, health } of runs) {
      const affected = events[0].tool === 'browser_wait_for' || (failed === 'child' && events[0].tool === 'browser_navigate');
      const expected = affected ? 'degraded' : 'configured';
      expect(health.otlp).toBe(expected);
      expect(await fs.readFile(path.join(dir, 'summary.md'), 'utf8')).toContain(`Export: ${expected}.`);
    }
  });

  it.each(['/v1/traces', '/v1/metrics'])('persists a rejected final %s batch in both summaries without duplicating events', async endpoint => {
    const { origin } = await startHttpServer((request, response) => {
      request.resume();
      response.writeHead(request.url === endpoint ? 400 : 200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', origin);
    vi.stubEnv('OTEL_SDK_DISABLED', 'false');
    const telemetry = await start();
    for (let i = 0; i < 2; ++i)
      await telemetry.call({}, 'browser_close', async () => {});
    await expect.poll(async () => (await runDirs()).filter(dir => existsSync(path.join(dir, 'summary.md')))).toHaveLength(2);
    await telemetry.shutdown();
    for (const dir of await runDirs()) {
      const { summary, events, health } = await readRun(dir);
      expect(events).toHaveLength(1);
      expect(summary.calls).toBe(1);
      expect(health.otlp).toBe('degraded');
      expect(await fs.readFile(path.join(dir, 'summary.md'), 'utf8')).toContain('Export: degraded.');
    }
  });

  it('exports only allowlisted traces and metrics including calls interrupted during shutdown', async () => {
    const received = new Map<string, string[]>();
    const { origin } = await startHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        const endpoint = String(request.url);
        const batches = received.get(endpoint) ?? [];
        batches.push(Buffer.concat(chunks).toString());
        received.set(endpoint, batches);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', origin);
    vi.stubEnv('OTEL_SDK_DISABLED', 'false');
    for (const signal of ['', 'TRACES_', 'METRICS_'])
      vi.stubEnv(`OTEL_EXPORTER_OTLP_${signal}COMPRESSION`, undefined);
    const telemetry = await start({ detail: 'detailed' });
    const client = await connect(telemetry);
    await client.callTool({ name: 'scan_page', arguments: { input: 'SECRET' }, _meta: { traceparent, baggage: 'SECRET' } });
    await client.callTool({ name: 'webmcp_SECRET' });
    await client.callTool({ name: 'audit_site' });
    const error = new Error('interrupted');
    const call = telemetry.call({}, 'browser_wait_for', async () => {
      await new Promise(resolve => setImmediate(resolve));
      throw error;
    });
    const shutdown = telemetry.shutdown();
    await expect(call).rejects.toBe(error);
    await shutdown;
    const runs = await Promise.all((await runDirs()).map(readRun));
    for (const run of runs) {
      expect(run.health.otlp).toBe('configured');
      expect(await fs.readFile(path.join(run.dir, 'summary.md'), 'utf8')).toContain('Export: configured.');
    }
    expect(runs.flatMap(run => run.events).filter(event => event.tool === 'browser_wait_for')).toMatchObject([
      { status: 'error', errorCategory: 'execution' },
    ]);
    type Span = { name: string; attributes: unknown[] };
    const spans = (received.get('/v1/traces') ?? []).flatMap(body => {
      const { resourceSpans }: { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] } = JSON.parse(body);
      return resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans));
    });
    expect(spans).toContainEqual(expect.objectContaining({ name: 'tools/call scan_page' }));
    const wait = spans.find(span => span.name === 'tools/call browser_wait_for');
    expect(wait?.attributes).toEqual(expect.arrayContaining([
      { key: 'tool.status', value: { stringValue: 'error' } },
      { key: 'error.type', value: { stringValue: 'execution' } },
    ]));
    expect(received.get('/v1/metrics')?.join('\n')).toContain('scanner.tool.calls');
    expect([...received.values()].flat().join('\n')).not.toMatch(/SECRET|private.test|PRIVATE_PNG|screenshots\/|baggage/);
  });
});
