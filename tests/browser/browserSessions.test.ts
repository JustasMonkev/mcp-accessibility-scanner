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

import fc from 'fast-check';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserServerBackend } from '../../src/browserServerBackend.js';
import { BrowserSessionRegistry, browserSessionTtlMs } from '../../src/browser/browserSessions.js';
import { resolveConfig } from '../../src/config.js';
import { Context } from '../../src/browser/context.js';
import { SessionLog } from '../../src/browser/sessionLog.js';
import { allTools } from '../../src/tools.js';
import { makeTempDirSync, textOf } from '../helpers/fixtures.js';
import { toolByName } from '../helpers/tool.js';

const TTL_MS = 30 * 60 * 1000;

type FakeBrowserContext = {
  browserContext: any;
  close: ReturnType<typeof vi.fn>;
  newPage: ReturnType<typeof vi.fn>;
};

const makePage = () => Object.assign(new EventEmitter(), {
  setDefaultNavigationTimeout: vi.fn(),
  setDefaultTimeout: vi.fn(),
  url: () => 'about:blank',
});

function makeFactory() {
  const created: FakeBrowserContext[] = [];
  const createContext = vi.fn(async (..._args: any[]) => {
    const browserContext: any = new EventEmitter();
    const newPage = vi.fn(async () => {
      const page = makePage();
      browserContext.emit('page', page);
      return page;
    });
    Object.assign(browserContext, {
      newPage,
      pages: vi.fn().mockReturnValue([]),
      route: vi.fn().mockResolvedValue(undefined),
      _startRecording: vi.fn().mockResolvedValue(undefined),
      _stopRecording: vi.fn().mockResolvedValue(undefined),
    });
    const close = vi.fn().mockResolvedValue(undefined);
    created.push({ browserContext, close, newPage });
    return { browserContext, close };
  });
  return { factory: { createContext } as any, createContext, created };
}

function deferNewPage(fake: FakeBrowserContext) {
  const gate = Promise.withResolvers<any>();
  fake.newPage.mockImplementationOnce(() => gate.promise);
  return () => {
    const page = makePage();
    fake.browserContext.emit('page', page);
    gate.resolve(page);
  };
}

async function waitForCalls(fn: ReturnType<typeof vi.fn>, count: number) {
  for (let i = 0; i < 100 && fn.mock.calls.length < count; i++)
    await Promise.resolve();
}

async function makeBackend(
  factory: any,
  opts: { config?: Awaited<ReturnType<typeof resolveConfig>>; registry?: BrowserSessionRegistry; clientName?: string } = {},
) {
  const config = opts.config ?? await resolveConfig({});
  const backend = new BrowserServerBackend(config, factory, opts.registry);
  await backend.initialize(
      { notifyToolListChanged: async () => {} },
      { name: opts.clientName ?? 'vitest', version: 'browser-sessions' },
  );
  return backend;
}

async function openSession(backend: BrowserServerBackend): Promise<string> {
  const result = await backend.callTool('browser_session_open', {});
  expect(result.isError).not.toBe(true);
  const id = (result.structuredContent as any)?.browserSessionId;
  expect(typeof id).toBe('string');
  return id;
}

describe('browser sessions', () => {
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await Context.disposeAll();
  });

  it('opens, routes, marks browserSession, reuses, and closes session handles separately from the default context', async () => {
    const { factory, createContext, created } = makeFactory();
    const backend = await makeBackend(factory);

    const openResult = await backend.callTool('browser_session_open', {});
    expect(openResult.isError).not.toBe(true);
    const first = (openResult.structuredContent as any)?.browserSessionId;
    expect(first).toMatch(/^bs_/);
    expect(textOf(openResult)).toContain(first);
    const second = await openSession(backend);

    // Same handle reuses its context; different handle and default each get their own.
    expect((await backend.callTool('browser_tabs', { action: 'list', browserSessionId: first })).isError).not.toBe(true);
    await backend.callTool('browser_tabs', { action: 'list', browserSessionId: first });
    expect(createContext).toHaveBeenCalledTimes(1);
    expect(createContext.mock.calls[0][2]).toMatchObject({ browserSession: true });

    await backend.callTool('browser_tabs', { action: 'list', browserSessionId: second });
    await backend.callTool('browser_tabs', { action: 'list' });
    await backend.callTool('browser_tabs', { action: 'list' });
    expect(createContext).toHaveBeenCalledTimes(3);
    expect(createContext.mock.calls[2][2]?.browserSession).toBeFalsy();

    const closeResult = await backend.callTool('browser_session_close', { browserSessionId: first });
    expect(closeResult.isError).not.toBe(true);
    expect(textOf(closeResult)).toContain(first);
    expect(created[0].close).toHaveBeenCalledOnce();
    await expect(backend.callTool('browser_tabs', { action: 'list', browserSessionId: first }))
        .rejects.toThrow(/Unknown browserSessionId/);
  });

  it('reports a pending save failure while confirming the session was closed', async () => {
    const { factory, created } = makeFactory();
    const registry = new BrowserSessionRegistry();
    const backend = await makeBackend(factory, { registry });
    const id = await openSession(backend);
    await backend.callTool('browser_tabs', { action: 'list', browserSessionId: id });
    const save = Promise.withResolvers<void>();
    registry.resolve(id).trackPendingDownload(save.promise, 'report.txt');
    const closing = backend.callTool('browser_session_close', { browserSessionId: id });
    save.reject(new Error('download canceled while closing'));

    const result = await closing;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(id);
    expect(textOf(result)).toContain('Failed to save download "report.txt": download canceled while closing');
    expect(created[0].close).toHaveBeenCalledOnce();
    expect(() => registry.resolve(id)).toThrow('Unknown browserSessionId');
  });

  it('mints sessions with the opening backend\'s identity, not the last initializer\'s', async () => {
    const { factory, createContext } = makeFactory();
    const config = await resolveConfig({});
    const registry = new BrowserSessionRegistry();
    const backendA = await makeBackend(factory, { config, registry, clientName: 'client-a' });
    const backendB = await makeBackend(factory, { config, registry, clientName: 'client-b' });

    await backendA.callTool('browser_tabs', { action: 'list', browserSessionId: await openSession(backendA) });
    await backendB.callTool('browser_tabs', { action: 'list', browserSessionId: await openSession(backendB) });
    expect(createContext.mock.calls[0][0]).toMatchObject({ name: 'client-a' });
    expect(createContext.mock.calls[1][0]).toMatchObject({ name: 'client-b' });
  });

  it('rejects unknown or invalid handles on tool calls and close without disclosing open session ids', async () => {
    const { factory } = makeFactory();
    const backend = await makeBackend(factory);
    await expect(backend.callTool('browser_tabs', { action: 'list', browserSessionId: 'bs_missing' }))
        .rejects.toThrow(/Unknown browserSessionId "bs_missing".*browser_session_open/);

    const id = await openSession(backend);
    const caught = await backend.callTool('browser_tabs', { action: 'list', browserSessionId: 'bs_missing' }).catch(e => String(e));
    expect(caught).toContain('Unknown browserSessionId "bs_missing"');
    expect(caught).not.toContain(id);

    await expect(backend.callTool('browser_tabs', { action: 'list', browserSessionId: 42 as any }))
        .rejects.toThrow(/Invalid browserSessionId/);

    const closeMissing = await backend.callTool('browser_session_close', { browserSessionId: 'bs_missing' });
    expect(closeMissing.isError).toBe(true);
    expect(textOf(closeMissing)).toContain('Unknown browserSessionId "bs_missing"');
    expect(textOf(closeMissing)).not.toContain(id);
  });

  it('consumes browserSessionId before a strict tool schema validates the remaining arguments', async () => {
    const { factory } = makeFactory();
    const backend = await makeBackend(factory);
    const id = await openSession(backend);
    const handle = vi.spyOn(toolByName(allTools, 'audit_keyboard_operation'), 'handle').mockImplementation(async (_context, _params, response) => {
      response.addResult('reached');
    });
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('Tab', 'Enter', 'Space'), { minLength: 1, maxLength: 5 }),
        fc.stringMatching(/^extra[a-z]{1,8}$/), async (keys, unknown) => {
          handle.mockClear();
          const steps = keys.map(key => ({ key, expect: [{ selector: '#toggle', focused: true }] }));
          const routed = await backend.callTool('audit_keyboard_operation', { browserSessionId: id, steps });
          expect(routed.isError).not.toBe(true);
          expect(handle).toHaveBeenCalledTimes(1);
          expect(handle.mock.calls[0][0]).toBe(backend['_sessionRegistry']!.resolve(id));
          expect(handle.mock.calls[0][1]).not.toHaveProperty('browserSessionId');

          await expect(backend.callTool('audit_keyboard_operation', { browserSessionId: id, steps, [unknown]: true }))
              .rejects.toThrow(`Unrecognized key: "${unknown}"`);
          expect(handle).toHaveBeenCalledTimes(1);
        }), { numRuns: 12 });
  });

  describe('--save-session integration', () => {
    it('refuses a vetoed session open before minting a session directory', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const outputDir = makeTempDirSync('mcp-a11y-vetoed-log-');
      const { factory } = makeFactory();
      factory.sessionsUnsupportedReason = 'this connection attaches to the browser\'s existing context. Add --isolated.';
      const backend = await makeBackend(factory, { config: await resolveConfig({ saveSession: true, outputDir }) });

      const result = await backend.callTool('browser_session_open', {});
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('Cannot open a separate browser session');
      expect(fs.readdirSync(outputDir)).toHaveLength(0);
    });

    it('tags logged responses and recorded user actions with the session handle', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logResponse = vi.spyOn(SessionLog.prototype, 'logResponse').mockImplementation(() => {});
      const logUserAction = vi.spyOn(SessionLog.prototype, 'logUserAction').mockImplementation(() => {});
      const outputDir = makeTempDirSync('mcp-a11y-session-log-');
      const { factory, created } = makeFactory();
      const backend = await makeBackend(factory, { config: await resolveConfig({ saveSession: true, outputDir }) });

      const id = await openSession(backend);
      await backend.callTool('browser_tabs', { action: 'list', browserSessionId: id });
      await backend.callTool('browser_tabs', { action: 'list' });

      const tabCalls = logResponse.mock.calls.filter(([r]) => r.toolName === 'browser_tabs').map(([r]) => r);
      expect(tabCalls[0].toolArgs).toMatchObject({ action: 'list', browserSessionId: id });
      expect(tabCalls[1].toolArgs).not.toHaveProperty('browserSessionId');

      await vi.advanceTimersByTimeAsync(501);
      const page = makePage();
      created[0].browserContext.emit('page', page);
      const sink = created[0].browserContext._startRecording.mock.calls[0][1];
      sink.actionAdded(page, { name: 'click', signals: [] }, 'await page.click();');
      sink.signalAdded(page, { name: 'navigation', url: 'https://example.com' }, "await page.goto('https://example.com');");

      expect(logUserAction).toHaveBeenCalledTimes(2);
      expect(logUserAction.mock.calls[0][0]).toMatchObject({ name: 'click' });
      expect(logUserAction.mock.calls[1][0]).toMatchObject({ name: 'navigate' });
      expect((logUserAction.mock.calls[0][1] as any).context.options.browserSessionId).toBe(id);
    });

    it('creates session directories lazily, retries transient failures, and completes close even if closer log fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const parent = makeTempDirSync('mcp-a11y-lazy-log-');
      const outputDir = path.join(parent, 'out');
      fs.writeFileSync(outputDir, ''); // Obstruct first log creation.

      const config = await resolveConfig({ saveSession: true, outputDir });
      const { factory } = makeFactory();
      const registry = new BrowserSessionRegistry();
      const sessionDirs = () => fs.readdirSync(outputDir).filter(name => name.startsWith('session-'));

      const listOnly = await makeBackend(factory, { config, registry });
      await listOnly.listTools();

      const opener = await makeBackend(factory, { config, registry });
      expect((await opener.callTool('browser_session_open', {})).isError).toBe(true);

      // Clear obstruction: opener retries instead of memoizing the rejection.
      fs.rmSync(outputDir);
      const id = await openSession(opener);
      expect(sessionDirs()).toHaveLength(1);

      // Routing from a fresh stateless backend reuses the opener's directory.
      const router = await makeBackend(factory, { config, registry });
      expect((await router.callTool('browser_tabs', { action: 'list', browserSessionId: id })).isError).not.toBe(true);
      expect(sessionDirs()).toHaveLength(1);

      // Closing backend failing SessionLog.create still reports completed close as success.
      vi.spyOn(SessionLog.prototype, 'logResponse').mockImplementation(() => {});
      vi.spyOn(SessionLog, 'create').mockRejectedValue(new Error('EACCES: output volume unavailable'));
      const closer = await makeBackend(factory, { config, registry });
      const closed = await closer.callTool('browser_session_close', { browserSessionId: id });
      expect(closed.isError).not.toBe(true);
      expect(textOf(closed)).toContain(id);
      const again = await closer.callTool('browser_session_close', { browserSessionId: id });
      expect(again.isError).toBe(true);
      expect(textOf(again)).toContain('Unknown browserSessionId');
    });

    it('mints a handle only after its opener log is ready and reuses that log across stateless callers', async () => {
      const outputDir = makeTempDirSync('mcp-log-ownership-');
      const config = await resolveConfig({ saveSession: true, outputDir });
      const create = vi.spyOn(SessionLog, 'create');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const logResponse = vi.spyOn(SessionLog.prototype, 'logResponse').mockImplementation(() => {});
      await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 4 }), async (failures, sessions) => {
        const registry = new BrowserSessionRegistry();
        const open = vi.spyOn(registry, 'open');
        const { factory } = makeFactory();
        const client = () => makeBackend(factory, { config, registry, clientName: 'test' });
        const opener = await client();
        try {
          create.mockClear();
          logResponse.mockClear();
          await opener.listTools();
          expect(create).not.toHaveBeenCalled();
          for (let i = 0; i < failures; i++) {
            create.mockRejectedValueOnce(new Error('log not writable'));
            expect((await opener.callTool('browser_session_open', {})).isError).toBe(true);
            expect(open).not.toHaveBeenCalled();
          }
          const ids = await Promise.all(Array.from({ length: sessions }, () => openSession(opener)));
          expect(new Set(ids).size).toBe(sessions);
          expect(create).toHaveBeenCalledTimes(failures + 1);
          const ownerLog = await create.mock.results.at(-1)!.value;
          expect(logResponse).toHaveBeenCalledTimes(sessions);
          for (const [i, [response]] of logResponse.mock.calls.entries()) {
            expect(response.toolName).toBe('browser_session_open');
            expect(logResponse.mock.contexts[i]).toBe(ownerLog);
          }
          for (const browserSessionId of ids) {
            const router = await client();
            try {
              const nextEntry = logResponse.mock.calls.length;
              let logged = '';
              logResponse.mockImplementationOnce(response => { logged = response.result(); });
              const closingContext = router.peekSession(browserSessionId);
              const queues = vi.spyOn(Context.prototype, 'closedCurrentTabs').mockImplementation(function(this: Context) {
                return { urls: [this === closingContext ? 'https://closed.example/' : 'https://default.example/'], omitted: 0 };
              });
              const consumed = vi.spyOn(Context.prototype, 'consumeClosedCurrentTabs');
              const result = await router.callTool('browser_session_close', { browserSessionId });
              expect(consumed.mock.contexts).toEqual([closingContext]);
              consumed.mockRestore();
              queues.mockRestore();
              expect(result.isError).not.toBe(true);
              expect(textOf(result)).toContain('- Current tab was closed: https://closed.example/');
              expect(textOf(result)).not.toContain('https://default.example/');
              expect(logged).toBe(`Closed browser session "${browserSessionId}".\n- Current tab was closed: https://closed.example/`);
              expect(logResponse).toHaveBeenCalledTimes(nextEntry + 1);
              expect(logResponse.mock.calls[nextEntry][0]).toMatchObject({ toolName: 'browser_session_close', toolArgs: { browserSessionId } });
              expect(logResponse.mock.contexts[nextEntry]).toBe(ownerLog);
            } finally {
              router.serverClosed();
            }
          }
          expect(create).toHaveBeenCalledTimes(failures + 1);
        } finally {
          opener.serverClosed();
          await registry.disposeAll();
        }
      }), { numRuns: 8, examples: [[1, 2]] });
    });
  });

  it('advertises browserSessionId on browser tools and close, but not open', async () => {
    const { factory } = makeFactory();
    const backend = await makeBackend(factory);
    const byName = new Map((await backend.listTools()).map(tool => [tool.name, tool as any]));

    expect(byName.get('browser_navigate').inputSchema.properties.browserSessionId).toMatchObject({ type: 'string' });
    expect(byName.get('browser_session_open').inputSchema.properties?.browserSessionId).toBeUndefined();
    expect(byName.get('browser_session_close').inputSchema.properties.browserSessionId).toMatchObject({ type: 'string' });
    expect(byName.get('browser_session_close').inputSchema.required).toContain('browserSessionId');
  });

  it('refreshes TTL on use and reaps idle sessions once TTL elapses', async () => {
    vi.useFakeTimers();
    const { factory, created } = makeFactory();
    const backend = await makeBackend(factory);
    const id = await openSession(backend);

    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(TTL_MS / 2);
      expect((await backend.callTool('browser_tabs', { action: 'list', browserSessionId: id })).isError).not.toBe(true);
    }
    expect(created[0].close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TTL_MS + 60_000);
    expect(created[0].close).toHaveBeenCalled();
    await expect(backend.callTool('browser_tabs', { action: 'list', browserSessionId: id }))
        .rejects.toThrow(/Unknown browserSessionId/);
  });

  it('keeps the session alive past TTL across overlapping calls and refuses close while any call runs', async () => {
    vi.useFakeTimers();
    const { factory, created } = makeFactory();
    const backend = await makeBackend(factory);
    const id = await openSession(backend);
    await backend.callTool('browser_tabs', { action: 'list', browserSessionId: id });

    const releaseFirst = deferNewPage(created[0]);
    const releaseSecond = deferNewPage(created[0]);
    const first = backend.callTool('browser_tabs', { action: 'new', browserSessionId: id });
    await waitForCalls(created[0].newPage, 1);
    const second = backend.callTool('browser_tabs', { action: 'new', browserSessionId: id });
    await waitForCalls(created[0].newPage, 2);

    // First completes; second still runs -> close is refused and TTL does not reap.
    releaseFirst();
    await first;
    const refused = await backend.callTool('browser_session_close', { browserSessionId: id });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('still has a tool call running');
    await vi.advanceTimersByTimeAsync(TTL_MS * 3);
    expect(created[0].close).not.toHaveBeenCalled();

    releaseSecond();
    expect((await second).isError).not.toBe(true);

    // Once genuinely idle, either close or TTL expiry disposes the session.
    await vi.advanceTimersByTimeAsync(TTL_MS + 60_000);
    expect(created[0].close).toHaveBeenCalled();
  });

  it.each(['browser_session_close', 'the TTL reaper'])('lets %s dispose a session whose only work left is a held restore', async closer => {
    vi.useFakeTimers();
    const { factory, created } = makeFactory();
    const context = new Context({ tools: [], config: await resolveConfig({}), browserContextFactory: factory, sessionLog: undefined, clientInfo: {}, browserSession: true });
    await context.ensureTab();
    context.holdExclusiveUntil('scan_page_matrix', new Promise(() => {}));
    const registry = new BrowserSessionRegistry(TTL_MS);
    const id = registry.open(() => context);

    if (closer === 'browser_session_close')
      await registry.close(id);
    else
      await vi.advanceTimersByTimeAsync(TTL_MS + 60_000);
    await vi.waitFor(() => expect(created[0].close).toHaveBeenCalled());
    expect(() => registry.resolve(id)).toThrow('Unknown browserSessionId');
    expect(context.isRunningTool()).toBe(false);
  });

  it('serverClosed disposes every session context and the default one', async () => {
    const { factory, created } = makeFactory();
    const backend = await makeBackend(factory);
    for (const id of [await openSession(backend), await openSession(backend), undefined])
      await backend.callTool('browser_tabs', id ? { action: 'list', browserSessionId: id } : { action: 'list' });
    expect(created).toHaveLength(3);

    backend.serverClosed();
    await vi.waitFor(() => {
      for (const fake of created)
        expect(fake.close).toHaveBeenCalled();
    });
  });

  it.each([
    { label: 'holds while download is pending then reaps when finished', settles: true, holdMs: TTL_MS + 60_000, reapMs: 60_000 },
    { label: 'reaps a stalled download once the bounded grace period lapses', settles: false, holdMs: TTL_MS + TTL_MS / 2, reapMs: TTL_MS / 2 + 60_000 },
  ])('$label', async ({ settles, holdMs, reapMs }) => {
    vi.useFakeTimers();
    let pendingDownload = true;
    const context = {
      isRunningTool: () => false,
      recordingActivityAt: () => undefined,
      hasPendingDownloads: () => pendingDownload,
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as Context;
    new BrowserSessionRegistry(TTL_MS).open(() => context);

    await vi.advanceTimersByTimeAsync(holdMs);
    expect(context.dispose).not.toHaveBeenCalled();
    if (settles)
      pendingDownload = false;
    await vi.advanceTimersByTimeAsync(reapMs);
    expect(context.dispose).toHaveBeenCalled();
  });

  it('expires only after running calls finish, recording activity ends and the bounded download grace elapses', async () => {
    vi.useFakeTimers();
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 1000 }), fc.integer({ min: 1, max: 4 }), fc.boolean(), fc.boolean(), async (ttl, count, pendingDownload, recording) => {
      const registry = new BrowserSessionRegistry(ttl);
      const { factory } = makeFactory();
      const context = new Context({ tools: [], config: await resolveConfig({}), browserContextFactory: factory, clientInfo: {}, sessionLog: undefined });
      const dispose = vi.spyOn(context, 'dispose');
      vi.spyOn(context, 'hasPendingDownloads').mockReturnValue(pendingDownload);
      const activity = vi.spyOn(context, 'recordingActivityAt');
      const id = registry.open(() => context);
      try {
        const calls = Array.from({ length: count }, () => context.beginToolCall('browser_tabs'));
        for (const done of calls) {
          await vi.advanceTimersByTimeAsync(ttl * 3);
          await expect(registry.close(id)).rejects.toThrow('still has a tool call running');
          done();
          done();
        }
        await vi.advanceTimersByTimeAsync(ttl - 1);
        if (recording)
          activity.mockReturnValue(Date.now());
        await vi.advanceTimersByTimeAsync(1);
        if (recording || pendingDownload) {
          expect(dispose).not.toHaveBeenCalled();
          activity.mockReturnValue(undefined);
          await vi.advanceTimersByTimeAsync(ttl - 1);
          expect(dispose).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(() => registry.resolve(id)).toThrow('Unknown browserSessionId');
      } finally {
        await registry.disposeAll();
      }
    }), { numRuns: 24, examples: [[100, 2, true, true], [100, 1, true, false], [100, 1, false, true], [100, 1, false, false]] });
  });

  it('parses the TTL override defensively', () => {
    const original = process.env.PLAYWRIGHT_MCP_BROWSER_SESSION_TTL_MS;
    try {
      for (const [raw, expected] of [[undefined, TTL_MS], ['60000', 60000], ['   ', TTL_MS], ['soon', TTL_MS], ['0', 0]] as const) {
        if (raw === undefined)
          delete process.env.PLAYWRIGHT_MCP_BROWSER_SESSION_TTL_MS;
        else
          process.env.PLAYWRIGHT_MCP_BROWSER_SESSION_TTL_MS = raw;
        expect(browserSessionTtlMs()).toBe(expected);
      }
    } finally {
      if (original === undefined)
        delete process.env.PLAYWRIGHT_MCP_BROWSER_SESSION_TTL_MS;
      else
        process.env.PLAYWRIGHT_MCP_BROWSER_SESSION_TTL_MS = original;
    }
  });
});
