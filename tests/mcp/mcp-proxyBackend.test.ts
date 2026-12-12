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
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { ProxyBackend, type SharedProxySelection } from '../../src/mcp/proxyBackend.js';
import { SharedClientSlot } from '../../src/mcp/sharedClientSlot.js';
import { wrapInProcess } from '../../src/mcp/server.js';
import { textOf } from '../helpers/fixtures.js';
import { makeInnerBackend, mockProvider, refusingTransport } from '../helpers/proxy.js';

const toolNames = async (backend: ProxyBackend) => (await backend.listTools()).map(tool => tool.name);

describe('ProxyBackend', () => {
  afterEach(() => vi.restoreAllMocks());

  it('forwards progress metadata and relays downstream progress notifications', async () => {
    const backend = new ProxyBackend([{ name: 'default', description: 'Default provider', connect: vi.fn() }]);
    const sendNotification = vi.fn(async () => undefined);
    const callTool = vi.fn(async (_params: any, options?: { onprogress?: (params: { progress: number; total?: number; message?: string }) => void }) => {
      options?.onprogress?.({ progress: 1, total: 2, message: 'Scanning' });
      return { content: [{ type: 'text', text: '### Result\nok' }] };
    });
    (backend as any)._currentClient = { callTool };

    await backend.callTool('audit_site', { startUrl: 'https://example.com' }, { _meta: { progressToken: 'progress-123' }, sendNotification } as any);

    expect(callTool).toHaveBeenCalledWith(
        { name: 'audit_site', arguments: { startUrl: 'https://example.com' }, _meta: { progressToken: 'progress-123' } },
        expect.objectContaining({ onprogress: expect.any(Function) }),
    );
    expect(sendNotification).toHaveBeenCalledWith({
      method: 'notifications/progress',
      params: { progressToken: 'progress-123', progress: 1, total: 2, message: 'Scanning' },
    });
  });

  it('neither lists tools nor notifies on initial connect, and notifies without listing on switch', async () => {
    const defaultInner = makeInnerBackend('scan_page');
    const alternateInner = makeInnerBackend('scan_page');
    const defaultList = vi.spyOn(defaultInner, 'listTools');
    const alternateList = vi.spyOn(alternateInner, 'listTools');
    const backend = new ProxyBackend([
      { name: 'default', description: 'Default provider', connect: async () => wrapInProcess(defaultInner) },
      { name: 'alternate', description: 'Alternate provider', connect: async () => wrapInProcess(alternateInner) },
    ]);
    onTestFinished(() => backend.serverClosed?.());
    const context = { notifyToolListChanged: vi.fn(async () => undefined) };
    await backend.initialize(context, { name: 'vitest', version: '1' });
    expect(defaultList).not.toHaveBeenCalled();
    expect(context.notifyToolListChanged).not.toHaveBeenCalled();

    const switched = await backend.callTool('browser_connect', { name: 'alternate' });
    expect(switched.isError).not.toBe(true);
    expect(defaultInner.closed).toBe(1);
    expect(context.notifyToolListChanged).toHaveBeenCalledTimes(1);
    expect(defaultList).not.toHaveBeenCalled();
    expect(alternateList).not.toHaveBeenCalled();
  });

  it('keeps the current provider connected when a switch fails validation', async () => {
    const extensionConnect = vi.fn(async () => ({ id: 'extension-transport' }));
    const backend = new ProxyBackend([
      { name: 'default', description: 'Default provider', connect: vi.fn(async () => ({ id: 'default-transport' })) },
      {
        name: 'extension', description: 'Extension provider', connect: extensionConnect,
        validate: () => { throw new Error('Storage state cannot be applied in this mode. Stay on the "default" method.'); },
      },
    ] as any);
    const currentClient = { callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })), close: vi.fn(async () => undefined) };
    (backend as any)._currentClient = currentClient;

    const result = await backend.callTool('browser_connect', { name: 'extension' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Storage state cannot be applied');
    expect(currentClient.close).not.toHaveBeenCalled();
    expect(extensionConnect).not.toHaveBeenCalled();
    await backend.callTool('scan_page', {});
    expect(currentClient.callTool).toHaveBeenCalled();
  });

  describe('switching the per-connection provider', () => {
    async function makeBackend(alternates: Record<string, () => Promise<any>>, autoClose = true) {
      const defaultInner = makeInnerBackend('tool_default');
      const backend = new ProxyBackend([
        { name: 'default', description: 'Default provider', connect: async () => wrapInProcess(defaultInner) },
        ...Object.entries(alternates).map(([name, connect]) => ({ name, description: name, connect })),
      ]);
      if (autoClose)
        onTestFinished(() => backend.serverClosed?.());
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
        const { backend, defaultInner } = await makeBackend(alternates, false);
        try {
          const results = await Promise.all(succeeds.map((_, i) => backend.callTool('browser_connect', { name: `provider_${i}` })));
          expect(results.map(result => !result.isError)).toEqual(succeeds);
          for (const list of lists)
            expect(list).not.toHaveBeenCalled();
          const last = succeeds.lastIndexOf(true);
          const working = candidates[last] ?? defaultInner;
          expect(textOf(await backend.callTool(working.toolName, {}))).toBe(working.toolName);
          expect(defaultInner.closed).toBe(last === -1 ? 0 : 1);
          for (const [i, provider] of candidates.entries())
            expect(provider.closed).toBe(succeeds[i] && i !== last ? 1 : 0);
        } finally {
          backend.serverClosed?.();
        }
      }), { numRuns: 20, examples: [[[true, false, true]], [[false, false]], [[false, true]]] });
    });

    it('keeps the working client on failed handshake and avoids connecting after close', async () => {
      const { backend, defaultInner, context } = await makeBackend({ alternate: async () => refusingTransport() }, false);
      const failed = await backend.callTool('browser_connect', { name: 'alternate' });
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toContain('handshake refused');
      expect(defaultInner.closed).toBe(0);
      expect(context.notifyToolListChanged).not.toHaveBeenCalled();
      expect(textOf(await backend.callTool('tool_default', {}))).toBe('tool_default');
      expect(defaultInner.calls).toEqual(['tool_default']);
      backend.serverClosed?.();
      await vi.waitFor(() => expect(defaultInner.closed).toBe(1));

      const alternates: ReturnType<typeof makeInnerBackend>[] = [];
      const closing = await makeBackend({
        alternate: async () => {
          const inner = makeInnerBackend('tool_alternate');
          alternates.push(inner);
          return wrapInProcess(inner);
        },
      }, false);
      const pending = closing.backend.callTool('browser_connect', { name: 'alternate' });
      closing.backend.serverClosed?.();
      const disposed = await pending;
      expect(disposed.isError).toBe(true);
      expect(textOf(disposed)).toContain('disposed before the replacement could be published');
      expect(alternates).toHaveLength(0);
      await vi.waitFor(() => expect(closing.defaultInner.closed).toBe(1));
    });

    it('serves from the working client while replacements connect and drains in-flight calls before closing it', async () => {
      const first = makeInnerBackend('tool_first');
      const second = makeInnerBackend('tool_second');
      const firstGate = Promise.withResolvers<void>();
      const overlap = await makeBackend({
        first: async () => { await firstGate.promise; return wrapInProcess(first); },
        second: async () => wrapInProcess(second),
      }, false);
      const switchingFirst = overlap.backend.callTool('browser_connect', { name: 'first' });
      const switchingSecond = overlap.backend.callTool('browser_connect', { name: 'second' });
      expect(textOf(await overlap.backend.callTool('tool_default', {}))).toBe('tool_default');
      expect(overlap.defaultInner.closed).toBe(0);
      firstGate.resolve();
      expect((await switchingFirst).isError).not.toBe(true);
      expect((await switchingSecond).isError).not.toBe(true);
      expect(textOf(await overlap.backend.callTool('tool_second', {}))).toBe('tool_second');
      expect(overlap.defaultInner.closed).toBe(1);
      expect(first.closed).toBe(1);
      expect(second.closed).toBe(0);
      overlap.backend.serverClosed?.();
      await vi.waitFor(() => expect(second.closed).toBe(1));

      // An in-flight call routed to the outgoing client drains before close.
      const callGate = Promise.withResolvers<void>();
      let callStarted = false;
      const draining = makeInnerBackend('tool_default');
      draining.callTool = async () => { callStarted = true; await callGate.promise; return { content: [{ type: 'text' as const, text: 'late result' }] }; };
      const alternate = makeInnerBackend('tool_alternate');
      const handshakeGate = Promise.withResolvers<void>();
      const backend = new ProxyBackend([
        { name: 'default', description: 'd', connect: async () => wrapInProcess(draining) },
        { name: 'alternate', description: 'a', connect: async () => { await handshakeGate.promise; return wrapInProcess(alternate); } },
      ]);
      await backend.initialize({ notifyToolListChanged: vi.fn(async () => undefined) }, { name: 'vitest', version: '1' });
      const switching = backend.callTool('browser_connect', { name: 'alternate' });
      const inFlight = backend.callTool('tool_default', {});
      await vi.waitFor(() => expect(callStarted).toBe(true));
      handshakeGate.resolve();
      expect((await switching).isError).not.toBe(true);
      expect(textOf(await backend.callTool('tool_alternate', {}))).toBe('tool_alternate');
      expect(draining.closed).toBe(0);
      callGate.resolve();
      const result = await inFlight;
      expect(result.isError).not.toBe(true);
      expect(textOf(result)).toBe('late result');
      await vi.waitFor(() => expect(draining.closed).toBe(1));
      backend.serverClosed?.();
      await vi.waitFor(() => expect(alternate.closed).toBe(1));
    });
  });

  it('does not call Client.prototype.listTools on initial connect', async () => {
    const backend = new ProxyBackend([{ name: 'default', description: 'Default', connect: vi.fn(async () => ({ id: 'default-transport' })) }] as any);
    const context = { notifyToolListChanged: vi.fn(async () => undefined) };
    vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    const listTools = vi.spyOn(Client.prototype, 'listTools');
    await backend.initialize(context, { name: 'vitest', version: '1' });
    expect(listTools).not.toHaveBeenCalled();
    expect(context.notifyToolListChanged).not.toHaveBeenCalled();
  });

  describe('process-scoped provider selection for stateless serving', () => {
    function makeSharedSetup(autoDispose = true) {
      const { instances: defaults, connect: connectDefault } = mockProvider('tool_default');
      const { instances: alternates, connect: connectAlternate, holdNext: holdAlternate } = mockProvider('tool_alternate');
      const makeProviders = () => [
        { name: 'default', description: 'Default provider', connect: connectDefault },
        { name: 'alternate', description: 'Alternate provider', connect: connectAlternate },
      ];
      const shared: SharedProxySelection = { slot: new SharedClientSlot(), providers: makeProviders() };
      if (autoDispose)
        onTestFinished(() => shared.slot.dispose());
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
          transport.start = async () => { await promise; await start(); };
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
              expect(textOf(await backend.callTool('probe', {}))).toBe(name);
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

    it('shares alternate selection across requests and closes it once on switch back to default', async () => {
      const { defaults, alternates, openRequest } = makeSharedSetup();
      const request1 = await openRequest();
      expect((await request1.callTool('browser_connect', { name: 'alternate' })).isError).not.toBe(true);
      request1.serverClosed?.();
      expect(alternates).toHaveLength(1);
      expect(alternates[0].closed).toBe(0);

      const request2 = await openRequest();
      expect(await toolNames(request2)).toContain('tool_alternate');
      expect(textOf(await request2.callTool('tool_alternate', {}))).toBe('tool_alternate');
      expect(alternates[0].calls).toContain('tool_alternate');
      expect(alternates).toHaveLength(1);
      request2.serverClosed?.();
      expect(alternates[0].closed).toBe(0);

      const request3 = await openRequest();
      expect((await request3.callTool('browser_connect', { name: 'default' })).isError).not.toBe(true);
      expect(alternates[0].closed).toBe(1);
      expect(await toolNames(request3)).toContain('tool_default');
      request3.serverClosed?.();
      expect(alternates[0].closed).toBe(1);

      const request4 = await openRequest();
      expect(await toolNames(request4)).toContain('tool_default');
      expect(defaults.length).toBeGreaterThanOrEqual(2);
      request4.serverClosed?.();
    });

    it('drains in-flight calls on outgoing shared client and disposes immediately on shutdown', async () => {
      const { openRequest, connectAlternate, shared, alternates } = makeSharedSetup();
      const alternateInner = makeInnerBackend('tool_alternate');
      const call = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      alternateInner.callTool = async () => {
        started.resolve();
        await call.promise;
        return { content: [{ type: 'text', text: 'late result' }] };
      };
      connectAlternate.mockImplementationOnce(() => wrapInProcess(alternateInner));

      const r1 = await openRequest();
      await r1.callTool('browser_connect', { name: 'alternate' });
      r1.serverClosed?.();

      const r2 = await openRequest();
      const inFlight = r2.callTool('tool_alternate', {});
      await started.promise;

      const r3 = await openRequest();
      expect((await r3.callTool('browser_connect', { name: 'default' })).isError).not.toBe(true);
      expect(alternateInner.closed).toBe(0);
      r3.serverClosed?.();

      call.resolve();
      expect(textOf(await inFlight)).toBe('late result');
      r2.serverClosed?.();
      await vi.waitFor(() => expect(alternateInner.closed).toBe(1));
      r2.serverClosed?.();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(alternateInner.closed).toBe(1);

      // dispose() closes the shared client even while an adopter holds a lease, without double-close on straggling release.
      const r4 = await openRequest();
      await r4.callTool('browser_connect', { name: 'alternate' });
      r4.serverClosed?.();
      const adopter = await openRequest();
      await shared.slot.dispose();
      expect(alternates[0].closed).toBe(1);
      adopter.serverClosed?.();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(alternates[0].closed).toBe(1);
    });

    it('keeps a mid-switch adopter on the outgoing client and later adopters on the replacement', async () => {
      const { alternates, openRequest, holdAlternate, connectAlternate } = makeSharedSetup();
      const r1 = await openRequest();
      await r1.callTool('browser_connect', { name: 'alternate' });
      r1.serverClosed?.();

      const releaseGate = holdAlternate();
      const r2 = await openRequest();
      const switching = r2.callTool('browser_connect', { name: 'alternate' });
      await vi.waitFor(() => expect(connectAlternate).toHaveBeenCalledTimes(2));
      const r3 = await openRequest();

      releaseGate();
      expect((await switching).isError).not.toBe(true);
      expect(alternates).toHaveLength(2);
      expect(textOf(await r3.callTool('tool_alternate', {}))).toBe('tool_alternate');
      expect(alternates[0].calls).toContain('tool_alternate');
      expect(alternates[0].closed).toBe(0);

      r3.serverClosed?.();
      await vi.waitFor(() => expect(alternates[0].closed).toBe(1));
      r2.serverClosed?.();

      const r4 = await openRequest();
      expect(textOf(await r4.callTool('tool_alternate', {}))).toBe('tool_alternate');
      expect(alternates[1].calls).toContain('tool_alternate');
      expect(alternates[1].closed).toBe(0);
      r4.serverClosed?.();
    });

    it('applies overlapping default/alternate switches in queue order without stranding closed clients', async () => {
      // Same backend: alternate overlapping still-connecting default wins.
      const single = makeSharedSetup();
      const backend = await single.openRequest();
      expect(single.defaults).toHaveLength(1);
      const releaseSingle = single.holdDefaultStart();
      const toDefault = backend.callTool('browser_connect', { name: 'default' });
      await vi.waitFor(() => expect(single.defaults).toHaveLength(2));
      const queuedSwitch = vi.spyOn(backend as unknown as { _queueSharedSwitch: (apply: () => Promise<void>) => Promise<void> }, '_queueSharedSwitch');
      const toAlternate = backend.callTool('browser_connect', { name: 'alternate' });
      await vi.waitFor(() => expect(queuedSwitch).toHaveBeenCalledTimes(1));
      releaseSingle();
      expect((await toDefault).isError).not.toBe(true);
      expect((await toAlternate).isError).not.toBe(true);
      expect(textOf(await backend.callTool('tool_alternate', {}))).toBe('tool_alternate');
      expect(single.alternates).toHaveLength(1);
      expect(single.alternates[0].closed).toBe(0);
      await vi.waitFor(() => expect(single.defaults.map(inner => inner.closed)).toEqual([1, 1]));
      backend.serverClosed?.();

      // Cross-request: slow default switch cannot erase a later request's alternate selection.
      const cross = makeSharedSetup();
      const r0 = await cross.openRequest();
      expect((await r0.callTool('browser_connect', { name: 'alternate' })).isError).not.toBe(true);
      r0.serverClosed?.();
      const r1 = await cross.openRequest();
      const r2 = await cross.openRequest();
      const defaultsBefore = cross.defaults.length;
      const releaseCross = cross.holdDefaultStart();
      const r1Default = r1.callTool('browser_connect', { name: 'default' });
      await vi.waitFor(() => expect(cross.defaults).toHaveLength(defaultsBefore + 1));
      const queuedReplace = vi.spyOn(cross.shared.slot, 'replace');
      const r2Alt = r2.callTool('browser_connect', { name: 'alternate' });
      await vi.waitFor(() => expect(queuedReplace).toHaveBeenCalledTimes(1));
      expect(cross.alternates).toHaveLength(1);
      releaseCross();
      expect((await r1Default).isError).not.toBe(true);
      expect((await r2Alt).isError).not.toBe(true);

      const r3 = await cross.openRequest();
      expect(await toolNames(r3)).toContain('tool_alternate');
      expect(textOf(await r3.callTool('tool_alternate', {}))).toBe('tool_alternate');
      expect(cross.alternates).toHaveLength(2);
      expect(cross.alternates[1].calls).toContain('tool_alternate');
      expect(cross.alternates[1].closed).toBe(0);
      expect(textOf(await r1.callTool('tool_default', {}))).toBe('tool_default');
      r1.serverClosed?.(); r2.serverClosed?.(); r3.serverClosed?.();
      await vi.waitFor(() => expect(cross.alternates[0].closed).toBe(1));
      await cross.shared.slot.dispose();
      expect(cross.alternates.map(inner => inner.closed)).toEqual([1, 1]);
    });

    it('keeps the previous shared selection when connecting a new alternate fails', async () => {
      const { alternates, backendContext, clientVersion, shared, openRequest } = makeSharedSetup();
      const r1 = await openRequest();
      await r1.callTool('browser_connect', { name: 'alternate' });
      r1.serverClosed?.();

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
      expect((await failing.callTool('browser_connect', { name: 'alternate' })).isError).toBe(true);
      expect(alternates[0].closed).toBe(0);
      const r2 = await openRequest();
      expect(await toolNames(r2)).toContain('tool_alternate');
      r2.serverClosed?.();
    });

    it.each([
      ['cannot create its transport', async () => { throw new Error('default provider failed'); }],
      ['fails its handshake', async () => refusingTransport('default provider failed')],
    ])('keeps the shared selection when switching back fails because the default %s', async (_label, failingDefault) => {
      const { shared, alternates, defaults, connectDefault, openRequest } = makeSharedSetup();
      const r0 = await openRequest();
      expect((await r0.callTool('browser_connect', { name: 'alternate' })).isError).not.toBe(true);
      r0.serverClosed?.();

      const r1 = await openRequest();
      const defaultsBefore = defaults.length;
      connectDefault.mockImplementationOnce(failingDefault);
      const failed = await r1.callTool('browser_connect', { name: 'default' });
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toContain('default provider failed');

      const r2 = await openRequest();
      expect(await toolNames(r2)).toContain('tool_alternate');
      expect(textOf(await r1.callTool('tool_alternate', {}))).toBe('tool_alternate');
      expect(alternates).toHaveLength(1);
      expect(alternates[0].closed).toBe(0);
      expect(defaults).toHaveLength(defaultsBefore);
      r1.serverClosed?.(); r2.serverClosed?.();
      await shared.slot.dispose();
      expect(alternates[0].closed).toBe(1);
    });

    describe('closing a request during its switch', () => {
      it('only runs queued switches whose requests survive and preserves the outgoing observer lease', async () => {
        await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), fc.boolean(), async (closed, closeConnecting) => {
          const { shared, alternates, connectAlternate, holdAlternate, openRequest } = makeSharedSetup(false);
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
              expect(textOf(result)).toContain('closed before the switch could run');
            } else {
              expect(result.isError).not.toBe(true);
            }
          });
          expect(alternates).toHaveLength(2 + closed.filter(isClosed => !isClosed).length);

          expect((await observer.callTool('tool_alternate', {})).isError).not.toBe(true);
          expect(alternates[0].calls).toEqual(['tool_alternate']);
          expect(alternates[0].closed).toBe(0);
          observer.serverClosed?.();
          first.serverClosed?.();
          waiting.forEach(request => request.serverClosed?.());
          await vi.waitFor(() => expect(alternates[0].closed).toBe(1), { interval: 1 });
          expect(alternates.at(-1)!.closed).toBe(0);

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
        const r0 = await openRequest();
        const r1 = await openRequest();
        const defaultsBefore = defaults.length;
        const releaseHandshake = holdAlternate();
        const first = r0.callTool('browser_connect', { name: 'alternate' });
        await vi.waitFor(() => expect(connectAlternate).toHaveBeenCalledTimes(1));
        const queued = r1.callTool('browser_connect', { name: 'default' });
        await new Promise(resolve => setTimeout(resolve, 0));
        r1.serverClosed?.();
        releaseHandshake();

        expect((await first).isError).not.toBe(true);
        expect((await queued).isError).toBe(true);
        expect(defaults.length).toBe(defaultsBefore);

        const r2 = await openRequest();
        expect(await toolNames(r2)).toContain('tool_alternate');
        expect(alternates[0].closed).toBe(0);
        r0.serverClosed?.(); r2.serverClosed?.();
        await shared.slot.dispose();
        expect(alternates.map(inner => inner.closed)).toEqual([1]);
      });
    });
  });
});
