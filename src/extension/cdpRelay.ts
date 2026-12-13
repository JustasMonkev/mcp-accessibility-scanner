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

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import debug from 'debug';
import coreBundle from 'playwright-core/lib/coreBundle';
import { WebSocket, WebSocketServer } from 'ws';
import { httpAddressToString, parseAuthority } from '../mcp/http.js';
import { timingSafeTokenEqual } from '../utils/authToken.js';
import { truncateToUtf8Bytes } from '../utils/fileUtils.js';
import { errorMessage, logUnhandledError } from '../utils/log.js';
import { rejectAfterTimeout, rejectOnAbort } from '../utils/timeout.js';
import { isHttpUrl } from '../utils/url/httpUrl.js';
import { ExtensionProtocolV2 } from './cdpRelayV2.js';
import { ExtensionProtocolV3 } from './cdpRelayV3.js';
import * as protocol from './protocol.js';

import type { Duplex } from 'node:stream';
import type websocket from 'ws';
import type { ClientInfo } from '../browser/browserContextFactory.js';
import type { CDPMessage, ExtensionCommandV2, ExtensionEventsV2 } from './protocol.js';

const { registry } = coreBundle.registry;
const debugLogger = debug('pw:mcp:relay');

const LOOPBACK_HOSTNAMES = new Set(['localhost', '::1', '127.0.0.1']);
const EXTENSION_CONNECT_TIMEOUT_MESSAGE = 'Playwright extension did not connect within 30s after opening the connect page. Make sure the extension is installed in the selected Chrome profile and PLAYWRIGHT_MCP_EXTENSION_TOKEN matches its token.';
const EXTENSION_APPROVAL_TIMEOUT_MS = 300_000;
const EXTENSION_APPROVAL_TIMEOUT_MESSAGE = 'Playwright extension connection was not approved within 5 minutes after opening the connect page. Retry the tool call and approve the connection in the browser, or set PLAYWRIGHT_MCP_EXTENSION_TOKEN to skip approval.';

function closeSocket(ws: WebSocket | null, reason: string): void {
  if (ws?.readyState === WebSocket.OPEN)
    ws.close(1000, truncateToUtf8Bytes(reason, 123));
}

export type ExtensionBrowserOptions = {
  browserChannel: string;
  userDataDir?: string;
  executablePath?: string;
  profileDirName?: string;
  tabGroup?: boolean;
  closeTabsOnDisconnect?: boolean;
  protocolVersion?: protocol.ProtocolVersion;
};

type ExtensionProtocolHandler = ExtensionProtocolV2 | ExtensionProtocolV3;

export class CDPRelayServer {
  private _wsHost: string;
  private readonly _protocolVersion: protocol.ProtocolVersion;
  private readonly _token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  private _cdpPath: string;
  private readonly _cdpToken = crypto.randomUUID();
  private _extensionPath: string;
  private _connectPagePrefix: string;
  private _wss: WebSocketServer;
  private _playwrightConnection: WebSocket | null = null;
  private _extensionConnection: ExtensionConnection | null = null;
  private _handler!: ExtensionProtocolHandler;
  private _extensionConnected!: PromiseWithResolvers<void>;
  private _launchedBrowser: ChildProcess | undefined;

  constructor(private readonly _server: http.Server, private readonly _browser: ExtensionBrowserOptions) {
    this._wsHost = httpAddressToString(_server.address()).replace(/^http/, 'ws');
    this._protocolVersion = _browser.protocolVersion
      ?? protocol.parseExtensionProtocolVersion(process.env.PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION)
      ?? protocol.VERSION;

    const uuid = crypto.randomUUID();
    this._cdpPath = `/cdp/${uuid}`;
    this._extensionPath = `/extension/${uuid}`;
    const connectPageUrl = new URL(`chrome-extension://${protocol.EXTENSION_ID}/connect.html`);
    connectPageUrl.searchParams.set('mcpRelayUrl', this.extensionEndpoint());
    this._connectPagePrefix = connectPageUrl.toString();

    this._resetExtensionConnection();
    this._wss = new WebSocketServer({ noServer: true });
    this._wss.on('connection', (ws, req) => this._onConnection(ws, req));
    this._server.on('upgrade', this._onUpgrade);
  }

  private _onUpgrade = (request: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    const rejection = this._rejectUpgrade(request);
    if (rejection) {
      debugLogger(`Rejecting upgrade: ${rejection.message}`);
      socket.write(`HTTP/1.1 ${rejection.statusCode} ${rejection.message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    this._wss.handleUpgrade(request, socket, head, ws => this._wss.emit('connection', ws, request));
  };

  private _rejectUpgrade(request: http.IncomingMessage): { statusCode: number; message: string } | undefined {
    const host = typeof request.headers.host === 'string' ? parseAuthority(request.headers.host) : undefined;
    if (!host || !LOOPBACK_HOSTNAMES.has(host.hostname))
      return { statusCode: 403, message: 'Forbidden Host header' };
    if (request.headers.origin !== undefined) {
      try {
        if (isHttpUrl(new URL(request.headers.origin)))
          return { statusCode: 403, message: 'Forbidden Origin header' };
      } catch {
        return { statusCode: 400, message: 'Invalid Origin header' };
      }
    }
    const url = new URL(`http://localhost${request.url}`);
    if (url.pathname === this._cdpPath && !timingSafeTokenEqual(url.searchParams.get('token') ?? '', this._cdpToken))
      return { statusCode: 401, message: 'Unauthorized' };
  }

  cdpEndpoint() { return `${this._wsHost}${this._cdpPath}?token=${this._cdpToken}`; }
  extensionEndpoint() { return `${this._wsHost}${this._extensionPath}`; }

  async ensureExtensionConnectionForMCPContext(clientInfo: ClientInfo, abortSignal: AbortSignal) {
    abortSignal.throwIfAborted();
    if (!this._extensionConnection)
      await rejectOnAbort(() => this._connectBrowser(clientInfo, abortSignal), abortSignal);
    const ready = rejectOnAbort(() => Promise.all([this._extensionConnected.promise, this._handler.ready()]), abortSignal);
    const versionHint = this._protocolVersion === 3
      ? ' If the connect page reports a protocol version mismatch, update the Playwright Extension or unset PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION.'
      : '';
    const [timeoutMs, msg] = this._token
      ? [30_000, EXTENSION_CONNECT_TIMEOUT_MESSAGE]
      : [EXTENSION_APPROVAL_TIMEOUT_MS, EXTENSION_APPROVAL_TIMEOUT_MESSAGE];
    await rejectAfterTimeout(ready, timeoutMs, `${msg}${versionHint}`);
  }

  private async _connectBrowser(clientInfo: ClientInfo, abortSignal: AbortSignal) {
    const url = new URL(this._connectPagePrefix);
    url.searchParams.set('client', JSON.stringify({ name: clientInfo.name, version: clientInfo.version }));
    url.searchParams.set('protocolVersion', this._protocolVersion.toString());
    if (this._browser.tabGroup === false)
      url.searchParams.set('tabGroup', 'false');
    if (this._browser.closeTabsOnDisconnect)
      url.searchParams.set('closeTabsOnDisconnect', 'true');
    if (this._token)
      url.searchParams.set('token', this._token);

    let executablePath = this._browser.executablePath;
    if (!executablePath) {
      const info = registry.findExecutable(this._browser.browserChannel);
      if (!info)
        throw new Error(`Unsupported channel: "${this._browser.browserChannel}"`);
      executablePath = info.executablePath();
      if (!executablePath)
        throw new Error(`"${this._browser.browserChannel}" executable not found. Make sure it is installed at a standard location.`);
    }

    const args: string[] = [];
    const { userDataDir, profileDirName } = this._browser;
    if (userDataDir) {
      args.push(`--user-data-dir=${userDataDir}`);
      const profileDirectory = profileDirName ?? await findPlaywrightExtensionProfile(userDataDir);
      if (profileDirName && !this._browser.executablePath && !await isExtensionInstalledInProfile(userDataDir, profileDirName))
        throw new Error(`Playwright Extension is not installed in profile "${profileDirName}" of ${userDataDir}. Install it in that profile or pass the directory name of a profile that has it.`);
      if (profileDirectory)
        args.push(`--profile-directory=${profileDirectory}`);
    }
    abortSignal.throwIfAborted();
    args.push(url.toString());

    const child = spawn(executablePath, args, { windowsHide: true, detached: true, shell: false, stdio: 'ignore' });
    this._launchedBrowser = child;
    await new Promise<void>((resolve, reject) => {
      let spawned = false;
      child.once('spawn', () => { spawned = true; resolve(); });
      child.on('error', error => {
        const msg = errorMessage(error);
        debugLogger(`Browser launch error: ${msg}`);
        if (!spawned)
          reject(new Error(`Failed to launch the browser for the Playwright extension (${executablePath}): ${msg}. Make sure the browser is installed, or pass a valid --executable-path.`));
        else
          this._failPendingExtensionConnection(`The browser launched for the Playwright extension (${executablePath}) failed: ${msg}`);
      });
      child.once('exit', (code, signal) => {
        if (this._launchedBrowser === child)
          this._launchedBrowser = undefined;
        if (code !== 0)
          this._failPendingExtensionConnection(`The browser launched for the Playwright extension (${executablePath}) exited ${signal ? `on signal ${signal}` : `with code ${code}`} before the extension connected.`);
      });
    });
  }

  private _failPendingExtensionConnection(reason: string): void {
    if (!this._extensionConnection)
      this._extensionConnected.reject(new Error(reason));
  }

  stop(): void {
    this.closeConnections('Server stopped');
    this._server.removeListener('upgrade', this._onUpgrade);
    this._wss.close();
    this._server.close();
  }

  closeConnections(reason: string) {
    closeSocket(this._playwrightConnection, reason);
    this._playwrightConnection = null;
    this._closeExtensionConnection(reason);
  }

  private _onConnection(ws: WebSocket, request: http.IncomingMessage): void {
    const { pathname } = new URL(`http://localhost${request.url}`);
    if (pathname === this._cdpPath)
      this._handlePlaywrightConnection(ws);
    else if (pathname === this._extensionPath)
      this._handleExtensionConnection(ws);
    else
      ws.close(4004, 'Invalid path');
  }

  private _handlePlaywrightConnection(ws: WebSocket): void {
    if (!this._extensionConnection || this._playwrightConnection) {
      ws.close(1000, !this._extensionConnection ? 'Extension not connected' : 'Another CDP client already connected');
      return;
    }
    const handler = this._handler;
    this._playwrightConnection = ws;
    handler.connectOverCDP(message => this._sendToPlaywright(message));
    ws.on('message', data => {
      void this._handlePlaywrightMessage(handler, data).catch(error => debugLogger(`Error while handling Playwright message\n${data.toString()}\n`, error));
    });
    ws.on('close', () => {
      if (this._playwrightConnection !== ws)
        return;
      this._playwrightConnection = null;
      this._closeExtensionConnection('Playwright client disconnected');
    });
    ws.on('error', error => debugLogger('Playwright WebSocket error:', error));
  }

  private _closeExtensionConnection(reason: string) {
    this._extensionConnection?.close(reason);
    this._failPendingExtensionConnection(reason);
    this._handler.onExtensionDisconnect(reason);
    this._resetExtensionConnection();
  }

  private _resetExtensionConnection() {
    this._extensionConnection = null;
    this._extensionConnected = Promise.withResolvers<void>();
    void this._extensionConnected.promise.catch(logUnhandledError);
    const requireConn = () => {
      if (!this._extensionConnection)
        throw new Error('Extension not connected');
      return this._extensionConnection;
    };
    this._handler = this._protocolVersion === 3
      ? new ExtensionProtocolV3(message => requireConn().sendRaw(message))
      : new ExtensionProtocolV2((method, params) => requireConn().send(method as keyof ExtensionCommandV2, params), this._connectPagePrefix);
  }

  private _handleExtensionConnection(ws: WebSocket): void {
    if (this._extensionConnection) {
      ws.close(1000, 'Another extension connection already established');
      return;
    }
    const handler = this._handler;
    const messages: ExtensionMessages = handler instanceof ExtensionProtocolV3
      ? { raw: message => handler.handleExtensionMessage(message) }
      : { event: (method, params) => handler.handleExtensionEvent(method, params) };
    const connection = new ExtensionConnection(ws, messages, reason => {
      if (this._extensionConnection !== connection)
        return;
      handler.onExtensionDisconnect(reason);
      closeSocket(this._playwrightConnection, `Extension disconnected: ${reason}`);
      this._playwrightConnection = null;
      this._resetExtensionConnection();
    });
    this._extensionConnection = connection;
    handler.onExtensionConnect();
    this._extensionConnected.resolve();
  }

  private async _handlePlaywrightMessage(handler: ExtensionProtocolHandler, data: websocket.RawData): Promise<void> {
    const message: { id: number; sessionId?: string; method: string; params?: any } = JSON.parse(data.toString());
    if (handler instanceof ExtensionProtocolV3) {
      handler.handlePlaywrightMessage(message);
      return;
    }
    const { id, sessionId, method, params } = message;
    try {
      const handled = await handler.handleCDPCommand(method, params, sessionId);
      const result = handled ? handled.result : await handler.forwardToExtension(method, params, sessionId);
      this._sendToPlaywright({ id, sessionId, result });
    } catch (error) {
      this._sendToPlaywright({ id, sessionId, error: { message: errorMessage(error) } });
    }
  }

  private _sendToPlaywright(message: CDPMessage): void {
    if (this._playwrightConnection?.readyState === WebSocket.OPEN)
      this._playwrightConnection.send(JSON.stringify(message));
  }
}

const pathExists = (filePath: string) => fs.access(filePath).then(() => true, () => false);
const readJson = (filePath: string): Promise<any> => fs.readFile(filePath, 'utf8').then(content => JSON.parse(content)).catch(() => undefined);

async function isExtensionInstalledInProfile(userDataDir: string, profile: string): Promise<boolean> {
  const profileDir = path.join(userDataDir, profile);
  const packedDirExists = await pathExists(path.join(profileDir, 'Extensions', protocol.EXTENSION_ID));
  let installed = false;
  for (const fileName of ['Preferences', 'Secure Preferences']) {
    const record = (await readJson(path.join(profileDir, fileName)))?.extensions?.settings?.[protocol.EXTENSION_ID];
    if (typeof record !== 'object' || record === null)
      continue;
    const { state, path: recordPath } = record as { state?: unknown; path?: unknown };
    if (state !== undefined && state !== 1)
      return false;
    if ((packedDirExists && state === 1) || (typeof recordPath === 'string' && path.isAbsolute(recordPath) && await pathExists(path.join(recordPath, 'manifest.json'))))
      installed = true;
  }
  return installed;
}

async function findPlaywrightExtensionProfile(userDataDir: string): Promise<string | undefined> {
  const order = (name: string) => name === 'Default' ? -1 : parseInt(name.slice('Profile '.length), 10);
  const entries = await fs.readdir(userDataDir, { withFileTypes: true }).catch(() => undefined);
  if (!entries)
    return;
  let profiles = entries
      .filter(entry => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
      .map(entry => entry.name)
      .sort((a, b) => order(a) - order(b));
  const lastUsed = (await readJson(path.join(userDataDir, 'Local State')))?.profile?.last_used;
  if (typeof lastUsed === 'string' && profiles.includes(lastUsed))
    profiles = [lastUsed, ...profiles.filter(profile => profile !== lastUsed)];
  for (const profile of profiles) {
    if (await isExtensionInstalledInProfile(userDataDir, profile))
      return profile;
  }
}

type ExtensionMessages =
  | { raw: (message: CDPMessage) => void }
  | { event: <M extends keyof ExtensionEventsV2>(method: M, params: ExtensionEventsV2[M]['params']) => void };

class ExtensionConnection {
  private readonly _callbacks = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; error: Error }>();
  private _lastId = 0;

  constructor(private readonly _ws: WebSocket, private readonly _messages: ExtensionMessages, onDisconnect: (reason: string) => void) {
    this._ws.on('message', data => this._onMessage(data));
    this._ws.on('close', (_code, reason) => { this._dispose(); onDisconnect(reason.toString()); });
    this._ws.on('error', () => this._dispose());
  }

  sendRaw(message: object): void {
    if (this._ws.readyState !== WebSocket.OPEN)
      throw new Error(`Unexpected WebSocket state: ${this._ws.readyState}`);
    this._ws.send(JSON.stringify(message));
  }

  send<M extends keyof ExtensionCommandV2>(method: M, params: ExtensionCommandV2[M]['params']): Promise<any> {
    const id = ++this._lastId;
    this.sendRaw({ id, method, params });
    const error = new Error(`Protocol error: ${method}`);
    return new Promise((resolve, reject) => this._callbacks.set(id, { resolve, reject, error }));
  }

  close(message: string) { closeSocket(this._ws, message); }

  private _onMessage(event: websocket.RawData) {
    try {
      const parsed = JSON.parse(event.toString());
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        throw new Error('non-object message');
      if ('raw' in this._messages) {
        this._messages.raw(parsed);
      } else if (parsed.id) {
        const callback = this._callbacks.get(parsed.id);
        if (!callback)
          return;
        this._callbacks.delete(parsed.id);
        if (parsed.error) {
          callback.error.message = parsed.error;
          callback.reject(callback.error);
        } else {
          callback.resolve(parsed.result);
        }
      } else {
        this._messages.event(parsed.method as keyof ExtensionEventsV2, parsed.params);
      }
    } catch {
      this._ws.close();
    }
  }

  private _dispose() {
    for (const callback of this._callbacks.values())
      callback.reject(new Error('WebSocket closed'));
    this._callbacks.clear();
  }
}
