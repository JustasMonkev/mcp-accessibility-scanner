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
import { makeInnerBackend, mockProvider, refusingTransport } from '../helpers/proxy.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { ProxyBackend } from '../../src/mcp/proxyBackend.js';
import { SharedClientSlot } from '../../src/mcp/sharedClientSlot.js';
import { wrapInProcess } from '../../src/mcp/server.js';

import type { SharedProxySelection } from '../../src/mcp/proxyBackend.js';

describe('ProxyBackend', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards progress metadata and relays downstream progress notifications', async () => {
    const backend = new ProxyBackend([{
      name: 'default',
      description: 'Default provider',
      connect: vi.fn(),
    }]);

    const sendNotification = vi.fn(async () => undefined);
    const callTool = vi.fn(async (_params: any, options?: { onprogress?: (params: { progress: number; total?: number; message?: string }) => void }) => {
      options?.onprogress?.({
        progress: 1,
        total: 2,
        message: 'Scanning',
      });
      return {
        content: [{ type: 'text', text: '### Result\nok' }],
      };
    });
    (backend as any)._currentClient = { callTool };

    await backend.callTool('audit_site', { startUrl: 'https://example.com' }, {
      _meta: { progressToken: 'progress-123' },
      sendNotification,
    } as any);

    expect(callTool).toHaveBeenCalledWith(
        {
          name: 'audit_site',
          arguments: { startUrl: 'https://example.com' },
          _meta: { progressToken: 'progress-123' },
        },
        expect.objectContaining({
          onprogress: expect.any(Function),
        }),
    );
    expect(sendNotification).toHaveBeenCalledWith({
      method: 'notifications/progress',
      params: {
        progressToken: 'progress-123',
        progress: 1,
        total: 2,
        message: 'Scanning',
      },
    });
  });

  it('notifies clients when the exposed tool list changes after switching providers', async () => {
    const defaultInner = makeInnerBackend('scan_page');
    const alternateInner = makeInnerBackend('scan_page');
    const defaultListTools = vi.spyOn(defaultInner, 'listTools');
    const alternateListTools = vi.spyOn(alternateInner, 'listTools');
    const backend = new ProxyBackend([
      { name: 'default', description: 'Default provider', connect: async () => wrapInProcess(defaultInner) },
      { name: 'alternate', description: 'Alternate provider', connect: async () => wrapInProcess(alternateInner) },
    ]);
    const context = { notifyToolListChanged: vi.fn(async () => undefined) };
    await backend.initialize(context, { name: 'vitest', version: '1' });

    const switched = await backend.callTool('browser_connect', { name: 'alternate' });

    expect(switched.isError).not.toBe(true);
    expect(defaultInner.closed).toBe(1);
    // Announced even with matching built-in names: page tools depend on the
    // browser, and listing either provider would run page discovery.
    expect(context.notifyToolListChanged).toHaveBeenCalledTimes(1);
    expect(defaultListTools).not.toHaveBeenCalled();
    expect(alternateListTools).not.toHaveBeenCalled();
    backend.serverClosed?.();
  });

  // A switch connects the replacement before publishing it and only then
  // closes the client it replaced: a failed handshake must not strand the
  // connection without the client that was working.
  describe('switching the per-connection provider', () => {
    async function makeBackend(alternates: Record<string, () => Promise<any>>) {
      const defaultInner = makeInnerBackend('tool_default');
      const backend = new ProxyBackend([
        { name: 'default', description: 'Default provider', connect: async () => wrapInProcess(defaultInner) },
        ...Object.entries(alternates).map(([name, connect]) => ({ name, description: name, connect })),
      ]);
      const context = { notifyToolListChanged: vi.fn(async () => undefined) };
      await backend.initialize(context, { name: 'vitest', version: '1' });
      return { backend, defaultInner, context };
    }

    it('publishes only successful switches in submission order across a burst of replacement handshakes', async () => {
      await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 8 }), async succeeds => {
        const candidates = succeeds.map((_, i) => makeInnerBackend(`tool_${i}`));
        const lists = candidates.map(provider => vi.spyOn(provider, 'listTools'));
        const alternates = Object.fromEntries(candidates.map((candidate, i) => [
          `provider_${i}`, async () => succeeds[i] ? wrapInProcess(candidate) : refusingTransport(),
        ]));
        const { backend, defaultInner } = await makeBackend(alternates);
        try {
          const results = await Promise.all(succeeds.map((_, i) => backend.callTool('browser_connect', { name: `provider_${i}` })));
          expect(results.map(result => !result.isError)).toEqual(succeeds);
          for (const list of lists)
            expect(list).not.toHaveBeenCalled();
          const last = succeeds.lastIndexOf(true);
          const working = candidates[last] ?? defaultInner;
          const result = await backend.callTool(working.toolName, {});
          expect(result.content?.[0]).toMatchObject({ text: working.toolName });
          expect(defaultInner.closed).toBe(last === -1 ? 0 : 1);
          for (const [i, provider] of candidates.entries())
            expect(provider.closed).toBe(succeeds[i] && i !== last ? 1 : 0);
        } finally {
          backend.serverClosed?.();
        }
      }), { numRuns: 20, examples: [[[true, false, true]], [[false, false]], [[false, true]]] });
    });

    it('keeps the working client when the replacement handshake fails', async () => {
      const { backend, defaultInner, context } = await makeBackend({ alternate: async () => refusingTransport() });

      const result = await backend.callTool('browser_connect', { name: 'alternate' });

      expect(result.isError).toBe(true);
      expect(result.content?.[0]).toMatchObject({ type: 'text', text: expect.stringContaining('handshake refused') });
      expect(defaultInner.closed).toBe(0);
      expect(context.notifyToolListChanged).not.toHaveBeenCalled();
      const after = await backend.callTool('tool_default', {});
      expect((after.content?.[0] as any).text).toBe('tool_default');
      expect(defaultInner.calls).toEqual(['tool_default']);
      backend.serverClosed?.();
      await vi.waitFor(() => expect(defaultInner.closed).toBe(1));
    });

    it('serves from the working client while a replacement connects, and applies overlapping switches in call order', async () => {
      const first = makeInnerBackend('tool_first');
      const second = makeInnerBackend('tool_second');
      const { promise: firstGate, resolve: releaseFirst } = Promise.withResolvers<void>();
      const { backend, defaultInner } = await makeBackend({
        first: async () => {
          await firstGate;
          return wrapInProcess(first);
        },
        second: async () => wrapInProcess(second),
      });

      const switchingFirst = backend.callTool('browser_connect', { name: 'first' });
      const switchingSecond = backend.callTool('browser_connect', { name: 'second' });
      // While the first replacement is still connecting, the working client
      // stays published and open.
      const during = await backend.callTool('tool_default', {});
      expect((during.content?.[0] as any).text).toBe('tool_default');
      expect(defaultInner.closed).toBe(0);

      releaseFirst();
      expect((await switchingFirst).isError).not.toBe(true);
      expect((await switchingSecond).isError).not.toBe(true);

      const after = await backend.callTool('tool_second', {});
      expect((after.content?.[0] as any).text).toBe('tool_second');
      expect(defaultInner.closed).toBe(1);
      expect(first.closed).toBe(1);
      expect(second.closed).toBe(0);
      backend.serverClosed?.();
      await vi.waitFor(() => expect(second.closed).toBe(1));
    });

    it('lets a call routed to the working client finish when the replacement handshake completes first, then closes it', async () => {
      // An owned client was published without a lease, so the replacement
      // closed it the moment its handshake finished, failing a scan that had
      // been routed to it while the handshake was pending.
      const { promise: callGate, resolve: releaseCall } = Promise.withResolvers<void>();
      let callStarted = false;
      const defaultInner = {
        closed: 0,
        listTools: async () => [{ name: 'tool_default', description: 'd', inputSchema: { type: 'object' as const, properties: {} } }],
        callTool: async () => {
          callStarted = true;
          await callGate;
          return { content: [{ type: 'text' as const, text: 'late result' }] };
        },
        serverClosed: () => {
          defaultInner.closed++;
        },
      };
      const alternate = makeInnerBackend('tool_alternate');
      const { promise: handshakeGate, resolve: releaseHandshake } = Promise.withResolvers<void>();
      const backend = new ProxyBackend([
        { name: 'default', description: 'd', connect: async () => wrapInProcess(defaultInner) },
        {
          name: 'alternate',
          description: 'a',
          connect: async () => {
            await handshakeGate;
            return wrapInProcess(alternate);
          },
        },
      ]);
      await backend.initialize({ notifyToolListChanged: vi.fn(async () => undefined) }, { name: 'vitest', version: '1' });

      const switching = backend.callTool('browser_connect', { name: 'alternate' });
      const inFlight = backend.callTool('tool_default', {});
      await vi.waitFor(() => expect(callStarted).toBe(true));

      releaseHandshake();
      expect((await switching).isError).not.toBe(true);
      // The new client serves new calls while the old one drains.
      const fresh = await backend.callTool('tool_alternate', {});
      expect((fresh.content?.[0] as any).text).toBe('tool_alternate');
      expect(defaultInner.closed).toBe(0);

      releaseCall();
      const result = await inFlight;
      expect(result.isError).not.toBe(true);
      expect((result.content?.[0] as any).text).toBe('late result');
      await vi.waitFor(() => expect(defaultInner.closed).toBe(1));
      backend.serverClosed?.();
      await vi.waitFor(() => expect(alternate.closed).toBe(1));
    });

    it('does not connect a replacement once the connection closes', async () => {
      const alternates: ReturnType<typeof makeInnerBackend>[] = [];
      const { backend, defaultInner } = await makeBackend({
        alternate: async () => {
          const inner = makeInnerBackend('tool_alternate');
          alternates.push(inner);
          return wrapInProcess(inner);
        },
      });

      const switching = backend.callTool('browser_connect', { name: 'alternate' });
      backend.serverClosed?.();

      const result = await switching;
      expect(result.isError).toBe(true);
      expect((result.content?.[0] as any).text).toContain('disposed before the replacement could be published');
      expect(alternates).toHaveLength(0);
      await vi.waitFor(() => expect(defaultInner.closed).toBe(1));
    });
  });

  it('neither lists tools nor notifies while connecting the first provider', async () => {
    const backend = new ProxyBackend([
      {
        name: 'default',
        description: 'Default provider',
        connect: vi.fn(async () => ({ id: 'default-transport' })),
      },
    ] as any);
    const context = { notifyToolListChanged: vi.fn(async () => undefined) };
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    const listTools = vi.spyOn(Client.prototype, 'listTools');

    await backend.initialize(context, { name: 'vitest', version: '1' });

    expect(listTools).not.toHaveBeenCalled();
    expect(context.notifyToolListChanged).not.toHaveBeenCalled();
  });

  it('keeps the current provider connected when a switch fails validation', async () => {
    // validate() runs before the current client is torn down: a provider that
    // cannot serve the configuration (extension + storage state) must reject
    // the switch without stranding the session with no provider at all.
    const extensionConnect = vi.fn(async () => ({ id: 'extension-transport' }));
    const backend = new ProxyBackend([
      {
        name: 'default',
        description: 'Default provider',
        connect: vi.fn(async () => ({ id: 'default-transport' })),
      },
      {
        name: 'extension',
        description: 'Extension provider',
        validate: () => {
          throw new Error('Storage state cannot be applied in this mode. Stay on the "default" method.');
        },
        connect: extensionConnect,
      },
    ] as any);

    const currentClient = {
      callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
      close: vi.fn(async () => undefined),
    };
    (backend as any)._currentClient = currentClient;

    const result = await backend.callTool('browser_connect', { name: 'extension' });

    expect(result.isError).toBe(true);
    expect(result.content?.[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Storage state cannot be applied') });
    // The doomed switch never began: nothing was closed, nothing connected.
    expect(currentClient.close).not.toHaveBeenCalled();
    expect(extensionConnect).not.toHaveBeenCalled();
    // The session still serves tools through the previous provider.
    await backend.callTool('scan_page', {});
    expect(currentClient.callTool).toHaveBeenCalled();
  });

  // Stateless HTTP serves every handshake-free POST with a throwaway
  // ProxyBackend; a browser_connect switch must therefore be published
  // process-wide, or it reports success and silently reverts to the default
  // provider on the very next request.
  describe('process-scoped provider selection for stateless serving', () => {
    function makeSharedSetup() {
      const { instances: defaults, connect: connectDefault } = mockProvider('tool_default');
      const { instances: alternates, connect: connectAlternate, holdNext: holdAlternate } = mockProvider('tool_alternate');
      const makeProviders = () => [
        { name: 'default', description: 'Default provider', connect: connectDefault },
        { name: 'alternate', description: 'Alternate provider', connect: connectAlternate },
      ];
      const shared: SharedProxySelection = { slot: new SharedClientSlot(), providers: makeProviders() };
      const backendContext = { notifyToolListChanged: vi.fn(async () => undefined) };
      const clientVersion = { name: 'vitest', version: '1.0.0' };
      const openRequest = async () => {
        const backend = new ProxyBackend(makeProviders(), shared);
        await backend.initialize(backendContext, clientVersion);
        return backend;
      };

      const holdDefaultStart = () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        const connect = connectDefault.getMockImplementation()!;
        connectDefault.mockImplementationOnce(async () => {
          const transport = await connect();
          const start = transport.start.bind(transport);
          transport.start = async () => {
            await promise;
            await start();
          };
          return transport;
        });
        return resolve;
      };
      return { shared, defaults, alternates, connectDefault, connectAlternate, holdAlternate, holdDefaultStart, openRequest, backendContext, clientVersion };
    }

    it('does not discover tools while publishing or adopting a shared provider across stateless requests', async () => {
      await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('alternate', 'default'), { minLength: 1, maxLength: 6 }), async switches => {
        const list = vi.fn(async () => []);
        const providers = ['default', 'alternate'].map(name => ({
          name, description: name, connect: async () => wrapInProcess({ listTools: list, callTool: async () => ({ content: [{ type: 'text', text: name }] }) }),
        }));
        const shared = { slot: new SharedClientSlot(), providers };
        try {
          for (const name of switches) {
            const backend = new ProxyBackend(providers, shared);
            try {
              await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'test', version: '1' });
              expect((await backend.callTool('browser_connect', { name })).isError).not.toBe(true);
              expect((await backend.callTool('probe', {})).content?.[0]).toMatchObject({ text: name });
              expect(list).not.toHaveBeenCalled();
            } finally {
              backend.serverClosed?.();
            }
          }
        } finally {
          await shared.slot.dispose();
        }
      }), { numRuns: 12, examples: [[['alternate', 'default', 'alternate']]] });
    });

    it('keeps a browser_connect switch in force for later per-request backends', async () => {
      const { alternates, openRequest } = makeSharedSetup();

      const request1 = await openRequest();
      const switched = await request1.callTool('browser_connect', { name: 'alternate' });
      expect(switched.isError).not.toBe(true);
      // Response cleanup of the switching request must not tear down the
      // process-scoped client.
      request1.serverClosed?.();
      expect(alternates).toHaveLength(1);
      expect(alternates[0].closed).toBe(0);

      const request2 = await openRequest();
      const tools = await request2.listTools();
      expect(tools.map(tool => tool.name)).toContain('tool_alternate');
      const result = await request2.callTool('tool_alternate', {});
      expect((result.content?.[0] as any).text).toBe('tool_alternate');
      expect(alternates[0].calls).toContain('tool_alternate');
      // No second alternate connection was made, and this response's cleanup
      // leaves the shared client alive too.
      expect(alternates).toHaveLength(1);
      request2.serverClosed?.();
      expect(alternates[0].closed).toBe(0);
    });

    it('closes the shared client exactly once when switching back to the default provider', async () => {
      const { defaults, alternates, openRequest } = makeSharedSetup();

      const request1 = await openRequest();
      await request1.callTool('browser_connect', { name: 'alternate' });
      request1.serverClosed?.();

      const request2 = await openRequest();
      const back = await request2.callTool('browser_connect', { name: 'default' });
      expect(back.isError).not.toBe(true);
      expect(alternates[0].closed).toBe(1);
      // The rest of this exchange runs on an owned per-request default
      // client, closed with the response.
      const tools = await request2.listTools();
      expect(tools.map(tool => tool.name)).toContain('tool_default');
      request2.serverClosed?.();
      expect(alternates[0].closed).toBe(1);

      const request3 = await openRequest();
      expect((await request3.listTools()).map(tool => tool.name)).toContain('tool_default');
      // Per-request default clients again: request2's and request3's.
      expect(defaults.length).toBeGreaterThanOrEqual(2);
    });

    it('lets an in-flight call finish on the outgoing shared client, closing it exactly once after the drain', async () => {
      // slot.replace() used to close the previous client as soon as the swap
      // was published, failing a request that had adopted it and was still
      // inside a long callTool. The close is now deferred until every
      // adopter has released its lease.
      const { openRequest, connectAlternate } = makeSharedSetup();
      const alternateInner = makeInnerBackend('tool_alternate');
      const call = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      alternateInner.callTool = async () => {
        started.resolve();
        await call.promise;
        return { content: [{ type: 'text', text: 'late result' }] };
      };
      connectAlternate.mockImplementationOnce(() => wrapInProcess(alternateInner));

      const request1 = await openRequest();
      await request1.callTool('browser_connect', { name: 'alternate' });
      request1.serverClosed?.();

      // request2 adopts the shared client and starts a long tool call.
      const request2 = await openRequest();
      const inFlight = request2.callTool('tool_alternate', {});
      await started.promise;

      // request3 switches back to default while request2's call is still in
      // flight: the outgoing client must stay open for it.
      const request3 = await openRequest();
      const back = await request3.callTool('browser_connect', { name: 'default' });
      expect(back.isError).not.toBe(true);
      expect(alternateInner.closed).toBe(0);
      request3.serverClosed?.();

      call.resolve();
      const result = await inFlight;
      expect((result.content?.[0] as any).text).toBe('late result');

      // request2's response cleanup releases the last lease, which runs the
      // deferred close — exactly once; a straggling repeat is a no-op.
      request2.serverClosed?.();
      await vi.waitFor(() => expect(alternateInner.closed).toBe(1));
      request2.serverClosed?.();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(alternateInner.closed).toBe(1);
    });

    it('keeps an adopter arriving mid-switch on the live outgoing client, and later adopters on the new one', async () => {
      // The swap is atomic for adopters: a request initializing while the
      // replacement is still connecting adopts the outgoing client — which
      // must stay usable until that request releases it — and a request
      // arriving after the swap adopts the replacement.
      const { alternates, openRequest, holdAlternate, connectAlternate } = makeSharedSetup();

      const request1 = await openRequest();
      await request1.callTool('browser_connect', { name: 'alternate' });
      request1.serverClosed?.();

      // request2 re-switches to a fresh alternate connection; its connect
      // blocks on the gate.
      const releaseGate = holdAlternate();
      const request2 = await openRequest();
      const switching = request2.callTool('browser_connect', { name: 'alternate' });

      await vi.waitFor(() => expect(connectAlternate).toHaveBeenCalledTimes(2));
      // request3 arrives mid-switch and adopts the still-published old client.
      const request3 = await openRequest();

      releaseGate();
      const switched = await switching;
      expect(switched.isError).not.toBe(true);
      expect(alternates).toHaveLength(2);

      // The old client request3 adopted survived the swap and still serves it.
      const result = await request3.callTool('tool_alternate', {});
      expect((result.content?.[0] as any).text).toBe('tool_alternate');
      expect(alternates[0].calls).toContain('tool_alternate');
      expect(alternates[0].closed).toBe(0);

      // Its release drains the retired client; the replacement stays live for
      // the requests that come after the swap.
      request3.serverClosed?.();
      await vi.waitFor(() => expect(alternates[0].closed).toBe(1));
      request2.serverClosed?.();

      const request4 = await openRequest();
      const late = await request4.callTool('tool_alternate', {});
      expect((late.content?.[0] as any).text).toBe('tool_alternate');
      expect(alternates[1].calls).toContain('tool_alternate');
      expect(alternates[1].closed).toBe(0);
    });

    it('dispose closes the shared client even while adopters still hold leases', async () => {
      // Exit cleanup must not wait for a drain: a hung request would stall
      // process shutdown forever, and nothing outlives the process anyway.
      const { alternates, shared, openRequest } = makeSharedSetup();

      const request1 = await openRequest();
      await request1.callTool('browser_connect', { name: 'alternate' });
      request1.serverClosed?.();

      const request2 = await openRequest();

      await shared.slot.dispose();
      expect(alternates[0].closed).toBe(1);

      // request2's straggling release must not double-close.
      request2.serverClosed?.();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(alternates[0].closed).toBe(1);
    });

    it('applies an alternate switch that overlaps a still-connecting default switch without stranding a closed client', async () => {
      // The shared publication used to set the current client and then queue
      // the owned-slot clear behind the owned default replacement still
      // connecting; that replacement published itself, and the queued clear
      // then closed it, leaving the backend pointed at a closed client.
      const { shared, alternates, defaults, openRequest, holdDefaultStart } = makeSharedSetup();
      const backend = await openRequest();
      expect(defaults).toHaveLength(1);

      const releaseDefault = holdDefaultStart();
      const toDefault = backend.callTool('browser_connect', { name: 'default' });
      await vi.waitFor(() => expect(defaults).toHaveLength(2));
      const queued = vi.spyOn(backend as unknown as { _queueSharedSwitch: (apply: () => Promise<void>) => Promise<void> }, '_queueSharedSwitch');
      const toAlternate = backend.callTool('browser_connect', { name: 'alternate' });
      // Let the alternate switch get as far as it can before the default
      // handshake completes.
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(1));

      releaseDefault();
      expect((await toDefault).isError).not.toBe(true);
      expect((await toAlternate).isError).not.toBe(true);

      // The later switch wins, and the backend serves from a live client.
      const result = await backend.callTool('tool_alternate', {});
      expect(result.isError).not.toBe(true);
      expect((result.content?.[0] as any).text).toBe('tool_alternate');
      expect(alternates).toHaveLength(1);
      expect(alternates[0].closed).toBe(0);
      await vi.waitFor(() => expect(defaults.map(inner => inner.closed)).toEqual([1, 1]));
      backend.serverClosed?.();
      await shared.slot.dispose();
    });

    it('never lets a slow switch back to the default erase a later request\'s alternate selection', async () => {
      // The default used to be readied before the switch joined the
      // process-wide queue: while its handshake waited, another request
      // switched to the alternate and reported success, and the earlier
      // switch then cleared that newer selection. Switches now apply in the
      // order they enter the queue.
      const { shared, alternates, defaults, openRequest, holdDefaultStart } = makeSharedSetup();
      const request0 = await openRequest();
      expect((await request0.callTool('browser_connect', { name: 'alternate' })).isError).not.toBe(true);
      request0.serverClosed?.();

      const request1 = await openRequest();
      const request2 = await openRequest();
      const defaultsBefore = defaults.length;
      const releaseDefault = holdDefaultStart();
      const toDefault = request1.callTool('browser_connect', { name: 'default' });
      await vi.waitFor(() => expect(defaults).toHaveLength(defaultsBefore + 1));
      const queued = vi.spyOn(shared.slot, 'replace');
      const toAlternate = request2.callTool('browser_connect', { name: 'alternate' });
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(1));
      // The later switch waits its turn behind the default handshake.
      expect(alternates).toHaveLength(1);

      releaseDefault();
      expect((await toDefault).isError).not.toBe(true);
      expect((await toAlternate).isError).not.toBe(true);

      // The later selection stands for new requests.
      const request3 = await openRequest();
      expect((await request3.listTools()).map(tool => tool.name)).toContain('tool_alternate');
      expect(((await request3.callTool('tool_alternate', {})).content?.[0] as any).text).toBe('tool_alternate');
      expect(alternates).toHaveLength(2);
      expect(alternates[1].calls).toContain('tool_alternate');
      expect(alternates[1].closed).toBe(0);
      // request1 serves from the default it switched to.
      expect(((await request1.callTool('tool_default', {})).content?.[0] as any).text).toBe('tool_default');

      request1.serverClosed?.();
      request2.serverClosed?.();
      request3.serverClosed?.();
      await vi.waitFor(() => expect(alternates[0].closed).toBe(1));
      await shared.slot.dispose();
      expect(alternates.map(inner => inner.closed)).toEqual([1, 1]);
    });

    it('keeps the previous shared selection when connecting the new provider fails', async () => {
      const { alternates, backendContext, clientVersion, shared, openRequest } = makeSharedSetup();

      const request1 = await openRequest();
      await request1.callTool('browser_connect', { name: 'alternate' });
      request1.serverClosed?.();

      const failing = new ProxyBackend([
        { name: 'default', description: 'd', connect: vi.fn(async () => ({ id: 'default-transport' })) },
        { name: 'alternate', description: 'a', connect: vi.fn(async () => ({ id: 'alternate-transport' })) },
      ] as any, {
        slot: shared.slot,
        providers: [
          { name: 'default', description: 'd', connect: vi.fn() },
          { name: 'alternate', description: 'a', connect: vi.fn(async () => { throw new Error('connect exploded'); }) },
        ],
      });
      await failing.initialize(backendContext, clientVersion);
      const result = await failing.callTool('browser_connect', { name: 'alternate' });
      expect(result.isError).toBe(true);
      // The previously shared client was neither closed nor replaced.
      expect(alternates[0].closed).toBe(0);
      const request2 = await openRequest();
      expect((await request2.listTools()).map(tool => tool.name)).toContain('tool_alternate');
    });

    it.each([
      ['cannot create its transport', async () => { throw new Error('default provider failed'); }],
      ['fails its handshake', async () => refusingTransport('default provider failed')],
    ])('keeps the shared selection for new requests when switching back fails because the default %s', async (_label, failingDefault) => {
      // The shared selection used to be cleared before the default was
      // ready: the switch failed, yet the next request already started on
      // the default provider.
      const { shared, alternates, defaults, connectDefault, openRequest } = makeSharedSetup();
      const request0 = await openRequest();
      expect((await request0.callTool('browser_connect', { name: 'alternate' })).isError).not.toBe(true);
      request0.serverClosed?.();

      const request1 = await openRequest();
      const defaultsBefore = defaults.length;
      connectDefault.mockImplementationOnce(failingDefault);
      const failed = await request1.callTool('browser_connect', { name: 'default' });
      expect(failed.isError).toBe(true);
      expect((failed.content?.[0] as any).text).toContain('default provider failed');

      // The first request after the failure still starts on the shared
      // selection...
      const request2 = await openRequest();
      expect((await request2.listTools()).map(tool => tool.name)).toContain('tool_alternate');
      // ...and so does the request whose switch failed.
      expect(((await request1.callTool('tool_alternate', {})).content?.[0] as any).text).toBe('tool_alternate');
      expect(alternates).toHaveLength(1);
      expect(alternates[0].closed).toBe(0);
      expect(defaults).toHaveLength(defaultsBefore);

      request1.serverClosed?.();
      request2.serverClosed?.();
      await shared.slot.dispose();
      expect(alternates[0].closed).toBe(1);
    });

    // A request can close while its own browser_connect is still connecting
    // the replacement, or still queued behind another switch.
    describe('closing a request during its switch', () => {
      it('only runs queued switches whose requests survive and preserves the outgoing observer lease', async () => {
        await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), fc.boolean(), async (closed, closeConnecting) => {
          const { shared, alternates, connectAlternate, holdAlternate, openRequest } = makeSharedSetup();
          const observer = await openRequest();
          await observer.callTool('browser_connect', { name: 'alternate' });
          const first = await openRequest();
          const waiting = await Promise.all(closed.map(() => openRequest()));

          const resume = holdAlternate();
          const connecting = first.callTool('browser_connect', { name: 'alternate' });
          await vi.waitFor(() => expect(connectAlternate).toHaveBeenCalledTimes(2), { interval: 1 });
          const queued = waiting.map(request => request.callTool('browser_connect', { name: 'alternate' }));
          await new Promise<void>(resolve => setImmediate(resolve));
          waiting.forEach((request, index) => {
            if (closed[index])
              request.serverClosed?.();
          });
          if (closeConnecting)
            first.serverClosed?.();
          resume();
          expect((await connecting).isError).not.toBe(true);
          const actual = await Promise.all(queued);
          actual.forEach((result, index) => {
            if (closed[index]) {
              expect(result.isError).toBe(true);
              expect(result.content?.[0]).toMatchObject({ text: expect.stringContaining('closed before the switch could run') });
            } else {
              expect(result.isError).not.toBe(true);
            }
          });
          expect(alternates).toHaveLength(2 + closed.filter(isClosed => !isClosed).length);

          // No other request's close can release the observer's outgoing client.
          expect((await observer.callTool('tool_alternate', {})).isError).not.toBe(true);
          expect(alternates[0].calls).toEqual(['tool_alternate']);
          expect(alternates[0].closed).toBe(0);
          observer.serverClosed?.();
          first.serverClosed?.();
          waiting.forEach(request => request.serverClosed?.());
          await vi.waitFor(() => expect(alternates[0].closed).toBe(1), { interval: 1 });
          expect(alternates.at(-1)!.closed).toBe(0);

          // Retire the final selection *before disposal* to detect orphaned leases.
          const reset = await openRequest();
          expect((await reset.callTool('tool_alternate', {})).isError).not.toBe(true);
          expect(alternates.at(-1)!.calls).toContain('tool_alternate');
          expect((await reset.callTool('browser_connect', { name: 'default' })).isError).not.toBe(true);
          await vi.waitFor(() => expect(alternates.map(inner => inner.closed)).toEqual(alternates.map(() => 1)), { interval: 1 });
          reset.serverClosed?.();
          await shared.slot.dispose();
        }), { numRuns: 10, examples: [[[true], false], [[true], true], [[true, false, true], true], [[false, false], false]] });
      });

      it('keeps the shared selection when a queued switch back to the default belongs to a closed request', async () => {
        const { alternates, connectAlternate, holdAlternate, defaults, openRequest, shared } = makeSharedSetup();

        const request0 = await openRequest();
        const request1 = await openRequest();
        const defaultsBefore = defaults.length;
        const releaseHandshake = holdAlternate();
        const first = request0.callTool('browser_connect', { name: 'alternate' });
        await vi.waitFor(() => expect(connectAlternate).toHaveBeenCalledTimes(1));
        const queued = request1.callTool('browser_connect', { name: 'default' });
        await new Promise(resolve => setTimeout(resolve, 0));
        request1.serverClosed?.();
        releaseHandshake();

        expect((await first).isError).not.toBe(true);
        expect((await queued).isError).toBe(true);
        expect(defaults.length).toBe(defaultsBefore);

        // request0's alternate selection is still in force for new requests.
        const request2 = await openRequest();
        expect((await request2.listTools()).map(tool => tool.name)).toContain('tool_alternate');
        expect(alternates[0].closed).toBe(0);
        request0.serverClosed?.();
        request2.serverClosed?.();
        await shared.slot.dispose();
        expect(alternates.map(inner => inner.closed)).toEqual([1]);
      });

    });
  });
});
