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
import { Client } from '@modelcontextprotocol/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { resolveConfig } from '../../src/config.js';
import { type CallToolRequestContext, type ServerBackend, type ServerBackendContext, wrapInProcess } from '../../src/mcp/server.js';
import { SharedClientSlot } from '../../src/mcp/sharedClientSlot.js';
import { ToolRelay } from '../../src/mcp/toolRelay.js';
import { ProxyBackend } from '../../src/mcp/proxyBackend.js';
import { VSCodeProxyBackend } from '../../src/vscode/host.js';
import { connectInProcessClient } from '../helpers/fixtures.js';
import { forwardTransport } from '../mcp/transportFixture.js';

type ProxyKind = 'direct' | 'VS Code';
type TransportFactory = () => ReturnType<typeof wrapInProcess>;

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function makeRequest(
  _meta?: CallToolRequestContext['_meta'],
  signal = new AbortController().signal,
  sendNotification: CallToolRequestContext['sendNotification'] = async () => {},
): CallToolRequestContext {
  return { signal, requestId: 1, sendNotification, _meta };
}

async function createProxyBackend(kind: ProxyKind, connect: TransportFactory, options?: { replacement?: boolean; slot?: SharedClientSlot }) {
  const backend = kind === 'direct'
    ? new ProxyBackend([
      { name: 'default', description: 'Default', connect },
      ...(options?.replacement ? [{ name: 'replacement', description: 'Replacement', connect }] : []),
    ])
    : new VSCodeProxyBackend(await resolveConfig({}), connect, options?.slot);
  onTestFinished(() => backend.serverClosed?.());
  return backend;
}

async function connectClient(backend: ServerBackend) {
  const handle = await connectInProcessClient(backend);
  handle.client.setRequestHandler('ping', () => ({}));
  return handle.client;
}

async function routingHarness(kind: ProxyKind, switched = false) {
  const calls: { destination: string, name?: string, args?: unknown, _meta?: CallToolRequestContext['_meta'] }[] = [];
  const connect = async (destination: string) => wrapInProcess({
    listTools: async request => { calls.push({ destination, _meta: request?._meta }); return []; },
    callTool: async (name, args, request) => {
      calls.push({ destination, name, args, _meta: request?._meta });
      const progressToken = request?._meta?.progressToken;
      if (progressToken !== undefined)
        await request!.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: 2, total: 3, message: 'Preparing audit' } });
      return { content: [] };
    },
  });
  const slot = switched ? new SharedClientSlot() : undefined;
  if (slot) {
    onTestFinished(() => slot.dispose());
    await slot.replace(async () => {
      const client = new Client({ name: 'switched-provider', version: '1' });
      client.setRequestHandler('ping', () => ({}));
      await client.connect(await connect('switched'));
      return client;
    });
  }
  const backend = await createProxyBackend(kind, () => connect('host'), { slot });
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'test', version: '1' });
  return { backend, calls };
}

describe.each<ProxyKind>(['direct', 'VS Code'])('WebMCP %s proxy', kind => {
  it('forwards listing metadata and page arguments unchanged through MCP', async () => {
    const { backend, calls } = await routingHarness(kind);
    const _meta = { browserSessionId: 'bs_host' };
    await backend.listTools({ _meta });
    const args = { browserSessionId: 42, _meta: 'page-owned metadata' };
    await backend.callTool('webmcp_page_tool', args, makeRequest(_meta));
    assert.deepEqual(calls, [
      { destination: 'host', _meta },
      { destination: 'host', name: 'webmcp_page_tool', args, _meta },
    ]);
  });

  it('preserves the upstream progress token and page-owned arguments for every routed call', async () => {
    const { backend, calls } = await routingHarness(kind);
    const token = fc.oneof(fc.integer(), fc.string({ maxLength: 20 }));
    await fc.assert(fc.asyncProperty(token, fc.string(), fc.boolean(), async (progressToken, metadata, routed) => {
      const args = { browserSessionId: 'page-owned session', _meta: metadata };
      const notifications: unknown[] = [];
      const _meta = routed ? { progressToken, browserSessionId: 'bs_host' } : { progressToken };
      await backend.callTool('webmcp_page_tool', args, makeRequest(_meta, undefined, async n => { notifications.push(n); }));
      assert.equal(typeof calls.at(-1)?._meta?.progressToken, 'number');
      assert.deepEqual(calls.at(-1)?.args, args);
      assert.deepEqual(notifications, [{ method: 'notifications/progress', params: { progressToken, progress: 2, total: 3, message: 'Preparing audit' } }]);
    }), { numRuns: 24, examples: [[0, '', true], [0, 'page metadata', false], ['', 'page', false]] });
  });

  it.each([
    { replacement: false, changed: false },
    { replacement: false, changed: true },
    { replacement: true, changed: false },
    { replacement: true, changed: true },
  ])('finishes discovery after the listing continuation (replacement: $replacement, changed: $changed)', async ({ replacement, changed }) => {
    const events: string[] = [];
    let innerContext!: ServerBackendContext;
    const connect = () => wrapInProcess({
      initialize: async context => { innerContext = context; },
      listTools: async () => [{ name: 'page_tool', inputSchema: { type: 'object' as const } }],
      callTool: async () => ({ content: [] }),
    });
    const backend = await createProxyBackend(kind, connect, { replacement });
    const listTools = Client.prototype.listTools;
    await backend.initialize({ notifyToolListChanged: async () => { events.push('list changed'); } }, { name: 'test', version: '1' });
    if (replacement) {
      await backend.listTools();
      await backend.callTool('browser_connect', kind === 'direct' ? { name: 'replacement' } : {});
      events.length = 0;
    }
    const spy = vi.spyOn(Client.prototype, 'listTools').mockImplementation(function(this: Client, ...args) {
      const response = Promise.withResolvers<Awaited<ReturnType<Client['listTools']>>>();
      void listTools.apply(this, args).then(result => {
        response.resolve(result);
        if (changed)
          void innerContext.notifyToolListChanged();
      }, response.reject);
      return response.promise;
    });
    onTestFinished(() => spy.mockRestore());
    const tools = await backend.listTools();
    events.push('list returned');
    assert.equal(tools[0].name, 'page_tool');
    await flush();
    assert.deepEqual(events, changed ? ['list returned', 'list changed'] : ['list returned']);
    events.length = 0;
    await innerContext.notifyToolListChanged();
    assert.deepEqual(events, ['list changed'], 'completed discovery no longer buffers idle changes');
  });

  it.each(['overlapping', 'before deferred notification'] as const)('retains catalog changes until %s listings settle', async startSecond => {
    let notifications = 0;
    let innerContext!: ServerBackendContext;
    let call = 0;
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const finish = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    onTestFinished(() => finish.forEach(gate => gate.resolve()));
    const backend = await createProxyBackend(kind, () => wrapInProcess({
      initialize: async context => { innerContext = context; },
      listTools: async () => {
        const index = call++;
        started[index].resolve();
        await finish[index].promise;
        return [];
      },
      callTool: async () => ({ content: [] }),
    }));
    await backend.initialize({ notifyToolListChanged: async () => { ++notifications; } }, { name: 'test', version: '1' });
    const first = backend.listTools();
    await started[0].promise;
    await innerContext.notifyToolListChanged();
    let second: Promise<unknown>;
    if (startSecond === 'overlapping') {
      second = backend.listTools();
      await started[1].promise;
      finish[0].resolve();
      await first;
    } else {
      finish[0].resolve();
      await first;
      second = backend.listTools();
      await started[1].promise;
    }
    await flush();
    assert.equal(notifications, 0);
    finish[1].resolve();
    await second;
    await flush();
    assert.equal(notifications, 1, 'the dirty flag survives the intervening listing');
  });

  it('preserves changes on first and replacement-provider listings and after rejected lists', async () => {
    let notifications = 0;
    const innerContexts: ServerBackendContext[] = [];
    let duringList: (() => Promise<void>) | undefined;
    const backend = await createProxyBackend(kind, () => wrapInProcess({
      initialize: async context => { innerContexts.push(context); },
      listTools: async () => { await duringList?.(); return []; },
      callTool: async () => ({ content: [] }),
    }), { replacement: true });
    await backend.initialize({ notifyToolListChanged: async () => { ++notifications; } }, { name: 'test', version: '1' });
    duringList = () => innerContexts[0].notifyToolListChanged();
    await backend.listTools();
    await flush();
    assert.equal(notifications, 1);

    await backend.callTool('browser_connect', kind === 'direct' ? { name: 'replacement' } : {});
    notifications = 0;
    duringList = () => innerContexts[1].notifyToolListChanged();
    await backend.listTools();
    await flush();
    assert.equal(notifications, 1);

    duringList = async () => { await innerContexts[1].notifyToolListChanged(); throw new Error('listing failed'); };
    notifications = 0;
    await assert.rejects(backend.listTools(), /listing failed/);
    await flush();
    assert.equal(notifications, 1, 'failed listing retains its buffered change');

    notifications = 0;
    await innerContexts[1].notifyToolListChanged();
    assert.equal(notifications, 1, 'failed listing preserves the previous recipient');
  });

  it.each(['response', 'error', 'closed'] as const)('delivers an in-flight catalog change after the outer list %s', async outcome => {
    let innerContext!: ServerBackendContext;
    let duringList: (() => Promise<void>) | undefined;
    let toolName = 'old_tool';
    const backend = await createProxyBackend(kind, () => wrapInProcess({
      initialize: async context => { innerContext = context; },
      listTools: async () => {
        const tools = [{ name: toolName, inputSchema: { type: 'object' as const } }];
        await duringList?.();
        return tools;
      },
      callTool: async () => ({ content: [] }),
    }));
    const client = await connectClient(backend);
    await client.listTools();
    const events: string[] = [];
    client.setNotificationHandler('notifications/tools/list_changed', () => { events.push('list changed'); });
    duringList = async () => {
      toolName = 'new_tool';
      await innerContext.notifyToolListChanged();
      await innerContext.notifyToolListChanged();
      if (outcome === 'error')
        throw new Error('listing failed');
    };
    if (outcome === 'error') {
      await assert.rejects(client.listTools(), /listing failed/);
      events.push('list error');
    } else {
      assert.equal((await client.listTools()).tools[0].name, 'old_tool');
      events.push('list response');
    }
    duringList = undefined;
    if (outcome === 'closed')
      await client.close();
    await flush();
    assert.deepEqual(events, outcome === 'closed' ? ['list response'] : [`list ${outcome}`, 'list changed']);
    if (outcome !== 'closed')
      assert.equal((await client.listTools()).tools[0].name, 'new_tool');
  });

  it('cancels downstream discovery and accepts the next request', async () => {
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const finished = Promise.withResolvers<void>();
    let holdList = false;
    let discoveryStopped = false;
    const controller = new AbortController();
    onTestFinished(() => { controller.abort(); finished.resolve(); });
    const backend = await createProxyBackend(kind, () => wrapInProcess({
      listTools: async requestContext => {
        if (holdList) {
          const signal = requestContext?.signal;
          const stop = () => finished.resolve();
          started.resolve(signal);
          signal?.addEventListener('abort', stop, { once: true });
          await finished.promise;
          signal?.removeEventListener('abort', stop);
          discoveryStopped = true;
        }
        return [];
      },
      callTool: async () => ({ content: [] }),
    }));
    const client = await connectClient(backend);
    await client.listTools();
    holdList = true;
    const rejected = assert.rejects(client.listTools(undefined, { signal: controller.signal }), /cancelled discovery/);
    const downstreamSignal = await started.promise;
    controller.abort(new Error('cancelled discovery'));
    await rejected;
    await flush();
    assert.ok(downstreamSignal, 'the server passes the request signal to discovery');
    assert.equal(downstreamSignal.aborted, true, 'cancellation reaches the inner server across both MCP transports');
    assert.equal(discoveryStopped, true, 'cancelled discovery has released its work');
    holdList = false;
    await client.listTools();
  });

  it('cancels downstream invocation without retrying the page action', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const finished = Promise.withResolvers<void>();
    let invocations = 0;
    const args = { browserSessionId: 42, _meta: 'page-owned' };
    const controller = new AbortController();
    onTestFinished(() => { controller.abort(); finished.resolve(); });
    const backend = await createProxyBackend(kind, () => wrapInProcess({
      listTools: async () => [],
      callTool: async (_name, received, request) => {
        ++invocations;
        assert.deepEqual(received, args);
        assert.equal(request?._meta?.browserSessionId, 'bs_host');
        const stop = () => finished.resolve();
        request.signal.addEventListener('abort', stop, { once: true });
        started.resolve(request.signal);
        await finished.promise;
        request.signal.removeEventListener('abort', stop);
        return { content: [] };
      },
    }));
    await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'test', version: '1' });
    const outcome = backend.callTool('webmcp_page_tool', args, makeRequest({ browserSessionId: 'bs_host' }, controller.signal))
        .then(() => 'completed without cancellation', String);
    const signal = await started.promise;
    controller.abort(new Error('cancelled action'));
    await flush();
    assert.equal(signal.aborted, true);
    assert.match(await outcome, /cancelled action/);
    assert.equal(invocations, 1, 'an uncertain page action is never retried');
  });
});

describe('WebMCP VS Code host specifics', () => {
  it('keeps metadata-routed tools at the host and page-owned arguments on the switched provider', async () => {
    const { backend, calls } = await routingHarness('VS Code', true);
    await backend.listTools({ _meta: { browserSessionId: 'bs_host' } });
    await backend.callTool('webmcp_page_tool', { browserSessionId: 'page input', _meta: 'page metadata' });
    const _meta = { browserSessionId: 'bs_host', progressToken: 'host-progress' };
    const notifications: unknown[] = [];
    const args = { browserSessionId: 42 };
    await backend.callTool('webmcp_page_tool', args, makeRequest(_meta, undefined, async value => { notifications.push(value); }));
    expect(calls).toStrictEqual([
      { destination: 'host', _meta: { browserSessionId: 'bs_host' } },
      { destination: 'switched', name: 'webmcp_page_tool', args: { browserSessionId: 'page input', _meta: 'page metadata' }, _meta: undefined },
      { destination: 'host', name: 'webmcp_page_tool', args, _meta: { ..._meta, progressToken: expect.any(Number) } },
    ]);
    assert.deepEqual(notifications, [{ method: 'notifications/progress', params: { progressToken: 'host-progress', progress: 2, total: 3, message: 'Preparing audit' } }]);
  });

  it('a settled old-provider listing cannot restore its notification recipient during a switch', async () => {
    let notifications = 0;
    let connections = 0;
    let oldContext!: ServerBackendContext;
    let emitChange = false;
    let switchAfterResponse = false;
    let switched: Promise<unknown> | undefined;
    const connect = async () => {
      const provider = connections++;
      const inner = await wrapInProcess({
        initialize: async context => {
          if (provider === 0)
            oldContext = context;
        },
        listTools: async () => {
          if (provider === 0 && emitChange)
            await oldContext.notifyToolListChanged();
          return [{ name: `tool_${provider}`, inputSchema: { type: 'object' as const } }];
        },
        callTool: async () => ({ content: [] }),
      });
      return forwardTransport(inner, message => {
        if (provider === 0 && switchAfterResponse && 'result' in message && 'tools' in message.result) {
          switchAfterResponse = false;
          switched = backend.callTool('browser_connect', {});
        }
      });
    };
    const backend = await createProxyBackend('VS Code', connect);
    onTestFinished(async () => { await switched; });
    await backend.initialize({ notifyToolListChanged: async () => { ++notifications; } }, { name: 'test', version: '1' });
    await backend.listTools();
    emitChange = switchAfterResponse = true;
    assert.equal((await backend.listTools())[0].name, 'tool_0');
    assert.ok(switched, 'the transport starts the switch after delivering the old response');
    await switched;
    await flush();
    assert.equal(notifications, 1, 'only the provider switch announces a catalog change');
    assert.equal((await backend.listTools())[0].name, 'tool_1');
  });
});

describe('downstream tool relay lifetime', () => {
  it('coalesces changes through every overlapping listing and suppresses pending deliveries on close', async () => {
    const order = fc.uniqueArray(fc.integer({ min: 1, max: 6 }), { minLength: 2, maxLength: 6 });
    await fc.assert(fc.asyncProperty(order, fc.boolean(), async (priorities, closeBeforeDelivery) => {
      const gates = priorities.map(() => Promise.withResolvers<void>());
      const entered = Promise.withResolvers<void>();
      let requests = 0;
      let downstream!: ServerBackendContext;
      let notifications = 0;
      const relay = new ToolRelay(async () => { ++notifications; }, error => { throw error; });
      const client = new Client({ name: 'property-relay', version: '1' });
      relay.observe(client);
      await client.connect(await wrapInProcess({
        initialize: async context => { downstream = context; },
        listTools: async () => {
          const gate = gates[requests++];
          if (requests === gates.length)
            entered.resolve();
          await gate.promise;
          return [];
        },
        callTool: async () => ({ content: [] }),
      }));
      try {
        const listings = gates.map(() => relay.listTools(client));
        await entered.promise;
        for (const { index } of priorities.map((priority, index) => ({ priority, index })).sort((a, b) => a.priority - b.priority)) {
          await downstream.notifyToolListChanged();
          assert.equal(notifications, 0);
          gates[index].resolve();
          await listings[index];
        }
        if (closeBeforeDelivery)
          relay.close();
        await flush();
        assert.equal(notifications, closeBeforeDelivery ? 0 : 1);
      } finally {
        relay.close();
        await client.close();
      }
    }), { numRuns: 12 });
  });

  it('ignores obsolete-client changes and clears buffered notifications on shutdown', async () => {
    const clients: Client[] = [];
    const contexts: ServerBackendContext[] = [];
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let selected: Client | undefined;
    let notifications = 0;
    const relay = new ToolRelay(client => selected === client ? Promise.resolve().then(() => { ++notifications; }) : undefined, error => { throw error; });
    onTestFinished(async () => {
      gates.forEach(gate => gate.resolve());
      relay.close();
      await Promise.all(clients.map(client => client.close()));
    });
    for (let index = 0; index < 2; ++index) {
      const client = new Client({ name: 'relay-client', version: '1' });
      client.setRequestHandler('ping', () => ({}));
      relay.observe(client);
      await client.connect(await wrapInProcess({
        initialize: async context => { contexts[index] = context; },
        listTools: async () => { await gates[index].promise; return []; },
        callTool: async () => ({ content: [] }),
      }));
      clients.push(client);
    }
    selected = clients[0];
    gates[0].resolve();
    await relay.listTools(clients[0]);
    await contexts[0].notifyToolListChanged();
    await flush();
    assert.equal(notifications, 1);

    const pending = relay.listTools(clients[1]);
    await flush();
    await contexts[1].notifyToolListChanged();
    gates[1].resolve();
    await pending;
    selected = clients[1];
    await contexts[0].notifyToolListChanged();
    assert.equal(notifications, 1, 'an obsolete client cannot notify the new recipient');

    relay.close();
    await flush();
    await contexts[0].notifyToolListChanged();
    await contexts[1].notifyToolListChanged();
    assert.equal(notifications, 1, 'shutdown suppresses late and buffered changes');
  });
});
