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
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { chromium, type Browser, type BrowserContext, type ConnectOverCDPOptions } from 'playwright-core';
import coreBundle from 'playwright-core/lib/coreBundle';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { connectOverCDP, filterAutoAttach } from '../../src/utils/cdpConnection.js';

const cleanup: Array<() => Promise<unknown>> = [];
const browsers: Browser[] = [];
const commandSchema = z.object({ id: z.number(), method: z.string(), sessionId: z.string().optional(), params: z.record(z.string(), z.unknown()).optional() });
const version = { product: 'HeadlessChrome/158.0.8127.18', userAgent: 'HeadlessChrome', revision: 'fixture', jsVersion: 'fixture', protocolVersion: '1.3' };

afterEach(async () => {
  vi.useRealTimers();
  for (const browser of browsers.splice(0))
    await browser.close();
  for (const close of cleanup.splice(0).reverse())
    await close();
  vi.restoreAllMocks();
});

async function listenTracked(server: http.Server | net.Server, sockets?: WebSocketServer, rawSockets?: Set<net.Socket>) {
  cleanup.push(async () => {
    if (sockets) {
      for (const socket of sockets.clients)
        socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
    }
    if (rawSockets) {
      for (const socket of rawSockets)
        socket.destroy();
    }
    if ('closeAllConnections' in server)
      server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected TCP fixture');
  return address.port;
}

async function connectTracked(endpoint: string, options?: Parameters<typeof connectOverCDP>[1]) {
  const browser = await connectOverCDP(endpoint, options);
  browsers.push(browser);
  return browser;
}

const pageUrls = (context: BrowserContext) => context.pages().map(p => p.url());

function relayEndpoint(calls: ReadonlyArray<ReadonlyArray<unknown>>) {
  const endpoint = calls[0]?.[0];
  if (typeof endpoint !== 'string')
    throw new Error('Expected a standard CDP URL');
  return endpoint;
}

async function expectRelayClosed(endpoint: string) {
  const url = new URL(endpoint);
  await expect.poll(() => new Promise<boolean>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', error => {
      socket.destroy();
      if ('code' in error && error.code === 'ECONNREFUSED')
        resolve(true);
      else
        reject(error);
    });
  })).toBe(true);
}

async function rejectedHandshake(endpoint: string, headers?: Record<string, string>) {
  return new Promise<number | undefined>((resolve, reject) => {
    const socket = new WebSocket(endpoint, { headers });
    let rejected = false;
    socket.on('unexpected-response', (_request, response) => {
      rejected = true;
      response.resume();
      socket.terminate();
      resolve(response.statusCode);
    });
    socket.on('error', error => {
      if (!rejected)
        reject(error);
    });
  });
}

async function cdpFixture(respond = true) {
  const requests: Array<{ url: string | undefined; headers: http.IncomingHttpHeaders }> = [];
  const upgrades: http.IncomingHttpHeaders[] = [];
  const commands: z.infer<typeof commandSchema>[] = [];
  let port = 0;
  const server = http.createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/browser` }));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, request) => {
    upgrades.push(request.headers);
    socket.on('message', data => {
      const command = commandSchema.parse(JSON.parse(data.toString()));
      commands.push(command);
      if (!respond)
        return;
      const result = command.method === 'Browser.getVersion' ? version
        : command.method === 'Target.getTargetInfo' ? { targetInfo: { type: 'browser' } }
        : command.method === 'Target.attachToBrowserTarget' ? { sessionId: `session-${command.id}` } : {};
      socket.send(JSON.stringify({ id: command.id, sessionId: command.sessionId, result }));
    });
  });
  port = await listenTracked(server, sockets);
  return { server, sockets, requests, upgrades, commands, url: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/browser` };
}

describe('CDP root target filtering', () => {
  it('excludes only unsupported shared workers while preserving defaults, explicit filters, and non-root/disabled/unrelated commands', () => {
    const defaultInput = { id: 2, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: false } };
    expect(filterAutoAttach(defaultInput)).toEqual({
      ...defaultInput,
      params: { ...defaultInput.params, filter: [{ type: 'shared_worker', exclude: true }, { type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}] },
    });
    expect(defaultInput.params).not.toHaveProperty('filter');

    const explicit = { method: 'Target.setAutoAttach', params: { autoAttach: true, filter: [{ type: 'page' }, { exclude: true }] } };
    expect(filterAutoAttach(explicit)).toEqual({
      ...explicit,
      params: { ...explicit.params, filter: [{ type: 'shared_worker', exclude: true }, { type: 'page' }, { exclude: true }] },
    });

    for (const unchanged of [
      { ...explicit, sessionId: 'child' },
      { method: 'Target.setAutoAttach', params: { autoAttach: false } },
      { method: 'Fetch.enable', params: { patterns: [{ urlPattern: '*' }] } },
    ])
      expect(filterAutoAttach(unchanged)).toBe(unchanged);
  });

  it('preserves target selection for all but shared workers on root auto-attach', () => {
    const targetType = fc.constantFrom('browser', 'tab', 'page', 'iframe', 'worker', 'shared_worker', 'service_worker');
    const filters = fc.option(fc.array(fc.record({ type: targetType, exclude: fc.boolean() }), { maxLength: 8 }), { nil: undefined });
    fc.assert(fc.property(filters, fc.boolean(), fc.boolean(), fc.boolean(), (filter, child, enabled, flatten) => {
      const params = { autoAttach: enabled, flatten, filter };
      const command = { method: 'Target.setAutoAttach', sessionId: child ? 'cdp-child' : undefined, params };
      const rewritten = filterAutoAttach(command);
      if (child || !enabled) {
        expect(rewritten).toEqual(command);
        return;
      }
      const actual = (rewritten.params as { filter: { type?: string; exclude?: boolean }[] }).filter;
      for (const type of ['browser', 'tab', 'page', 'iframe', 'worker', 'shared_worker', 'service_worker']) {
        const match = actual.find(entry => entry.type === undefined || entry.type === type);
        const previouslyIncluded = filter ? filter.find(entry => entry.type === type)?.exclude === false : !['browser', 'tab'].includes(type);
        expect(match !== undefined && !match.exclude).toBe(type !== 'shared_worker' && previouslyIncluded);
      }
      expect(rewritten.params).toMatchObject({ autoAttach: true, flatten });
    }), { examples: [[undefined, false, true, true], [[], false, true, false]] });
  });
});

it.each(['http', 'ws'])('preserves %s upstream credentials and remote options without forwarding credentials to the loopback relay', async mode => {
  const fixture = await cdpFixture();
  const connect = vi.spyOn(chromium, 'connectOverCDP');
  const browser = await connectTracked(mode === 'http' ? `${fixture.url}/gateway?key=fixture` : fixture.ws, {
    headers: { 'Authorization': 'Bearer fixture-token', 'User-Agent': 'fixture-client', 'Origin': 'https://gateway.example', 'Host': 'gateway.example' },
    timeout: 2000, noDefaults: true, isLocal: false,
  });
  expect(connect).toHaveBeenCalledWith(expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9-]+$/), expect.objectContaining({ headers: undefined, isLocal: false, noDefaults: true, timeout: expect.any(Number) }));
  expect(fixture.upgrades[0]).toMatchObject({ 'authorization': 'Bearer fixture-token', 'user-agent': 'fixture-client', 'origin': 'https://gateway.example', 'host': 'gateway.example' });
  if (mode === 'http')
    expect(fixture.requests[0]).toMatchObject({ url: '/gateway/json/version/?key=fixture', headers: { authorization: 'Bearer fixture-token' } });
  const root = fixture.commands.find(c => c.method === 'Target.setAutoAttach' && !c.sessionId);
  expect(root?.params).toMatchObject({ filter: [{ type: 'shared_worker', exclude: true }, { type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}] });
  const session = await browser.newBrowserCDPSession();
  await session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'service_worker' }] });
  expect(fixture.commands.at(-1)?.params).toMatchObject({ filter: [{ type: 'service_worker' }] });
  await browser.close();
  await expect.poll(() => fixture.sockets.clients.size).toBe(0);
  await expectRelayClosed(relayEndpoint(connect.mock.calls));
});

it('retains the pinned provider credential-stripping policy for WebSocket redirects', async () => {
  const fixture = await cdpFixture();
  const redirect = http.createServer();
  redirect.on('upgrade', (_req, socket) => socket.end(`HTTP/1.1 302 Found\r\nLocation: ${fixture.ws}\r\nConnection: close\r\n\r\n`));
  const port = await listenTracked(redirect);
  await connectTracked(`ws://127.0.0.1:${port}/redirect`, {
    headers: { 'Authorization': 'Bearer fixture-token', 'x-access-key': 'fixture-secret', 'User-Agent': 'fixture-client' }, timeout: 2000,
  });
  expect(fixture.upgrades[0]).not.toHaveProperty('authorization');
  expect(fixture.upgrades[0]).not.toHaveProperty('x-access-key');
  expect(fixture.upgrades[0]['user-agent']).toBe('fixture-client');
});

it.each(['http', 'ws'] as const)('cancels a stalled %s handshake/discovery at the whole connection deadline', async mode => {
  const sockets = new Set<net.Socket>();
  let requests = 0;
  const server = mode === 'http'
    ? http.createServer(() => requests++)
    : net.createServer(socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.resume(); });
  if (mode === 'http')
    server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  const port = await listenTracked(server, undefined, sockets);
  await expect(connectOverCDP(`${mode}://127.0.0.1:${port}`, { timeout: 150 })).rejects.toMatchObject({ name: 'TimeoutError' });
  if (mode === 'http')
    expect(requests).toBe(1);
  await expect.poll(() => sockets.size).toBe(0);
});

it('cleans the relay and upstream when browser initialization exceeds the remaining budget', async () => {
  const connect = vi.spyOn(chromium, 'connectOverCDP');
  const fixture = await cdpFixture(false);
  await expect(connectOverCDP(fixture.ws, { timeout: 150 })).rejects.toMatchObject({ name: 'TimeoutError', message: expect.stringContaining('<ws connected>') });
  expect(fixture.commands.some(c => c.method === 'Browser.getVersion')).toBe(true);
  await expect.poll(() => fixture.sockets.clients.size).toBe(0);
  await expectRelayClosed(relayEndpoint(connect.mock.calls));
});

it('preserves explicit timeout zero, default user agent, and rejects bad nonces/Origins', async () => {
  const fixture = await cdpFixture();
  const original = chromium.connectOverCDP.bind(chromium);
  const connect = vi.spyOn(chromium, 'connectOverCDP').mockImplementation(async (endpoint: unknown, options?: ConnectOverCDPOptions) => {
    if (typeof endpoint !== 'string')
      throw new Error('Expected standard URL transport');
    expect(await rejectedHandshake(`${endpoint}-invalid`)).toBe(401);
    expect(await rejectedHandshake(endpoint, { Origin: 'https://untrusted.example' })).toBe(401);
    return original(endpoint, options);
  });
  const browser = await connectTracked(fixture.ws, { timeout: 0 });
  expect(connect).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ timeout: 0 }));
  expect(fixture.upgrades[0]['user-agent']).toMatch(/^Playwright\//);
  expect(browser.isConnected()).toBe(true);
});

it('clears a finite startup deadline after a successful connection', async () => {
  const fixture = await cdpFixture();
  const connect = vi.spyOn(chromium, 'connectOverCDP');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const browser = await connectTracked(fixture.ws, { timeout: 1000 });
  await vi.advanceTimersByTimeAsync(1500);
  const session = await browser.newBrowserCDPSession();
  expect((await session.send('Browser.getVersion')).product).toBe(version.product);
  expect(await rejectedHandshake(relayEndpoint(connect.mock.calls))).toBe(401);
});

type SyntheticTargetSpec = {
  targetId: string;
  url: string;
  type?: string;
  browserContextId?: string;
  busy?: boolean;
  frameTreeUrl?: string;
  crashOnAttach?: boolean;
};

type SyntheticTargetState = Required<Pick<SyntheticTargetSpec, 'targetId' | 'url' | 'type' | 'busy' | 'frameTreeUrl' | 'crashOnAttach'>> & {
  browserContextId?: string;
  closed: boolean;
  sessionId?: string;
  queued: Array<z.infer<typeof commandSchema>>;
};

async function busyPageCdpFixture(
  specs: SyntheticTargetSpec[],
  options: {
    hold?: Array<'Target.detachFromTarget' | 'Target.getTargetInfo'>;
    onDetach?: (targetId: string, helpers: { emitAttach: (targetId: string, url: string) => string; emitSessionEvent: (sessionId: string, method: string) => void; closeTarget: (targetId: string) => void }) => void;
  } = {},
) {
  const commands: z.infer<typeof commandSchema>[] = [];
  const targets = new Map<string, SyntheticTargetState>();
  const sessions = new Map<string, SyntheticTargetState>();
  const browserSessions = new Set<string>();
  let sessionSeq = 0;
  let activeSocket: WebSocket | undefined;
  const heldReplies: Array<() => void> = [];
  const reply = (method: string, respond: () => void) => {
    if (options.hold?.some(held => held === method))
      heldReplies.push(respond);
    else
      respond();
  };
  const send = (socket: WebSocket, message: Record<string, unknown>) => {
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify(message));
  };
  const addTarget = (spec: SyntheticTargetSpec): SyntheticTargetState => {
    const state: SyntheticTargetState = {
      targetId: spec.targetId, url: spec.url, type: spec.type ?? 'page',
      browserContextId: 'browserContextId' in spec ? spec.browserContextId : 'default-ctx',
      busy: spec.busy ?? false, frameTreeUrl: spec.frameTreeUrl ?? spec.url,
      crashOnAttach: spec.crashOnAttach ?? false, closed: false, queued: [],
    };
    targets.set(spec.targetId, state);
    return state;
  };
  specs.forEach(addTarget);

  const detachSession = (socket: WebSocket, target: SyntheticTargetState) => {
    if (!target.sessionId)
      return;
    const sessionId = target.sessionId;
    sessions.delete(sessionId);
    target.sessionId = undefined;
    target.queued = [];
    send(socket, { method: 'Target.detachedFromTarget', params: { sessionId, targetId: target.targetId } });
  };
  const closeTarget = (targetId: string) => {
    const target = targets.get(targetId);
    if (!target)
      throw new Error(`Unknown target ${targetId}`);
    target.closed = true;
    if (activeSocket)
      detachSession(activeSocket, target);
  };
  const respondSessionCommand = (socket: WebSocket, target: SyntheticTargetState, command: z.infer<typeof commandSchema>) => {
    const result = command.method === 'Page.getFrameTree'
      ? { frameTree: { frame: { id: target.targetId, loaderId: 'loader-1', url: target.frameTreeUrl, securityOrigin: target.frameTreeUrl, mimeType: 'text/html' } } }
      : {};
    send(socket, { id: command.id, sessionId: command.sessionId, result });
  };
  const attachTarget = (socket: WebSocket, target: SyntheticTargetState) => {
    const sessionId = `${target.targetId}-s${++sessionSeq}`;
    target.sessionId = sessionId;
    target.queued = [];
    sessions.set(sessionId, target);
    const targetInfo: Record<string, unknown> = { targetId: target.targetId, type: target.type, title: '', url: target.url, attached: true, canAccessOpener: false };
    if (target.browserContextId)
      targetInfo.browserContextId = target.browserContextId;
    send(socket, { method: 'Target.attachedToTarget', params: { sessionId, waitingForDebugger: false, targetInfo } });
    if (target.crashOnAttach)
      send(socket, { sessionId, method: 'Inspector.targetCrashed', params: {} });
    return sessionId;
  };

  const server = http.createServer();
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', socket => {
    activeSocket = socket;
    socket.on('message', data => {
      const command = commandSchema.parse(JSON.parse(data.toString()));
      commands.push(command);
      if (command.sessionId) {
        if (browserSessions.has(command.sessionId)) {
          send(socket, { id: command.id, sessionId: command.sessionId, result: command.method === 'Browser.getVersion' ? version : {} });
          return;
        }
        const target = sessions.get(command.sessionId);
        if (!target) {
          send(socket, { id: command.id, sessionId: command.sessionId, error: { code: -32001, message: 'Session with given id not found.' } });
          return;
        }
        if (target.busy && command.method !== 'Inspector.enable') {
          target.queued.push(command);
          return;
        }
        respondSessionCommand(socket, target, command);
        return;
      }
      if (command.method === 'Browser.getVersion') {
        send(socket, { id: command.id, result: version });
      } else if (command.method === 'Target.getTargetInfo') {
        reply(command.method, () => send(socket, { id: command.id, result: { targetInfo: { type: 'browser' } } }));
      } else if (command.method === 'Target.attachToBrowserTarget') {
        const sessionId = `browser-session-${command.id}`;
        browserSessions.add(sessionId);
        send(socket, { id: command.id, result: { sessionId } });
      } else if (command.method === 'Target.setAutoAttach') {
        for (const target of targets.values()) {
          if (!target.closed)
            attachTarget(socket, target);
        }
        send(socket, { id: command.id, result: {} });
      } else if (command.method === 'Target.detachFromTarget') {
        const sessionId = typeof command.params?.sessionId === 'string' ? command.params.sessionId : '';
        const target = sessions.get(sessionId);
        if (target && options.onDetach) {
          options.onDetach(target.targetId, {
            emitAttach: (targetId, url) => attachTarget(socket, addTarget({ targetId, url })),
            emitSessionEvent: (sid, method) => send(socket, { sessionId: sid, method, params: {} }),
            closeTarget,
          });
        }
        reply(command.method, () => {
          if (target?.sessionId === sessionId)
            detachSession(socket, target);
          send(socket, { id: command.id, result: {} });
        });
      } else if (command.method === 'Target.attachToTarget') {
        const target = targets.get(typeof command.params?.targetId === 'string' ? command.params.targetId : '');
        if (!target || target.closed) {
          send(socket, { id: command.id, error: { code: -32000, message: 'No target with given id found' } });
          return;
        }
        send(socket, { id: command.id, result: { sessionId: attachTarget(socket, target) } });
      } else {
        send(socket, { id: command.id, result: {} });
      }
    });
  });

  const port = await listenTracked(server, sockets);
  return {
    ws: `ws://127.0.0.1:${port}/browser`,
    commands,
    sockets,
    releaseHeldReplies() {
      for (const r of heldReplies.splice(0))
        r();
    },
    unblock(targetId: string) {
      const target = targets.get(targetId);
      if (!target || !activeSocket)
        throw new Error(`Unknown target ${targetId}`);
      target.busy = false;
      for (const pending of target.queued.splice(0))
        respondSessionCommand(activeSocket, target, pending);
    },
    commitNavigation(targetId: string, url: string) {
      const target = targets.get(targetId);
      if (!target?.sessionId || !activeSocket)
        throw new Error(`Target ${targetId} is not attached`);
      target.url = target.frameTreeUrl = url;
      send(activeSocket, {
        sessionId: target.sessionId,
        method: 'Page.frameNavigated',
        params: { frame: { id: target.targetId, loaderId: 'loader-2', url, securityOrigin: url, mimeType: 'text/html' } },
      });
    },
    closeTarget,
    hasActiveSession: (targetId: string) => Boolean(targets.get(targetId)?.sessionId),
  };
}

describe('busy-page attach budget (maxPageAttachTime)', () => {
  it.each([
    {
      name: 'single busy page alongside healthy page',
      specs: [{ targetId: 'healthy', url: 'https://example.test/healthy' }, { targetId: 'busy', url: 'https://example.test/busy', busy: true }],
      initial: ['https://example.test/healthy'],
      unblockOrder: ['busy'],
      final: ['https://example.test/healthy', 'https://example.test/busy'],
    },
    {
      name: 'multiple busy tabs unblocking out of order',
      specs: [
        { targetId: 'healthy', url: 'https://example.test/healthy' },
        { targetId: 'busy-1', url: 'https://example.test/busy-1', busy: true },
        { targetId: 'busy-2', url: 'https://example.test/busy-2', busy: true },
      ],
      initial: ['https://example.test/healthy'],
      unblockOrder: ['busy-2', 'busy-1'],
      final: ['https://example.test/healthy', 'https://example.test/busy-2', 'https://example.test/busy-1'],
    },
    {
      name: 'all existing pages busy',
      specs: [{ targetId: 'only-busy', url: 'https://example.test/only-busy', busy: true }],
      initial: [],
      unblockOrder: ['only-busy'],
      final: ['https://example.test/only-busy'],
    },
  ])('defers busy pages and reports them once unblocked: $name', async ({ specs, initial, unblockOrder, final }) => {
    const fixture = await busyPageCdpFixture(specs);
    const connect = vi.spyOn(chromium, 'connectOverCDP');
    const browser = await connectTracked(fixture.ws, { timeout: 5000, maxPageAttachTime: 100, noDefaults: true });
    expect(connect.mock.calls[0]).toEqual([expect.any(String), expect.any(Object)]);
    expect(connect.mock.calls[0]).not.toHaveProperty([1, 'maxPageAttachTime']);

    const context = browser.contexts()[0];
    expect(pageUrls(context)).toEqual(initial);
    const cdpSession = await browser.newBrowserCDPSession();
    expect((await cdpSession.send('Browser.getVersion')).product).toBe(version.product);

    await expect.poll(() => unblockOrder.every(id => fixture.hasActiveSession(id))).toBe(true);
    for (const targetId of unblockOrder) {
      const late = context.waitForEvent('page');
      fixture.unblock(targetId);
      expect((await late).url()).toBe(specs.find(s => s.targetId === targetId)!.url);
    }
    expect(pageUrls(context)).toEqual(final);
  });

  it('gives up on a busy page after 10s by default', async () => {
    const fixture = await busyPageCdpFixture([{ targetId: 'busy', url: 'https://example.test/busy', busy: true }]);
    const busyPageAttaching = new Promise<void>(resolve => {
      fixture.sockets.once('connection', socket => {
        socket.on('message', () => {
          if (fixture.commands.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId?.startsWith('busy-')))
            resolve();
        });
      });
    });
    const connect = vi.spyOn(coreBundle.server.WebSocketTransport, 'connect');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let connected = false;
    const connecting = connectTracked(fixture.ws, { timeout: 0, noDefaults: true }).then(browser => { connected = true; return browser; });
    await busyPageAttaching;
    const upstream = connect.mock.settledResults[0];
    assert(upstream.type === 'fulfilled');
    const upstreamSend = vi.spyOn(upstream.value, 'send');
    const detachCount = () => upstreamSend.mock.calls.filter(([m]) => 'method' in m && m.method === 'Target.detachFromTarget').length;

    await vi.advanceTimersByTimeAsync(9_999);
    expect(fixture.commands.some(c => c.method === 'Target.detachFromTarget')).toBe(false);
    expect(detachCount()).toBe(0);
    expect(connected).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(detachCount()).toBe(1);
    vi.useRealTimers();
    expect((await connecting).contexts()[0].pages()).toEqual([]);
  });

  it('handles a busy page closing before re-attach or while re-attached without errors', async () => {
    const fixture = await busyPageCdpFixture([
      { targetId: 'healthy', url: 'https://example.test/healthy' },
      { targetId: 'closes-before-reattach', url: 'https://example.test/a', busy: true },
      { targetId: 'closes-after-reattach', url: 'https://example.test/b', busy: true },
    ], {
      hold: ['Target.detachFromTarget'],
      onDetach: targetId => {
        if (targetId === 'closes-before-reattach')
          fixture.closeTarget('closes-before-reattach');
      },
    });
    const browser = await connectTracked(fixture.ws, { timeout: 5000, maxPageAttachTime: 100, noDefaults: true });
    const context = browser.contexts()[0];
    expect(pageUrls(context)).toEqual(['https://example.test/healthy']);
    fixture.releaseHeldReplies();

    await expect.poll(() => fixture.hasActiveSession('closes-after-reattach')).toBe(true);
    fixture.closeTarget('closes-after-reattach');
    await expect.poll(() => pageUrls(context)).toEqual(['https://example.test/healthy']);
    const session = await browser.newBrowserCDPSession();
    expect((await session.send('Browser.getVersion')).product).toBe(version.product);
  });

  it('buffers targets attaching after budget expiry while still connecting and re-attaches targets detached before connect resolves', async () => {
    let emitted = false;
    const fixture = await busyPageCdpFixture([{ targetId: 'busy', url: 'https://example.test/busy', busy: true }], {
      hold: ['Target.getTargetInfo'],
      onDetach: (_targetId, helpers) => {
        if (!emitted) {
          emitted = true;
          const surviving = helpers.emitAttach('late-during-connect', 'https://example.test/late-during-connect');
          helpers.emitSessionEvent(surviving, 'Page.loadEventFired');
          helpers.emitAttach('ephemeral-during-connect', 'https://example.test/ephemeral');
          helpers.closeTarget('ephemeral-during-connect');
        }
      },
    });
    const connecting = connectTracked(fixture.ws, { timeout: 5000, maxPageAttachTime: 60, noDefaults: true });
    await expect.poll(() => emitted).toBe(true);
    fixture.releaseHeldReplies();
    const context = (await connecting).contexts()[0];
    await expect.poll(() => pageUrls(context)).toContain('https://example.test/late-during-connect');
    expect(pageUrls(context)).not.toContain('https://example.test/ephemeral');
    await expect.poll(() => fixture.hasActiveSession('busy')).toBe(true);
    const late = context.waitForEvent('page');
    fixture.unblock('busy');
    expect((await late).url()).toBe('https://example.test/busy');
  });

  it('completes immediately when a busy page closes or commits before maxPageAttachTime, and defers uncommitted pages after', async () => {
    const closing = await busyPageCdpFixture([
      { targetId: 'healthy', url: 'https://example.test/healthy' },
      { targetId: 'closing-early', url: 'https://example.test/closing', busy: true },
    ]);
    const closingConnect = connectTracked(closing.ws, { timeout: 5000, maxPageAttachTime: 1000, noDefaults: true });
    await expect.poll(() => closing.hasActiveSession('closing-early')).toBe(true);
    closing.closeTarget('closing-early');
    expect(pageUrls((await closingConnect).contexts()[0])).toEqual(['https://example.test/healthy']);
    expect(closing.commands.some(c => c.method === 'Target.detachFromTarget')).toBe(false);

    const earlyCommit = await busyPageCdpFixture([{ targetId: 'empty-then-commit', url: '', frameTreeUrl: '' }]);
    const commitConnect = connectTracked(earlyCommit.ws, { timeout: 5000, maxPageAttachTime: 1000, noDefaults: true });
    await expect.poll(() => earlyCommit.commands.some(c => c.sessionId === 'empty-then-commit-s1' && c.method === 'Runtime.runIfWaitingForDebugger')).toBe(true);
    earlyCommit.commitNavigation('empty-then-commit', 'https://example.test/early-commit');
    expect(pageUrls((await commitConnect).contexts()[0])).toEqual(['https://example.test/early-commit']);
    expect(earlyCommit.commands.some(c => c.method === 'Target.detachFromTarget')).toBe(false);

    const deferred = await busyPageCdpFixture([
      { targetId: 'healthy', url: 'https://example.test/healthy' },
      { targetId: 'uncommitted', url: '', frameTreeUrl: '' },
    ]);
    const context = (await connectTracked(deferred.ws, { timeout: 5000, maxPageAttachTime: 120, noDefaults: true })).contexts()[0];
    expect(pageUrls(context)).toEqual(['https://example.test/healthy']);
    await expect.poll(() => deferred.hasActiveSession('uncommitted')).toBe(true);
    await expect.poll(() => deferred.commands.some(c => c.sessionId === 'uncommitted-s2' && c.method === 'Runtime.runIfWaitingForDebugger')).toBe(true);
    const late = context.waitForEvent('page');
    deferred.commitNavigation('uncommitted', 'https://example.test/committed');
    expect((await late).url()).toBe('https://example.test/committed');
  });

  it('does not defer non-page targets or crashed pages', async () => {
    const fixture = await busyPageCdpFixture([
      { targetId: 'healthy', url: 'https://example.test/healthy' },
      { targetId: 'sw', url: 'https://example.test/sw.js', type: 'service_worker', busy: true },
      { targetId: 'orphan', url: 'https://example.test/orphan', browserContextId: undefined, busy: true },
      { targetId: 'crashed', url: 'https://example.test/crashed', busy: true, crashOnAttach: true },
    ]);
    const browser = await connectTracked(fixture.ws, { timeout: 5000, maxPageAttachTime: 1000, noDefaults: true });
    expect(pageUrls(browser.contexts()[0])).toEqual(['https://example.test/healthy']);
    expect(fixture.commands.some(c => c.method === 'Target.attachToTarget')).toBe(false);
  });

  it('disables deferral at maxPageAttachTime 0 and clears the page-attach timer on timeout', async () => {
    const disabled = await busyPageCdpFixture([{ targetId: 'busy', url: 'https://example.test/busy', busy: true }]);
    await expect(connectOverCDP(disabled.ws, { timeout: 150, maxPageAttachTime: 0, noDefaults: true })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(disabled.commands.some(c => c.method === 'Target.detachFromTarget')).toBe(false);

    const timedOut = await busyPageCdpFixture([{ targetId: 'busy', url: 'https://example.test/busy', busy: true }]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handled = connectOverCDP(timedOut.ws, { timeout: 100, maxPageAttachTime: 500, noDefaults: true }).catch((error: unknown) => error);
    await expect.poll(() => timedOut.commands.some(c => c.method === 'Page.enable')).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(await handled).toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(timedOut.commands.some(c => c.method === 'Target.detachFromTarget')).toBe(false);
  });
});
