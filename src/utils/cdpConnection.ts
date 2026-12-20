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
import { chromium, errors, type ConnectOverCDPOptions } from 'playwright-core';
import coreBundle from 'playwright-core/lib/coreBundle';
import { WebSocket, WebSocketServer } from 'ws';
import { createGuid } from '@/utils/guid';
import { rejectOnAbort } from '@/utils/timeout';

const maxPayload = 256 * 1024 * 1024;
type Upstream = Awaited<ReturnType<typeof coreBundle.server.WebSocketTransport.connect>>;
type CdpMessage = Record<string, unknown>;
type PendingPage = { targetId: string; pendingIds: Set<number>; frameTreeId?: number; frameTreeResolved: boolean; runIfWaitingSent: boolean; navigationCommitted: boolean };

const isCdpMessage = (value: unknown): value is CdpMessage => typeof value === 'object' && value !== null && !Array.isArray(value);
const messageSessionId = (message: CdpMessage): string | undefined => typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : undefined;

function isAttachablePageTarget(targetInfo: unknown): targetInfo is { targetId: string; type: string; browserContextId: string } {
  return isCdpMessage(targetInfo) && typeof targetInfo.targetId === 'string' && typeof targetInfo.browserContextId === 'string' && !!targetInfo.browserContextId
    && (targetInfo.type === 'page' || (targetInfo.type === 'other' && Boolean(process.env.PW_CHROMIUM_ATTACH_TO_OTHER)));
}

function frameTreeMainUrl(result: unknown): string | undefined {
  if (!isCdpMessage(result) || !isCdpMessage(result.frameTree) || !isCdpMessage(result.frameTree.frame) || typeof result.frameTree.frame.url !== 'string')
    return undefined;
  return result.frameTree.frame.url + (typeof result.frameTree.frame.urlFragment === 'string' ? result.frameTree.frame.urlFragment : '');
}

class PageAttachLimiter {
  private _connecting = true;
  private _budgetExpired = false;
  private _attachTimer: ReturnType<typeof setTimeout> | undefined;
  private _nextRelayId = 2_147_483_647;
  private readonly _relayCommands = new Map<number, string | undefined>();
  private readonly _pendingPages = new Map<string, PendingPage>();
  private readonly _suppressedSessions = new Set<string>();
  private readonly _suppressedDetachEvents = new Set<string>();
  private readonly _deferredTargets = new Map<string, 'detaching' | 'detached'>();
  private readonly _bufferedSessions = new Map<string, CdpMessage[]>();

  constructor(
    private readonly _maxPageAttachTime: number,
    private readonly _sendUpstream: (message: CdpMessage) => void,
    private readonly _sendPeer: (message: CdpMessage) => void,
  ) {}

  onPeerMessage(message: CdpMessage): boolean {
    const sessionId = messageSessionId(message);
    if (sessionId && this._suppressedSessions.has(sessionId))
      return false;
    const entry = this._connecting && sessionId && typeof message.id === 'number' ? this._pendingPages.get(sessionId) : undefined;
    if (entry && typeof message.id === 'number') {
      message.method !== 'Page.createIsolatedWorld' && entry.pendingIds.add(message.id);
      if (message.method === 'Page.getFrameTree')
        entry.frameTreeId = message.id;
      if (message.method === 'Runtime.runIfWaitingForDebugger')
        entry.runIfWaitingSent = true;
    }
    return true;
  }

  onUpstreamMessage(message: CdpMessage): boolean {
    const sessionId = messageSessionId(message);
    if (!sessionId && typeof message.id === 'number' && this._relayCommands.has(message.id)) {
      const targetId = this._relayCommands.get(message.id);
      this._relayCommands.delete(message.id);
      if (targetId !== undefined && this._deferredTargets.get(targetId) === 'detaching') {
        if (this._connecting) {
          this._deferredTargets.set(targetId, 'detached');
        } else {
          this._deferredTargets.delete(targetId);
          this._reattachTarget(targetId);
        }
      }
      return false;
    }
    if (sessionId) {
      if (this._suppressedSessions.has(sessionId))
        return false;
      const buffered = this._bufferedSessions.get(sessionId);
      if (buffered)
        return Boolean(buffered.push(message)) && false;
      if (this._connecting)
        this._trackPendingSessionMessage(sessionId, message);
      return true;
    }
    if ((message.method === 'Target.detachedFromTarget' || message.method === 'Target.attachedToTarget') && isCdpMessage(message.params) && typeof message.params.sessionId === 'string') {
      const sid = message.params.sessionId;
      if (message.method === 'Target.detachedFromTarget') {
        if (this._suppressedDetachEvents.delete(sid) || this._bufferedSessions.delete(sid))
          return false;
        if (this._connecting)
          this._pendingPages.delete(sid);
        return true;
      }
      this._suppressedSessions.delete(sid);
      this._suppressedDetachEvents.delete(sid);
      if (this._connecting && isAttachablePageTarget(message.params.targetInfo)) {
        if (this._budgetExpired)
          return Boolean(this._bufferedSessions.set(sid, [message])) && false;
        this._pendingPages.set(sid, { targetId: message.params.targetInfo.targetId, pendingIds: new Set(), frameTreeResolved: false, runIfWaitingSent: false, navigationCommitted: false });
        this._attachTimer ??= setTimeout(() => { this._attachTimer = undefined; this._deferPendingPages(); }, this._maxPageAttachTime);
      }
    }
    return true;
  }

  onConnected() {
    this._connecting = false;
    this.dispose();
    this._pendingPages.clear();
    for (const queued of this._bufferedSessions.values())
      queued.forEach(this._sendPeer);
    this._bufferedSessions.clear();
    for (const [targetId, state] of this._deferredTargets) {
      if (state === 'detached') {
        this._deferredTargets.delete(targetId);
        this._reattachTarget(targetId);
      }
    }
  }

  dispose() { clearTimeout(this._attachTimer); this._attachTimer = undefined; }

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
    } else if (message.method === 'Inspector.targetCrashed') {
      return void this._pendingPages.delete(sessionId);
    } else if (message.method === 'Page.frameNavigated' && entry.frameTreeResolved) {
      entry.navigationCommitted = true;
    } else {
      return;
    }
    if (entry.runIfWaitingSent && !entry.pendingIds.size && entry.navigationCommitted)
      this._pendingPages.delete(sessionId);
  }

  private _deferPendingPages() {
    this._budgetExpired = true;
    for (const [sessionId, entry] of this._pendingPages) {
      this._suppressedSessions.add(sessionId);
      this._suppressedDetachEvents.add(sessionId);
      this._deferredTargets.set(entry.targetId, 'detaching');
      this._sendPeer({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: entry.targetId } });
      const id = this._nextRelayId--;
      this._relayCommands.set(id, entry.targetId);
      this._sendUpstream({ id, method: 'Target.detachFromTarget', params: { sessionId } });
    }
    this._pendingPages.clear();
  }

  private _reattachTarget(targetId: string) {
    const id = this._nextRelayId--;
    this._relayCommands.set(id, undefined);
    this._sendUpstream({ id, method: 'Target.attachToTarget', params: { targetId, flatten: true } });
  }
}

/** @internal */
export function filterAutoAttach(message: Record<string, unknown>): Record<string, unknown> {
  if (message.method !== 'Target.setAutoAttach' || message.sessionId || !isCdpMessage(message.params) || message.params.autoAttach !== true)
    return message;
  const filter = Array.isArray(message.params.filter) ? message.params.filter : [{ type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}];
  return { ...message, params: { ...message.params, filter: [{ type: 'shared_worker', exclude: true }, ...filter] } };
}

async function websocketEndpoint(endpoint: string, headers: Record<string, string>, signal: AbortSignal): Promise<string> {
  if (coreBundle.utils.isChromiumChannelName(endpoint)) {
    const directory = coreBundle.utils.defaultUserDataDirForChannel(endpoint);
    if (!directory)
      throw new Error(`Connecting to ${endpoint} by channel name is not supported on ${process.platform}.`);
    const [port, socketPath] = (await rejectOnAbort(() => readFile(path.join(directory, 'DevToolsActivePort'), 'utf8'), signal)).trim().split('\n');
    if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535)
      throw new Error(`Invalid DevToolsActivePort file for ${endpoint}.`);
    return `ws://localhost:${port}${socketPath?.trim() || '/devtools/browser'}`;
  }
  if (endpoint.startsWith('ws:') || endpoint.startsWith('wss:'))
    return endpoint;
  const url = new URL(endpoint);
  url.pathname = url.pathname.replace(/\/?$/, '/') + 'json/version/';
  let cancel: ((error?: Error) => void) | undefined;
  const response = new Promise<string>((resolve, reject) => {
    ({ cancel } = coreBundle.utils.httpRequest({ url: url.toString(), headers }, incoming => {
      if (incoming.statusCode !== 200)
        return reject(new Error(`CDP endpoint returned HTTP ${incoming.statusCode}. This does not look like a DevTools server; try ws://.`));
      let body = '';
      incoming.on('data', chunk => body += chunk).on('error', reject).on('end', () => resolve(body));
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
  if (!isCdpMessage(result) || typeof result.webSocketDebuggerUrl !== 'string')
    throw new Error('CDP endpoint did not provide a browser WebSocket URL.');
  return result.webSocketDebuggerUrl;
}

export async function connectOverCDP(endpoint: string, options: ConnectOverCDPOptions & { maxPageAttachTime?: number } = {}) {
  const { maxPageAttachTime = 10_000, ...playwrightOptions } = options;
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
    pageAttachLimiter = undefined;
    controller.abort(new Error('CDP connection closed.'));
    if (upstream) {
      upstream.onmessage = upstream.onclose = undefined;
      upstream.close();
    }
    server?.clients.forEach(peer => peer.terminate());
    server?.close();
    if (listener) {
      const local = listener;
      local.closeAllConnections();
      disposal = new Promise<void>(resolve => local.close(() => resolve()));
    }
    return disposal;
  };
  const triggerDispose = () => { void dispose(); };
  const timer = timeout > 0 ? setTimeout(() => {
    const log = upstream ? '\nCall log:\n  - <ws connected> CDP upstream' : '';
    controller.abort(new errors.TimeoutError(`browserType.connectOverCDP: Timeout ${timeout}ms exceeded.${log}`));
  }, timeout) : undefined;
  const progress = {
    ...coreBundle.server.nullProgress, signal: controller.signal,
    race: <T>(pending: Promise<T> | Promise<T>[]) => rejectOnAbort(() => Promise.race(Array.isArray(pending) ? pending : [pending]), controller.signal),
  };
  try {
    const headers = { ...options.headers };
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'user-agent'))
      headers['User-Agent'] = coreBundle.getUserAgent();
    const address = await websocketEndpoint(endpoint, headers, controller.signal);
    upstream = await coreBundle.server.WebSocketTransport.connect(progress, address, { headers, followRedirects: true });
    upstream.onclose = triggerDispose;
    controller.signal.throwIfAborted();
    const route = `/${createGuid()}`;
    let accepted = false;
    listener = createServer((_request, response) => { response.writeHead(404).end(); });
    server = new WebSocketServer({
      server: listener, maxPayload,
      verifyClient: ({ req }: { req: IncomingMessage }) => !accepted && req.url === route && !req.headers.origin && (accepted = true),
    });
    const remote = upstream;
    server.on('connection', peer => {
      const sendPeer = (message: CdpMessage) => { !disposed && peer.readyState === WebSocket.OPEN && peer.send(JSON.stringify(message)); };
      if (maxPageAttachTime > 0)
        pageAttachLimiter = new PageAttachLimiter(maxPageAttachTime, message => { !disposed && remote.send(message); }, sendPeer);
      remote.onmessage = message => {
        if (!pageAttachLimiter || !isCdpMessage(message) || pageAttachLimiter.onUpstreamMessage(message))
          sendPeer(message as CdpMessage);
      };
      remote.onclose = triggerDispose;
      peer.on('message', data => {
        if (disposed)
          return;
        try {
          const message: unknown = JSON.parse(data.toString());
          if (!isCdpMessage(message))
            throw new Error('Invalid CDP message.');
          if (!pageAttachLimiter || pageAttachLimiter.onPeerMessage(message))
            remote.send(filterAutoAttach(message));
        } catch {
          triggerDispose();
        }
      }).on('close', triggerDispose).on('error', triggerDispose);
    }).on('error', triggerDispose);
    const listening = once(listener, 'listening');
    listener.listen({ host: '127.0.0.1', port: 0, signal: controller.signal });
    await rejectOnAbort(() => listening, controller.signal);
    const localAddress = listener.address();
    if (!localAddress || typeof localAddress === 'string')
      throw new Error('CDP relay did not bind a TCP port.');
    const browser = await rejectOnAbort(() => chromium.connectOverCDP(`ws://127.0.0.1:${localAddress.port}${route}`, {
      ...playwrightOptions, headers: undefined, timeout: deadline ? Math.max(1, deadline - Date.now()) : 0,
    }), controller.signal);
    pageAttachLimiter?.onConnected();
    browser.once('disconnected', triggerDispose);
    return browser;
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
