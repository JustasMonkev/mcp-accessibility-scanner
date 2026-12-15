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
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/client';
import { describe, it, onTestFinished, vi } from 'vitest';
import type { BrowserContext } from 'playwright-core';
import { BrowserServerBackend } from '../../src/browserServerBackend.js';
import { BrowserSessionRegistry } from '../../src/browser/browserSessions.js';
import type { Context } from '../../src/browser/context.js';
import { resolveConfig } from '../../src/config.js';
import { createConnection } from '../../src/index.js';
import { InProcessTransport } from '../../src/mcp/inProcessTransport.js';
import type { CallToolRequestContext } from '../../src/mcp/server.js';
import type { Response } from '../../src/response.js';
import { VSCodeBrowserContextFactory } from '../../src/vscode/browserContextFactory.js';
import { connectInProcessClient, textOf } from '../helpers/fixtures.js';

const echoSchema = {
  type: 'object',
  properties: { browserSessionId: { type: 'number' }, _meta: { type: 'string' } },
  required: ['browserSessionId', '_meta'],
};

const echoTool = (description: string, name = 'echo') => ({ name, description, inputSchema: echoSchema });

function contextHarness(label: string) {
  let tools = [echoTool(label)];
  let busy = 0;
  let calls = 0;
  let reads = 0;
  let disposed = false;
  let received: unknown;
  let evaluations = 0;
  let transferredBytes = 0;
  let read = async () => tools;
  let execute: (value: unknown) => unknown = value => value;
  const page = Object.assign(new EventEmitter(), { frames: () => [frame], isClosed: () => false });
  const sandbox = vm.createContext({
    window: {}, navigator: {}, performance: { timeOrigin: 1 }, TextEncoder, TextDecoder,
    document: { modelContext: {
      getTools: async () => { ++reads; return read(); },
      executeTool: async (_tool: unknown, input: string) => {
        ++calls;
        received = JSON.parse(input);
        return execute(received);
      },
    } },
  });
  const frame = {
    url: () => 'https://example.test', isDetached: () => false,
    evaluate: async (fn: Function, argument: unknown) => {
      ++evaluations;
      try {
        const serialized = JSON.stringify(await vm.runInContext(`(${fn.toString()})`, sandbox)(argument));
        transferredBytes = Buffer.byteLength(serialized);
        return JSON.parse(serialized);
      } catch (error) {
        const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
        transferredBytes = Buffer.byteLength(message);
        throw error;
      }
    },
  };
  const context = {
    config: {}, currentTab: () => tab,
    toolSignal: (signal = new AbortController().signal) => signal,
    beginToolCall: () => { ++busy; return () => --busy; },
    runToolCall: (_endToolCall: () => void, work: () => Promise<unknown>) => work(),
    currentTabOrDie: () => tab,
    beginSessionHold: () => { ++busy; return () => --busy; },
    isRunningTool: () => busy > 0,
    recordingActivityAt: () => undefined, hasPendingDownloads: () => false,
    takeDownloadErrors: () => [],
    closedCurrentTabs: () => ({ urls: [], omitted: 0 }),
    consumeClosedCurrentTabs: () => undefined,
    acknowledgeCurrentTab: () => undefined,
    resumeAfterIdle: async () => undefined, resolveSessionLog: async () => undefined,
    dispose: async () => { disposed = true; },
  };
  const tab = {
    context, page, modalStates: () => [], operationTimeout: () => 25,
    isCurrentTab: () => true, isClosed: () => page.isClosed(), updateTitle: async () => undefined,
  };
  return {
    context, tab, calls: () => calls, busy: () => busy, reads: () => reads, disposed: () => disposed,
    evaluations: () => evaluations, transferredBytes: () => transferredBytes, received: () => received,
    setRead: (value: typeof read) => { read = value; },
    setTools: (value: typeof tools) => { tools = value; },
    removeTools: () => { tools = []; },
    setExecute: (value: typeof execute) => { execute = value; },
  };
}

function backendHarness(shared?: Map<string, ReturnType<typeof contextHarness>['context']>, stateless = true, autoClose = true) {
  const defaultContext = contextHarness('default');
  const sessions = shared ?? new Map();
  let notifications = 0;
  const registry = {
    resolve: (id: string) => {
      const context = sessions.get(id);
      if (!context)
        throw new Error('Unknown browserSessionId');
      return context;
    },
    touch: () => {}, disposeAll: async () => {},
  };
  // SAFETY: this fixture bypasses browser launch and injects only the private state used by list/call/close.
  const backend = Object.assign(Object.create(BrowserServerBackend.prototype), {
    _tools: [], _toolsByName: new Map(), _mcpTools: [], _config: {}, _browserContextFactory: {},
    _context: defaultContext.context, _sessionRegistry: registry, _sharedSessionRegistry: registry,
    _ephemeralDefaultContext: stateless, _closed: false,
    _notifyToolListChanged: async () => { ++notifications; },
  }) as BrowserServerBackend;
  if (autoClose)
    onTestFinished(() => backend.serverClosed());
  return { backend, defaultContext, sessions, notifications: () => notifications };
}

function request(browserSessionId?: string, signal = new AbortController().signal): CallToolRequestContext {
  return { signal, requestId: 1, sendNotification: async () => {}, _meta: browserSessionId ? { browserSessionId } : undefined };
}

const input = { browserSessionId: 42, _meta: 'page metadata, not routing' };

describe('WebMCP backend scope and argument contracts', () => {
  it('repeatedly lists shared-browser tools without prompting for a browser that needs approval', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.integer({ min: 1, max: 5 }), async (stateless, needsUser, calls) => {
      const h = backendHarness(undefined, stateless, false);
      let attached = false;
      const ensureTab = vi.fn(async () => { attached = true; return h.defaultContext.tab; });
      Object.assign(h.defaultContext.context, { currentTab: () => attached ? h.defaultContext.tab : undefined, ensureTab });
      Object.assign(h.backend, { _browserContextFactory: { sharedContext: true, attachNeedsUser: needsUser } });
      try {
        for (let i = 0; i < calls; i++)
          assert.equal((await h.backend.listTools()).some(tool => tool.name.startsWith('webmcp_')), !needsUser);
        assert.equal(ensureTab.mock.calls.length, needsUser ? 0 : 1);
      } finally {
        h.backend.serverClosed();
      }
    }), { numRuns: 12, examples: [[false, false, 1], [false, true, 1], [true, true, 3]] });
  });

  it('isolates listed sessions, preserves page routing-like arguments and rejects cross-scope or invalid metadata', async () => {
    const h = backendHarness();
    const a = contextHarness('session A');
    const b = contextHarness('session B');
    h.sessions.set('bs_a_secret', a.context);
    h.sessions.set('bs_b_secret', b.context);

    const [defaultTool] = await h.backend.listTools();
    const [aTool] = await h.backend.listTools(request('bs_a_secret'));
    const [bTool] = await h.backend.listTools(request('bs_b_secret'));
    assert.notEqual(defaultTool.name, aTool.name);
    assert.notEqual(aTool.name, bTool.name);
    assert.match(aTool.description ?? '', /session A$/);
    assert.doesNotMatch(JSON.stringify(aTool), /bs_a_secret|bs_b_secret|session B/);
    assert.deepEqual(aTool.inputSchema.required, ['browserSessionId', '_meta']);

    // Default and routed calls forward page-owned browserSessionId/_meta intact.
    assert.notEqual((await h.backend.callTool(aTool.name, input, request('bs_a_secret'))).isError, true);
    assert.deepEqual(a.received(), input);
    assert.equal(h.defaultContext.calls(), 0);
    assert.equal(a.busy(), 0);

    assert.notEqual((await h.backend.callTool(defaultTool.name, input, request())).isError, true);
    assert.deepEqual(h.defaultContext.received(), input);

    // Cross-scope cached name cannot execute in another session.
    const sameDescA = contextHarness('session');
    const sameDescB = contextHarness('session');
    h.sessions.set('bs_same_a', sameDescA.context);
    h.sessions.set('bs_same_b', sameDescB.context);
    const [sameTool] = await h.backend.listTools(request('bs_same_a'));
    assert.equal((await h.backend.callTool(sameTool.name, input, request('bs_same_b'))).isError, true);
    assert.equal(sameDescA.calls() + sameDescB.calls(), 0);

    // Unknown or malformed scope metadata rejects without touching default-scope discovery.
    const readsBefore = h.defaultContext.reads();
    await assert.rejects(h.backend.listTools(request('missing')), /Unknown browserSessionId/);
    // SAFETY: deliberately invalid metadata exercises runtime validation.
    await assert.rejects(h.backend.listTools({ _meta: { browserSessionId: 12 } }), /Invalid WebMCP metadata/);
    assert.equal(h.defaultContext.reads(), readsBefore);
  });

  it('logs the metadata route apart from page-owned arguments', async () => {
    const h = backendHarness();
    const a = contextHarness('session A');
    const logged: { args: Record<string, unknown>, meta?: Record<string, unknown> }[] = [];
    const sessionLog = { logResponse: (response: Response, meta?: Record<string, unknown>) => logged.push({ args: response.toolArgs, meta }) };
    Object.assign(a.context, { resolveSessionLog: async () => sessionLog });
    Object.assign(h.backend, { _sessionLog: Promise.resolve(sessionLog) });
    h.sessions.set('bs_a', a.context);
    const [routed] = await h.backend.listTools(request('bs_a'));
    await h.backend.callTool(routed.name, input, request('bs_a'));
    const [unrouted] = await h.backend.listTools();
    await h.backend.callTool(unrouted.name, input, request());
    assert.deepEqual(logged, [{ args: input, meta: { browserSessionId: 'bs_a' } }, { args: input, meta: undefined }]);
  });

  it('logs a page tool call with the closure notice its response carries', async () => {
    const h = backendHarness();
    const logged: string[] = [];
    Object.assign(h.backend, { _sessionLog: Promise.resolve({ logResponse: (response: Response) => logged.push(response.result()) }) });
    Object.assign(h.defaultContext.context, { closedCurrentTabs: () => ({ urls: ['https://closed.example/'], omitted: 0 }) });
    const [tool] = await h.backend.listTools();
    const result = await h.backend.callTool(tool.name, input, request());
    assert.match(JSON.stringify(result.content), /Current tab was closed: https:\/\/closed\.example\//);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /Current tab was closed: https:\/\/closed\.example\//);
  });

  it('releases the session busy marker on timeout and keeps suppression stable across descriptor changes', async () => {
    const h = backendHarness();
    const [first] = await h.backend.listTools();
    h.defaultContext.setExecute(() => new Promise(() => {}));
    const timedOut = await h.backend.callTool(first.name, input, request());
    assert.equal(timedOut.isError, true);
    assert.match(textOf(timedOut), /timed out.*may still be running/);
    assert.equal(h.defaultContext.busy(), 0);

    h.defaultContext.setTools([echoTool('changed')]);
    const [changed] = await h.backend.listTools();
    assert.notEqual(changed.name, first.name);
    assert.match(textOf(await h.backend.callTool(changed.name, input, request())), /previous invocation.*still running/);
    assert.equal(h.defaultContext.calls(), 1);
  });

  it('records exactly the discovered page or rejects when selection changes during discovery', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 8 }), async selections => {
      const h = backendHarness(undefined, true, false);
      try {
        const [tool] = await h.backend.listTools();
        const discovered = h.defaultContext.tab;
        const other = { ...discovered, page: Object.assign(new EventEmitter(), { frames: () => [], isClosed: () => false }) };
        let current: typeof discovered = discovered;
        const recorded: unknown[] = [];
        Object.assign(h.defaultContext.context, {
          currentTab: () => current,
          currentTabOrDie: () => { recorded.push(current.page); return current; },
        });
        // A non-exclusive browser_tabs select lands while the call's discovery is pending.
        h.defaultContext.setRead(async () => {
          for (const selectOther of selections)
            current = selectOther ? other : discovered;
          return [echoTool('default')];
        });
        const result = await h.backend.callTool(tool.name, input, request());
        if (current === discovered) {
          assert.notEqual(result.isError, true);
          assert.equal(h.defaultContext.calls(), 1);
          assert.deepEqual(recorded, [discovered.page]);
        } else {
          assert.equal(result.isError, true);
          assert.match(textOf(result), /tab changed/);
          assert.equal(h.defaultContext.calls(), 0);
          assert.deepEqual(recorded, []);
        }
      } finally {
        h.backend.serverClosed();
      }
    }), { numRuns: 12, examples: [[[true]], [[true, false]]] });
  });

  it('rejects arguments that do not match the advertised schema before page invocation', async () => {
    const h = backendHarness();
    const [tool] = await h.backend.listTools();
    const evaluations = h.defaultContext.evaluations();
    const result = await h.backend.callTool(tool.name, { browserSessionId: 'wrong', _meta: 'ok' }, request());
    assert.equal(result.isError, true);
    assert.match(textOf(result), /Invalid WebMCP arguments/);
    assert.equal(h.defaultContext.calls(), 0);
    assert.equal(h.defaultContext.evaluations(), evaluations + 1, 'only re-discovery should evaluate in the page');
  });

  it('bounds page-thrown errors at whole UTF-8 characters before transfer', async () => {
    const char = fc.constantFrom('x', 'é', '€', '😀');
    await fc.assert(fc.asyncProperty(char, fc.integer({ min: -12, max: 5 }), async (unit, offset) => {
      const h = backendHarness(undefined, true, false);
      try {
        const [tool] = await h.backend.listTools();
        const message = unit.repeat(Math.floor(2048 / Buffer.byteLength(unit)) + offset);
        h.defaultContext.setExecute(() => { throw new Error(message); });
        const result = await h.backend.callTool(tool.name, input, request());
        assert.equal(result.isError, true);
        const prefix = 'Error: ';
        const fits = Math.min(message.length / unit.length, Math.floor((2048 - Buffer.byteLength(prefix)) / Buffer.byteLength(unit)));
        const bounded = prefix + unit.repeat(fits);
        assert.ok(textOf(result).includes(bounded));
        // One protocol status marker and the two quotes added by JSON transfer.
        assert.equal(h.defaultContext.transferredBytes(), Buffer.byteLength(bounded) + 3);
      } finally {
        h.backend.serverClosed();
      }
    }), { numRuns: 12, examples: [['€', 9318], ['😀', 0], ['x', -12]] });
  });

  it('omits every registration whose page name is ambiguous', async () => {
    const h = backendHarness();
    h.defaultContext.setTools([
      echoTool('first', 'duplicate'),
      ...Array.from({ length: 128 }, (_, i) => echoTool('', `unique-${i}`)),
      echoTool('second', 'duplicate'),
    ]);
    const listed = await h.backend.listTools();
    assert.equal(listed.length, 128);
    assert.ok(listed.every(tool => !tool.name.includes('duplicate')));
  });

  it.each(['expires', 'cancels'] as const)('holds explicit session during listing until discovery %s', async mode => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const h = backendHarness();
    const a = contextHarness('session');
    const registry = new BrowserSessionRegistry(mode === 'expires' ? 10 : 0);
    onTestFinished(() => registry.disposeAll());
    // SAFETY: the fixture implements the Context methods used by the real registry.
    const id = registry.open(() => a.context as unknown as Context);
    Object.assign(h.backend, { _sessionRegistry: registry, _sharedSessionRegistry: registry });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    a.setRead(async () => { started.resolve(); await finish.promise; return []; });
    const controller = new AbortController();
    const listing = h.backend.listTools(request(id, controller.signal));
    onTestFinished(async () => { finish.resolve(); await listing.catch(() => {}); });
    await started.promise;
    if (mode === 'expires') {
      await vi.advanceTimersByTimeAsync(25);
      assert.equal(a.disposed(), false);
      assert.equal(registry.resolve(id), a.context);
      await assert.rejects(registry.close(id), /still has a tool call running/);
      finish.resolve();
      assert.deepEqual(await listing, []);
    } else {
      const rejection = assert.rejects(listing, /cancel listing/);
      controller.abort(new Error('cancel listing'));
      await vi.advanceTimersByTimeAsync(0);
      await rejection;
    }
    assert.equal(a.busy(), 0);
    await registry.close(id);
    assert.equal(a.disposed(), true);
  });

  it('keeps built-in tools listable when attaching the shared browser fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    for (const stateless of [false, true]) {
      const h = backendHarness(undefined, stateless);
      const builtIn = { name: 'browser_snapshot', inputSchema: { type: 'object' as const } };
      Object.assign(h.defaultContext.context, {
        currentTab: () => undefined,
        ensureTab: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9222'); },
      });
      Object.assign(h.backend, { _mcpTools: [builtIn], _browserContextFactory: { sharedContext: true } });
      assert.deepEqual(await h.backend.listTools(request()), [builtIn]);
    }
  });

  it('attaches the extension for a listing when a token makes approval unnecessary', async () => {
    const { ExtensionContextFactory } = await import('../../src/extension/extensionContextFactory.js');
    const factory = new ExtensionContextFactory({ browserChannel: 'chrome' });
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', '');
    assert.equal(factory.attachNeedsUser, true);
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', 'token');
    assert.equal(factory.attachNeedsUser, false);
    const h = backendHarness();
    let attached = false;
    Object.assign(h.defaultContext.context, {
      currentTab: () => attached ? h.defaultContext.tab : undefined,
      ensureTab: async () => { attached = true; return h.defaultContext.tab; },
    });
    Object.assign(h.backend, { _browserContextFactory: factory });
    const [tool] = await h.backend.listTools(request());
    assert.match(tool.name, /^webmcp_/);
  });

  it('attaches custom shared and VS Code contexts before their first tools/list', async () => {
    const makePage = (frame?: unknown) => Object.assign(new EventEmitter(), {
      frames: () => frame ? [frame] : [],
      isClosed: () => false,
      setDefaultNavigationTimeout: () => {},
      setDefaultTimeout: () => {},
    });

    // Custom context factory via createConnection.
    let opened = 0;
    const customPage = makePage();
    const customContext = Object.assign(new EventEmitter(), {
      pages: () => [],
      newPage: async () => { ++opened; customContext.emit('page', customPage); return customPage; },
      close: async () => {},
    });
    // SAFETY: this fixture implements only the BrowserContext surface reached by initial listing.
    const server = await createConnection({}, async () => customContext as unknown as BrowserContext);
    const customClient = new Client({ name: 'custom-context-test', version: '1' });
    onTestFinished(async () => { await customClient.close(); await server.close(); });
    await customClient.connect(new InProcessTransport(server));
    await customClient.listTools();
    assert.equal(opened, 1);

    // VS Code provider via VSCodeBrowserContextFactory.
    const docId = randomUUID();
    const vsPage = makePage({
      url: () => 'https://example.test', isDetached: () => false,
      evaluate: async () => JSON.stringify({ timeOrigin: 1, documentId: docId, tools: [{ name: 'prepare', title: 'Prepare audit state', description: '', inputSchema: { type: 'object' } }] }),
    });
    const browser = { contexts: () => [Object.assign(new EventEmitter(), { pages: () => [vsPage] })], close: async () => {} };
    const config = await resolveConfig({});
    // SAFETY: these fixtures implement only the connected browser surfaces reached by initial listing.
    const playwright = { chromium: { connect: async () => browser } } as unknown as typeof import('playwright-core');
    const { client: vsClient } = await connectInProcessClient(new BrowserServerBackend(config, new VSCodeBrowserContextFactory(config, playwright, 'ws://127.0.0.1:1234/')));
    assert.equal((await vsClient.listTools()).tools.filter(t => t.name.startsWith('webmcp_')).length, 1);
  });

  it('keeps the pre-init built-in catalog and declines session-specific discovery without attaching', async () => {
    const name = fc.stringMatching(/^tool_[a-z]{1,12}$/);
    await fc.assert(fc.asyncProperty(fc.uniqueArray(name, { maxLength: 8 }), fc.uuid(), async (names, id) => {
      const staticTools = names.map(name => ({ name, inputSchema: { type: 'object' } }));
      const backend = Object.assign(Object.create(BrowserServerBackend.prototype), { _mcpTools: staticTools }) as BrowserServerBackend;
      assert.deepEqual(await backend.listTools(), staticTools);
      await assert.rejects(backend.listTools({ _meta: { browserSessionId: `bs_${id}` } }), /Initialize the browser backend/);
    }), { numRuns: 16, examples: [[['tool_snapshot'], 'uninitialized']] });
  });

  it('honors pre-aborted list and call requests without page discovery or execution', async () => {
    const h = backendHarness();
    const listAbort = new AbortController();
    listAbort.abort(new Error('cancel listing'));
    await assert.rejects(h.backend.listTools(request(undefined, listAbort.signal)), /cancel listing/);
    assert.equal(h.defaultContext.reads(), 0);
    assert.equal(h.defaultContext.busy(), 0);

    const [tool] = await h.backend.listTools();
    const readsBefore = h.defaultContext.reads();
    const callResult = await h.backend.callTool(tool.name, input, request(undefined, AbortSignal.abort()));
    assert.equal(callResult.isError, true);
    assert.equal(h.defaultContext.reads(), readsBefore);
    assert.equal(h.defaultContext.busy(), 0);
  });

  it('releases a shared-context listing when initial attachment is cancelled', async () => {
    const h = backendHarness(undefined, false);
    const started = Promise.withResolvers<void>();
    let attachSignal: AbortSignal | undefined;
    Object.assign(h.defaultContext.context, {
      currentTab: () => undefined,
      ensureTab: async (signal?: AbortSignal) => { attachSignal = signal; started.resolve(); return new Promise(() => {}); },
    });
    Object.assign(h.backend, { _browserContextFactory: { sharedContext: true } });
    const controller = new AbortController();
    const listing = h.backend.listTools(request(undefined, controller.signal));
    await started.promise;
    controller.abort(new Error('cancel attachment'));
    await assert.rejects(listing, /cancel attachment/);
    assert.equal(h.defaultContext.busy(), 0);
    // The attachment that outlives the released caller must not open a page for it.
    assert.equal(attachSignal, controller.signal);
  });

  it('skips the post-call page read once a page tool call is cancelled', async () => {
    const h = backendHarness(undefined, false);
    const updateTitle = vi.fn(() => new Promise<void>(() => {}));
    Object.assign(h.defaultContext.tab, { updateTitle, operationTimeout: () => 60_000 });
    const started = Promise.withResolvers<void>();
    h.defaultContext.setExecute(() => { started.resolve(); return new Promise(() => {}); });
    const [tool] = await h.backend.listTools();
    const controller = new AbortController();
    const call = h.backend.callTool(tool.name, input, request(undefined, controller.signal));
    await started.promise;
    controller.abort(new Error('client cancelled'));
    const result = await call;
    assert.equal(result.isError, true);
    assert.match(textOf(result), /cancelled/);
    assert.equal(updateTitle.mock.calls.length, 0);
    assert.equal(h.defaultContext.busy(), 0);
  });

  it('refreshes the last listed session on stateful backends and never polls stateless backends', async () => {
    const stateful = backendHarness(undefined, false);
    const a = contextHarness('session A');
    stateful.sessions.set('bs_a', a.context);
    const [defaultTool] = await stateful.backend.listTools();
    await stateful.backend.listTools(request('bs_a'));
    a.removeTools();
    await stateful.backend.callTool(defaultTool.name, input, request());
    await vi.waitFor(() => assert.equal(stateful.notifications(), 1));
    assert.deepEqual(await stateful.backend.listTools(request('bs_a')), []);

    const stateless = backendHarness();
    await stateless.backend.listTools();
    // SAFETY: verifies lifecycle state without reaching a live browser.
    assert.equal((stateless.backend as unknown as { _webmcpObserver?: unknown })._webmcpObserver, undefined);
  });
});

it('routes a listed session across stateless backends independently of page-owned arguments', async () => {
  await fc.assert(fc.asyncProperty(fc.uuid(), fc.integer(), fc.string(), fc.boolean(), async (uuid, value, metadata, cancelled) => {
    const id = `bs_${uuid}`;
    const a = contextHarness('selected');
    const b = contextHarness('sibling');
    const sessions = new Map([[id, a.context], ['bs_other', b.context]]);
    const first = backendHarness(sessions, true, false);
    const [tool] = await first.backend.listTools(request(id));
    first.backend.serverClosed();
    const second = backendHarness(sessions, true, false);
    try {
      const args = { browserSessionId: value, _meta: metadata };
      assert.equal((await second.backend.callTool(tool.name, args, request('bs_other'))).isError, true);
      const signal = cancelled ? AbortSignal.abort() : new AbortController().signal;
      const result = await second.backend.callTool(tool.name, args, request(id, signal));
      assert.equal(result.isError === true, cancelled);
      assert.equal(a.calls(), cancelled ? 0 : 1);
      if (!cancelled)
        assert.deepEqual(a.received(), args);
      assert.equal(a.busy(), 0);
      assert.equal(b.calls() + second.defaultContext.calls(), 0);
    } finally {
      second.backend.serverClosed();
    }
  }), { numRuns: 24 });
});
