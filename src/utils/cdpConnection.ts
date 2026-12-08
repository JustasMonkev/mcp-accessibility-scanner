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

import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import path from 'node:path';
import { chromium, errors, type ConnectOverCDPOptions } from 'playwright';
import coreBundle from 'playwright-core/lib/coreBundle';
import { WebSocket, WebSocketServer } from 'ws';
import { createGuid } from './guid.js';
import { rejectOnAbort } from './timeout.js';

const maxPayload = 256 * 1024 * 1024;
const defaultMaxPageAttachTimeMs = 10_000;
const maxTimerDelayMs = 2_147_483_647;
const initialRelayCommandId = 2_147_483_647;

type Upstream = Awaited<ReturnType<typeof coreBundle.server.WebSocketTransport.connect>>;
type CdpMessage = Record<string, unknown>;
type CdpConnectOptions = ConnectOverCDPOptions & {
  maxPageAttachTime?: number;
};

type PendingPage = {
  targetId: string;
  pendingIds: Set<number>;
  frameTreeId?: number;
  frameTreeResolved: boolean;
  runIfWaitingSent: boolean;
  navigationCommitted: boolean;
};

type RelayCommand =
  | { kind: 'detach'; targetId: string }
  | { kind: 'attach' };

function isCdpMessage(value: unknown): value is CdpMessage {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageSessionId(message: CdpMessage): string | undefined {
  return typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : undefined;
}

function isAttachablePageTarget(targetInfo: unknown): targetInfo is { targetId: string; type: string; browserContextId: string } {
  if (!isCdpMessage(targetInfo))
    return false;
  if (typeof targetInfo.targetId !== 'string' || typeof targetInfo.browserContextId !== 'string' || !targetInfo.browserContextId)
    return false;
  if (targetInfo.type === 'page')
    return true;
  return targetInfo.type === 'other' && Boolean(process.env.PW_CHROMIUM_ATTACH_TO_OTHER);
}

function frameTreeMainUrl(result: unknown): string | undefined {
  if (!isCdpMessage(result) || !isCdpMessage(result.frameTree) || !isCdpMessage(result.frameTree.frame))
    return undefined;
  const frame = result.frameTree.frame;
  if (typeof frame.url !== 'string')
    return undefined;
  const fragment = typeof frame.urlFragment === 'string' ? frame.urlFragment : '';
  return frame.url + fragment;
}

/**
 * Bounds how long `connectOverCDP` waits for already-open pages to finish
 * initializing. Any page still initializing when the budget expires is
 * temporarily detached from Playwright so the connection proceeds with healthy
 * pages, then re-attached after `connectOverCDP` resolves so it appears once
 * its renderer unblocks.
 */
class PageAttachLimiter {
  private readonly _maxPageAttachTime: number;
  private readonly _sendUpstream: (message: CdpMessage) => void;
  private readonly _sendPeer: (message: CdpMessage) => void;
  private _connecting = true;
  private _disposed = false;
  private _budgetExpired = false;
  private _attachDeadline: number | undefined;
  private _attachTimer: ReturnType<typeof setTimeout> | undefined;
  private _nextRelayId = initialRelayCommandId;
  private readonly _relayCommands = new Map<number, RelayCommand>();
  private readonly _pendingPages = new Map<string, PendingPage>();
  private readonly _suppressedSessions = new Set<string>();
  private readonly _suppressedDetachEvents = new Set<string>();
  private readonly _deferredTargets = new Map<string, 'detaching' | 'detached'>();
  private readonly _bufferedAttaches = new Map<string, CdpMessage>();
  private readonly _bufferedSessionMessages = new Map<string, CdpMessage[]>();

  constructor(maxPageAttachTime: number, sendUpstream: (message: CdpMessage) => void, sendPeer: (message: CdpMessage) => void) {
    this._maxPageAttachTime = maxPageAttachTime;
    this._sendUpstream = sendUpstream;
    this._sendPeer = sendPeer;
  }

  onPeerMessage(message: CdpMessage): boolean {
    if (this._disposed)
      return false;
    const sessionId = messageSessionId(message);
    if (sessionId && this._suppressedSessions.has(sessionId))
      return false;
    if (this._connecting && sessionId && typeof message.id === 'number') {
      const entry = this._pendingPages.get(sessionId);
      if (entry) {
        const method = typeof message.method === 'string' ? message.method : undefined;
        if (method !== 'Page.createIsolatedWorld')
          entry.pendingIds.add(message.id);
        if (method === 'Page.getFrameTree')
          entry.frameTreeId = message.id;
        if (method === 'Runtime.runIfWaitingForDebugger')
          entry.runIfWaitingSent = true;
      }
    }
    return true;
  }

  onUpstreamMessage(message: CdpMessage): boolean {
    if (this._disposed)
      return false;
    const sessionId = messageSessionId(message);
    if (!sessionId && typeof message.id === 'number') {
      const command = this._relayCommands.get(message.id);
      if (command) {
        this._relayCommands.delete(message.id);
        if (command.kind === 'detach')
          this._onDetachComplete(command.targetId);
        return false;
      }
    }
    if (sessionId) {
      if (this._suppressedSessions.has(sessionId))
        return false;
      const buffered = this._bufferedSessionMessages.get(sessionId);
      if (buffered) {
        buffered.push(message);
        return false;
      }
      if (this._connecting)
        this._trackPendingSessionMessage(sessionId, message);
      return true;
    }
    if (message.method === 'Target.detachedFromTarget' && isCdpMessage(message.params) && typeof message.params.sessionId === 'string') {
      const detachedSessionId = message.params.sessionId;
      if (this._suppressedDetachEvents.delete(detachedSessionId))
        return false;
      if (this._bufferedAttaches.delete(detachedSessionId)) {
        this._bufferedSessionMessages.delete(detachedSessionId);
        return false;
      }
      if (this._connecting)
        this._finishPendingPage(detachedSessionId);
      return true;
    }
    if (message.method === 'Target.attachedToTarget' && isCdpMessage(message.params) && typeof message.params.sessionId === 'string') {
      const attachedSessionId = message.params.sessionId;
      this._suppressedSessions.delete(attachedSessionId);
      this._suppressedDetachEvents.delete(attachedSessionId);
      if (this._connecting && isAttachablePageTarget(message.params.targetInfo)) {
        if (this._budgetExpired) {
          this._bufferedAttaches.set(attachedSessionId, message);
          this._bufferedSessionMessages.set(attachedSessionId, []);
          return false;
        }
        this._pendingPages.set(attachedSessionId, {
          targetId: message.params.targetInfo.targetId,
          pendingIds: new Set(),
          frameTreeResolved: false,
          runIfWaitingSent: false,
          navigationCommitted: false,
        });
        this._armAttachTimer();
      }
    }
    return true;
  }

  onConnected() {
    if (this._disposed || !this._connecting)
      return;
    this._connecting = false;
    clearTimeout(this._attachTimer);
    this._attachTimer = undefined;
    this._pendingPages.clear();
    for (const [sessionId, attachMessage] of this._bufferedAttaches) {
      this._sendPeer(attachMessage);
      for (const queued of this._bufferedSessionMessages.get(sessionId) ?? [])
        this._sendPeer(queued);
    }
    this._bufferedAttaches.clear();
    this._bufferedSessionMessages.clear();
    for (const [targetId, state] of this._deferredTargets) {
      if (state === 'detached') {
        this._deferredTargets.delete(targetId);
        this._reattachTarget(targetId);
      }
    }
  }

  dispose() {
    this._disposed = true;
    this._connecting = false;
    clearTimeout(this._attachTimer);
    this._attachTimer = undefined;
    this._pendingPages.clear();
    this._deferredTargets.clear();
    this._relayCommands.clear();
    this._suppressedSessions.clear();
    this._suppressedDetachEvents.clear();
    this._bufferedAttaches.clear();
    this._bufferedSessionMessages.clear();
  }

  private _trackPendingSessionMessage(sessionId: string, message: CdpMessage) {
    const entry = this._pendingPages.get(sessionId);
    if (!entry)
      return;
    if (typeof message.id === 'number') {
      entry.pendingIds.delete(message.id);
      if (message.id === entry.frameTreeId) {
        entry.frameTreeResolved = true;
        const url = 'error' in message ? undefined : frameTreeMainUrl(message.result);
        if (url !== '' && url !== ':')
          entry.navigationCommitted = true;
      }
      if (entry.runIfWaitingSent && entry.pendingIds.size === 0 && entry.navigationCommitted)
        this._finishPendingPage(sessionId);
      return;
    }
    if (message.method === 'Inspector.targetCrashed') {
      this._finishPendingPage(sessionId);
      return;
    }
    if (message.method === 'Page.frameNavigated' && entry.frameTreeResolved) {
      entry.navigationCommitted = true;
      if (entry.runIfWaitingSent && entry.pendingIds.size === 0)
        this._finishPendingPage(sessionId);
    }
  }

  private _armAttachTimer() {
    if (this._attachTimer || this._budgetExpired)
      return;
    const now = Date.now();
    this._attachDeadline ??= now + this._maxPageAttachTime;
    const delay = Math.max(0, this._attachDeadline - now);
    this._attachTimer = setTimeout(() => {
      this._attachTimer = undefined;
      this._deferPendingPages();
    }, delay);
  }

  private _finishPendingPage(sessionId: string) {
    if (!this._pendingPages.delete(sessionId))
      return;
    if (this._pendingPages.size === 0 && this._attachTimer) {
      clearTimeout(this._attachTimer);
      this._attachTimer = undefined;
    }
  }

  private _deferPendingPages() {
    this._budgetExpired = true;
    for (const [sessionId, entry] of this._pendingPages) {
      this._suppressedSessions.add(sessionId);
      this._suppressedDetachEvents.add(sessionId);
      this._deferredTargets.set(entry.targetId, 'detaching');
      this._sendPeer({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: entry.targetId } });
      const id = this._nextRelayId--;
      this._relayCommands.set(id, { kind: 'detach', targetId: entry.targetId });
      this._sendUpstream({ id, method: 'Target.detachFromTarget', params: { sessionId } });
    }
    this._pendingPages.clear();
  }

  private _onDetachComplete(targetId: string) {
    if (this._deferredTargets.get(targetId) !== 'detaching')
      return;
    if (!this._connecting) {
      this._deferredTargets.delete(targetId);
      this._reattachTarget(targetId);
      return;
    }
    this._deferredTargets.set(targetId, 'detached');
  }

  private _reattachTarget(targetId: string) {
    const id = this._nextRelayId--;
    this._relayCommands.set(id, { kind: 'attach' });
    this._sendUpstream({ id, method: 'Target.attachToTarget', params: { targetId, flatten: true } });
  }
}

/** @internal */
export function filterAutoAttach(message: Record<string, unknown>): Record<string, unknown> {
  if (!('method' in message) || message.method !== 'Target.setAutoAttach' || 'sessionId' in message && message.sessionId)
    return message;
  if (!('params' in message) || !message.params || typeof message.params !== 'object' || !('autoAttach' in message.params) || message.params.autoAttach !== true)
    return message;
  const params = message.params;
  const filter = 'filter' in params && Array.isArray(params.filter) ? params.filter : [
    { type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {},
  ];
  return { ...message, params: { ...params, filter: [{ type: 'shared_worker', exclude: true }, ...filter] } };
}

async function websocketEndpoint(endpoint: string, headers: Record<string, string>, signal: AbortSignal): Promise<string> {
  if (coreBundle.utils.isChromiumChannelName(endpoint)) {
    const directory = coreBundle.utils.defaultUserDataDirForChannel(endpoint);
    if (!directory)
      throw new Error(`Connecting to ${endpoint} by channel name is not supported on ${process.platform}.`);
    const file = path.join(directory, 'DevToolsActivePort');
    const contents = await rejectOnAbort(() => readFile(file, 'utf8'), signal);
    const [port, socketPath] = contents.trim().split('\n');
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535)
      throw new Error(`Invalid DevToolsActivePort file for ${endpoint}.`);
    return `ws://localhost:${port}${socketPath?.trim() || '/devtools/browser'}`;
  }
  if (endpoint.startsWith('ws:') || endpoint.startsWith('wss:'))
    return endpoint;
  const url = new URL(endpoint);
  if (!url.pathname.endsWith('/'))
    url.pathname += '/';
  url.pathname += 'json/version/';
  let cancel: ((error?: Error) => void) | undefined;
  const response = new Promise<string>((resolve, reject) => {
    ({ cancel } = coreBundle.utils.httpRequest({ url: url.toString(), headers }, incoming => {
      if (incoming.statusCode !== 200) {
        reject(new Error(`CDP endpoint returned HTTP ${incoming.statusCode}. This does not look like a DevTools server; try ws://.`));
        return;
      }
      let body = '';
      incoming.on('data', chunk => body += chunk);
      incoming.on('error', reject);
      incoming.on('end', () => resolve(body));
    }, reject));
  });
  let body: string;
  try {
    body = await rejectOnAbort(() => response, signal);
  } catch (error) {
    cancel?.(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
  const result: unknown = JSON.parse(body);
  if (!result || typeof result !== 'object' || !('webSocketDebuggerUrl' in result) || typeof result.webSocketDebuggerUrl !== 'string')
    throw new Error('CDP endpoint did not provide a browser WebSocket URL.');
  return result.webSocketDebuggerUrl;
}

export async function connectOverCDP(endpoint: string, options: CdpConnectOptions = {}) {
  const { maxPageAttachTime: requestedMaxPageAttachTime, ...playwrightOptions } = options;
  const maxPageAttachTime = requestedMaxPageAttachTime ?? defaultMaxPageAttachTimeMs;
  if (!Number.isFinite(maxPageAttachTime) || maxPageAttachTime < 0 || maxPageAttachTime > maxTimerDelayMs)
    throw new RangeError(`Invalid maxPageAttachTime ${maxPageAttachTime}: expected a finite number between 0 and ${maxTimerDelayMs}.`);
  const timeout = options.timeout ?? 30000;
  const deadline = timeout > 0 ? Date.now() + timeout : 0;
  const controller = new AbortController();
  let upstream: Upstream | undefined;
  let server: WebSocketServer | undefined;
  let listener: Server | undefined;
  let pageAttachLimiter: PageAttachLimiter | undefined;
  let disposed = false;
  let disposal = Promise.resolve();
  const dispose = () => {
    if (disposed)
      return disposal;
    disposed = true;
    pageAttachLimiter?.dispose();
    controller.abort(new Error('CDP connection closed.'));
    if (upstream) {
      upstream.onmessage = undefined;
      upstream.onclose = undefined;
      upstream.close();
    }
    if (server) {
      for (const peer of server.clients)
        peer.terminate();
      server.close();
    }
    if (listener) {
      const local = listener;
      local.closeAllConnections();
      disposal = new Promise<void>(resolve => local.close(() => resolve()));
    }
    return disposal;
  };
  const timer = timeout > 0 ? setTimeout(() => {
    const log = upstream ? '\nCall log:\n  - <ws connected> CDP upstream' : '';
    controller.abort(new errors.TimeoutError(`browserType.connectOverCDP: Timeout ${timeout}ms exceeded.${log}`));
  }, timeout) : undefined;
  const remaining = () => deadline ? Math.max(1, deadline - Date.now()) : 0;
  const progress = {
    ...coreBundle.server.nullProgress,
    signal: controller.signal,
    race<T>(pending: Promise<T> | Promise<T>[]) {
      return rejectOnAbort(() => Promise.race(Array.isArray(pending) ? pending : [pending]), controller.signal);
    },
  };
  try {
    const headers = { ...options.headers };
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'user-agent'))
      headers['User-Agent'] = coreBundle.getUserAgent();
    const address = await websocketEndpoint(endpoint, headers, controller.signal);
    upstream = await coreBundle.server.WebSocketTransport.connect(progress, address, { headers, followRedirects: true });
    upstream.onclose = () => { void dispose(); };
    controller.signal.throwIfAborted();
    const route = `/${createGuid()}`;
    let accepted = false;
    listener = createServer((_request, response) => { response.writeHead(404).end(); });
    server = new WebSocketServer({
      server: listener, maxPayload,
      verifyClient: ({ req }: { req: IncomingMessage }) => {
        if (accepted || req.url !== route || req.headers.origin)
          return false;
        accepted = true;
        return true;
      },
    });
    const relay = server;
    const remote = upstream;
    relay.on('connection', peer => {
      const sendPeer = (message: CdpMessage) => {
        if (!disposed && peer.readyState === WebSocket.OPEN)
          peer.send(JSON.stringify(message));
      };
      const sendUpstream = (message: CdpMessage) => {
        if (!disposed)
          remote.send(message);
      };
      if (maxPageAttachTime > 0)
        pageAttachLimiter = new PageAttachLimiter(maxPageAttachTime, sendUpstream, sendPeer);
      remote.onmessage = message => {
        if (pageAttachLimiter && isCdpMessage(message) && !pageAttachLimiter.onUpstreamMessage(message))
          return;
        if (peer.readyState === WebSocket.OPEN)
          peer.send(JSON.stringify(message));
      };
      remote.onclose = () => { void dispose(); };
      peer.on('message', data => {
        try {
          const message: unknown = JSON.parse(data.toString());
          if (!isCdpMessage(message))
            throw new Error('Invalid CDP message.');
          if (pageAttachLimiter && !pageAttachLimiter.onPeerMessage(message))
            return;
          remote.send(filterAutoAttach(message));
        } catch {
          void dispose();
        }
      });
      peer.on('close', () => { void dispose(); });
      peer.on('error', () => { void dispose(); });
    });
    relay.on('error', () => { void dispose(); });
    const listening = once(listener, 'listening');
    listener.listen({ host: '127.0.0.1', port: 0, signal: controller.signal });
    await rejectOnAbort(() => listening, controller.signal);
    const localAddress = listener.address();
    if (!localAddress || typeof localAddress === 'string')
      throw new Error('CDP relay did not bind a TCP port.');
    const browser = await rejectOnAbort(() => chromium.connectOverCDP(`ws://127.0.0.1:${localAddress.port}${route}`, {
      ...playwrightOptions, headers: undefined, timeout: remaining(),
    }), controller.signal);
    pageAttachLimiter?.onConnected();
    browser.once('disconnected', () => { void dispose(); });
    return browser;
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
