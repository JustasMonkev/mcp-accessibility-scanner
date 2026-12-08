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
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import debug from 'debug';
import coreBundle from 'playwright-core/lib/coreBundle';
import { WebSocket, WebSocketServer } from 'ws';
import { httpAddressToString, parseAuthority } from '../mcp/http.js';
import { logUnhandledError } from '../utils/log.js';
import { errorMessage } from '../utils/errors.js';
import { rejectAfterTimeout, rejectOnAbort } from '../utils/timeout.js';
import { isHttpUrl } from '../utils/httpUrl.js';
import { ManualPromise } from '../mcp/manualPromise.js';
import { ExtensionProtocolV2 } from './cdpRelayV2.js';
import { ExtensionProtocolV3 } from './cdpRelayV3.js';
import * as protocol from './protocol.js';

import type { Duplex } from 'node:stream';
import type websocket from 'ws';
import type { ClientInfo } from '../browserContextFactory.js';
import type { CDPMessage } from './cdpRelayV2.js';
import type { ExtensionCommandV2, ExtensionEventsV2 } from './protocol.js';

const { registry } = coreBundle.registry;

const debugLogger = debug('pw:mcp:relay');

type CDPCommand = {
  id: number;
  sessionId?: string;
  method: string;
  params?: any;
};

type CDPResponse = CDPMessage;

const LOOPBACK_HOSTNAMES = new Set(['localhost', '::1', '127.0.0.1']);
const EXTENSION_CONNECT_TIMEOUT_MESSAGE = 'Playwright extension did not connect within 30s after opening the connect page. Make sure the extension is installed in the selected Chrome profile and PLAYWRIGHT_MCP_EXTENSION_TOKEN matches its token.';
// Manual approval gets more time, but a missed approval must not hang the call forever; the next call retries.
const EXTENSION_APPROVAL_TIMEOUT_MS = 300_000;
const EXTENSION_APPROVAL_TIMEOUT_MESSAGE = 'Playwright extension connection was not approved within 5 minutes after opening the connect page. Retry the tool call and approve the connection in the browser, or set PLAYWRIGHT_MCP_EXTENSION_TOKEN to skip approval.';

function validateUpgradeRequest(request: http.IncomingMessage): { statusCode: number, message: string } | undefined {
  const hostHeader = request.headers.host;
  const host = typeof hostHeader === 'string' ? parseAuthority(hostHeader) : undefined;
  if (!host || !LOOPBACK_HOSTNAMES.has(host.hostname))
    return { statusCode: 403, message: 'Forbidden Host header' };

  const originHeader = request.headers.origin;
  if (originHeader === undefined)
    return;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return { statusCode: 400, message: 'Invalid Origin header' };
  }
  if (isHttpUrl(origin))
    return { statusCode: 403, message: 'Forbidden Origin header' };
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

type ExtensionTransportConnection = {
  close(message: string): void;
};

type ExtensionProtocolHandler = ExtensionProtocolV2 | ExtensionProtocolV3;

export class CDPRelayServer {
  private _server: http.Server;
  private _wsHost: string;
  private readonly _browser: ExtensionBrowserOptions;
  private readonly _protocolVersion: protocol.ProtocolVersion;
  private readonly _token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  private _cdpPath: string;
  private readonly _cdpToken = crypto.randomUUID();
  private _extensionPath: string;
  private _connectPagePrefix: string;
  private _wss: WebSocketServer;
  private _playwrightConnection: WebSocket | null = null;
  private _extensionConnection: ExtensionTransportConnection | null = null;
  private _handler!: ExtensionProtocolHandler;
  private _extensionConnectionPromise!: ManualPromise;
  private _launchedBrowser: ChildProcess | undefined;

  constructor(server: http.Server, browser: ExtensionBrowserOptions) {
    this._server = server;
    this._wsHost = httpAddressToString(server.address()).replace(/^http/, 'ws');
    this._browser = browser;
    this._protocolVersion = browser.protocolVersion !== undefined
      ? protocol.assertSupportedProtocolVersion(browser.protocolVersion)
      : (protocol.parseExtensionProtocolVersion(process.env.PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION) ?? protocol.VERSION);

    const uuid = crypto.randomUUID();
    this._cdpPath = `/cdp/${uuid}`;
    this._extensionPath = `/extension/${uuid}`;
    const connectPageUrl = new URL(`chrome-extension://${protocol.EXTENSION_ID}/connect.html`);
    connectPageUrl.searchParams.set('mcpRelayUrl', this.extensionEndpoint());
    this._connectPagePrefix = connectPageUrl.toString();

    this._resetExtensionConnection();
    this._wss = new WebSocketServer({ noServer: true });
    this._wss.on('connection', this._onConnection.bind(this));
    this._server.on('upgrade', this._onUpgrade);
  }

  private _onUpgrade = (request: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    const rejection = validateUpgradeRequest(request) ?? this._validateCdpToken(request);
    if (rejection) {
      debugLogger(`Rejecting upgrade: ${rejection.message}`);
      socket.write(`HTTP/1.1 ${rejection.statusCode} ${rejection.message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    this._wss.handleUpgrade(request, socket, head, ws => this._wss.emit('connection', ws, request));
  };

  private _validateCdpToken(request: http.IncomingMessage): { statusCode: number, message: string } | undefined {
    const url = new URL(`http://localhost${request.url}`);
    if (url.pathname !== this._cdpPath)
      return;
    const provided = Buffer.from(url.searchParams.get('token') ?? '');
    const expectedBuffer = Buffer.from(this._cdpToken);
    if (provided.length !== expectedBuffer.length || !timingSafeEqual(provided, expectedBuffer))
      return { statusCode: 401, message: 'Unauthorized' };
  }

  cdpEndpoint() {
    return `${this._wsHost}${this._cdpPath}?token=${this._cdpToken}`;
  }

  extensionEndpoint() {
    return `${this._wsHost}${this._extensionPath}`;
  }

  async ensureExtensionConnectionForMCPContext(clientInfo: ClientInfo, abortSignal: AbortSignal) {
    debugLogger('Ensuring extension connection for MCP context');
    abortSignal.throwIfAborted();
    if (!this._extensionConnection)
      await rejectOnAbort(() => this._connectBrowser(clientInfo, abortSignal), abortSignal);
    debugLogger('Waiting for incoming extension connection');
    const ready = rejectOnAbort(() => Promise.all([this._extensionConnectionPromise, this._handler.ready()]), abortSignal);
    const versionHint = this._protocolVersion === 3
      ? ' If the connect page reports a protocol version mismatch, update the Playwright Extension or unset PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION.'
      : '';
    await (this._token
      ? rejectAfterTimeout(ready, 30_000, `${EXTENSION_CONNECT_TIMEOUT_MESSAGE}${versionHint}`)
      : rejectAfterTimeout(ready, EXTENSION_APPROVAL_TIMEOUT_MS, `${EXTENSION_APPROVAL_TIMEOUT_MESSAGE}${versionHint}`));
    debugLogger('Extension connection established');
  }

  private async _connectBrowser(clientInfo: ClientInfo, abortSignal: AbortSignal) {
    const url = new URL(this._connectPagePrefix);
    const client = {
      name: clientInfo.name,
      version: clientInfo.version,
    };
    url.searchParams.set('client', JSON.stringify(client));
    url.searchParams.set('protocolVersion', this._protocolVersion.toString());
    if (this._browser.tabGroup === false)
      url.searchParams.set('tabGroup', 'false');
    if (this._browser.closeTabsOnDisconnect)
      url.searchParams.set('closeTabsOnDisconnect', 'true');
    if (this._token)
      url.searchParams.set('token', this._token);
    const href = url.toString();

    let executablePath = this._browser.executablePath;
    if (!executablePath) {
      const executableInfo = registry.findExecutable(this._browser.browserChannel);
      if (!executableInfo)
        throw new Error(`Unsupported channel: "${this._browser.browserChannel}"`);
      executablePath = executableInfo.executablePath();
      if (!executablePath)
        throw new Error(`"${this._browser.browserChannel}" executable not found. Make sure it is installed at a standard location.`);
    }

    const args: string[] = [];
    if (this._browser.userDataDir) {
      args.push(`--user-data-dir=${this._browser.userDataDir}`);
      const profileDirectory = this._browser.profileDirName ?? await findPlaywrightExtensionProfile(this._browser.userDataDir);
      if (this._browser.profileDirName && !this._browser.executablePath && !await isExtensionInstalledInProfile(this._browser.userDataDir, this._browser.profileDirName))
        throw new Error(`Playwright Extension is not installed in profile "${this._browser.profileDirName}" of ${this._browser.userDataDir}. Install it in that profile or pass the directory name of a profile that has it.`);
      if (profileDirectory)
        args.push(`--profile-directory=${profileDirectory}`);
    }
    abortSignal.throwIfAborted();
    args.push(href);

    const child = spawn(executablePath, args, {
      windowsHide: true,
      detached: true,
      shell: false,
      stdio: 'ignore',
    });
    this._launchedBrowser = child;
    await this._waitForLaunch(child, executablePath);
  }

  private _waitForLaunch(child: ChildProcess, executablePath: string): Promise<void> {
    // The listeners stay attached for the child's lifetime: an 'error' event
    // without a listener would terminate the server.
    return new Promise<void>((resolve, reject) => {
      let spawned = false;
      child.once('spawn', () => {
        spawned = true;
        resolve();
      });
      child.on('error', error => {
        debugLogger(`Browser launch error: ${errorMessage(error)}`);
        if (!spawned) {
          reject(new Error(`Failed to launch the browser for the Playwright extension (${executablePath}): ${errorMessage(error)}. Make sure the browser is installed, or pass a valid --executable-path.`));
          return;
        }
        this._failPendingExtensionConnection(`The browser launched for the Playwright extension (${executablePath}) failed: ${errorMessage(error)}`);
      });
      child.once('exit', (code, signal) => {
        if (this._launchedBrowser === child)
          this._launchedBrowser = undefined;
        // A browser that forwards the connect page to an already-running
        // instance exits cleanly; only an unsuccessful exit is a failure.
        if (code !== 0)
          this._failPendingExtensionConnection(`The browser launched for the Playwright extension (${executablePath}) exited ${signal ? `on signal ${signal}` : `with code ${code}`} before the extension connected.`);
      });
    });
  }

  private _failPendingExtensionConnection(reason: string): void {
    if (!this._extensionConnection && !this._extensionConnectionPromise.isDone())
      this._extensionConnectionPromise.reject(new Error(reason));
  }

  stop(): void {
    this.closeConnections('Server stopped');
    this._server.removeListener('upgrade', this._onUpgrade);
    this._wss.close();
    this._server.close();
  }

  closeConnections(reason: string) {
    this._closePlaywrightConnection(reason);
    this._closeExtensionConnection(reason);
  }

  private _onConnection(ws: WebSocket, request: http.IncomingMessage): void {
    const url = new URL(`http://localhost${request.url}`);
    debugLogger(`New connection to ${url.pathname}`);
    if (url.pathname === this._cdpPath) {
      this._handlePlaywrightConnection(ws);
    } else if (url.pathname === this._extensionPath) {
      this._handleExtensionConnection(ws);
    } else {
      debugLogger(`Invalid path: ${url.pathname}`);
      ws.close(4004, 'Invalid path');
    }
  }

  private _handlePlaywrightConnection(ws: WebSocket): void {
    if (!this._extensionConnection) {
      debugLogger('Rejecting Playwright connection: extension not connected');
      ws.close(1000, 'Extension not connected');
      return;
    }
    if (this._playwrightConnection) {
      debugLogger('Rejecting second Playwright connection');
      ws.close(1000, 'Another CDP client already connected');
      return;
    }
    const handler = this._handler;
    this._playwrightConnection = ws;
    handler.connectOverCDP(message => this._sendToPlaywright(message));
    ws.on('message', data => {
      void this._handlePlaywrightMessage(handler, data).catch(error => {
        debugLogger(`Error while handling Playwright message\n${data.toString()}\n`, error);
      });
    });
    ws.on('close', () => {
      if (this._playwrightConnection !== ws)
        return;
      this._playwrightConnection = null;
      this._closeExtensionConnection('Playwright client disconnected');
      debugLogger('Playwright WebSocket closed');
    });
    ws.on('error', error => {
      debugLogger('Playwright WebSocket error:', error);
    });
    debugLogger('Playwright MCP connected');
  }

  private _closeExtensionConnection(reason: string) {
    this._extensionConnection?.close(reason);
    if (!this._extensionConnectionPromise.isDone())
      this._extensionConnectionPromise.reject(new Error(reason));
    this._handler.onExtensionDisconnect(reason);
    this._resetExtensionConnection();
  }

  private _resetExtensionConnection() {
    this._extensionConnection = null;
    this._extensionConnectionPromise = new ManualPromise();
    void this._extensionConnectionPromise.catch(logUnhandledError);
    if (this._protocolVersion === 3) {
      this._handler = new ExtensionProtocolV3(message => {
        if (!(this._extensionConnection instanceof CDPExtensionConnection))
          throw new Error('Extension not connected');
        this._extensionConnection.send(message);
      });
      return;
    }
    this._handler = new ExtensionProtocolV2((method, params) => {
      if (!(this._extensionConnection instanceof ExtensionConnection))
        throw new Error('Extension not connected');
      return this._extensionConnection.send(method as keyof ExtensionCommandV2, params);
    }, this._connectPagePrefix);
  }

  private _closePlaywrightConnection(reason: string) {
    if (this._playwrightConnection?.readyState === WebSocket.OPEN)
      this._playwrightConnection.close(1000, fitCloseReason(reason));
    this._playwrightConnection = null;
  }

  private _handleExtensionConnection(ws: WebSocket): void {
    if (this._extensionConnection) {
      ws.close(1000, 'Another extension connection already established');
      return;
    }
    const handler = this._handler;
    if (handler instanceof ExtensionProtocolV3) {
      const connection = new CDPExtensionConnection(ws);
      this._extensionConnection = connection;
      connection.onclose = reason => {
        if (this._extensionConnection !== connection)
          return;
        debugLogger('Extension WebSocket closed:', reason);
        handler.onExtensionDisconnect(reason);
        this._closePlaywrightConnection(`Extension disconnected: ${reason}`);
        this._resetExtensionConnection();
      };
      connection.onmessage = message => handler.handleExtensionMessage(message);
      handler.onExtensionConnect();
      this._extensionConnectionPromise.resolve();
      return;
    }
    const connection = new ExtensionConnection(ws);
    this._extensionConnection = connection;
    connection.onclose = reason => {
      if (this._extensionConnection !== connection)
        return;
      debugLogger('Extension WebSocket closed:', reason);
      handler.onExtensionDisconnect(reason);
      this._closePlaywrightConnection(`Extension disconnected: ${reason}`);
      this._resetExtensionConnection();
    };
    connection.onmessage = (method, params) => handler.handleExtensionEvent(method, params);
    this._extensionConnectionPromise.resolve();
  }

  private async _handlePlaywrightMessage(handler: ExtensionProtocolHandler, data: websocket.RawData): Promise<void> {
    const message: CDPCommand = JSON.parse(data.toString());
    debugLogger('← Playwright:', `${message.method} (id=${message.id})`);
    if (handler instanceof ExtensionProtocolV3) {
      handler.handlePlaywrightMessage(message);
      return;
    }
    const { id, sessionId, method, params } = message;
    try {
      const handled = await handler.handleCDPCommand(method, params, sessionId);
      const result = handled ? handled.result : await handler.forwardToExtension(method, params, sessionId);
      this._sendToPlaywright({ id, sessionId, result });
    } catch (e) {
      debugLogger('Error in the extension:', e);
      this._sendToPlaywright({
        id,
        sessionId,
        error: { message: errorMessage(e) }
      });
    }
  }

  private _sendToPlaywright(message: CDPResponse): void {
    debugLogger('→ Playwright:', `${message.method ?? `response(id=${message.id})`}`);
    if (this._playwrightConnection?.readyState === WebSocket.OPEN)
      this._playwrightConnection.send(JSON.stringify(message));
  }
}

async function isExtensionInstalledInProfile(userDataDir: string, profile: string): Promise<boolean> {
  const profileDir = path.join(userDataDir, profile);
  const packedDirectoryExists = await pathExists(path.join(profileDir, 'Extensions', protocol.EXTENSION_ID));
  let installed = false;
  for (const fileName of ['Preferences', 'Secure Preferences']) {
    let prefs: { extensions?: { settings?: Record<string, unknown> } };
    try {
      prefs = JSON.parse(await fs.readFile(path.join(profileDir, fileName), 'utf8'));
    } catch {
      continue;
    }
    const record = prefs?.extensions?.settings?.[protocol.EXTENSION_ID];
    if (typeof record !== 'object' || record === null)
      continue;
    const state = 'state' in record ? record.state : undefined;
    if (state !== undefined && state !== 1)
      return false;
    if (packedDirectoryExists && state === 1)
      installed = true;
    const recordPath = 'path' in record ? record.path : undefined;
    if (typeof recordPath === 'string' && path.isAbsolute(recordPath) && await pathExists(path.join(recordPath, 'manifest.json')))
      installed = true;
  }
  return installed;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function profileOrder(profileDirName: string): number {
  return profileDirName === 'Default' ? -1 : parseInt(profileDirName.slice('Profile '.length), 10);
}

async function findPlaywrightExtensionProfile(userDataDir: string): Promise<string | undefined> {
  let profiles: string[];
  try {
    profiles = (await fs.readdir(userDataDir, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name)))
        .map(entry => entry.name)
        .sort((a, b) => profileOrder(a) - profileOrder(b));
  } catch {
    return;
  }

  try {
    const localState = JSON.parse(await fs.readFile(path.join(userDataDir, 'Local State'), 'utf8'));
    const lastUsed = localState?.profile?.last_used;
    if (typeof lastUsed === 'string' && profiles.includes(lastUsed))
      profiles = [lastUsed, ...profiles.filter(profile => profile !== lastUsed)];
  } catch {}

  for (const profile of profiles) {
    if (await isExtensionInstalledInProfile(userDataDir, profile))
      return profile;
  }
}

type ExtensionResponse = {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: string;
};

class ExtensionConnection {
  private readonly _ws: WebSocket;
  private readonly _callbacks = new Map<number, { resolve: (o: any) => void, reject: (e: Error) => void, error: Error }>();
  private _lastId = 0;

  onmessage?: <M extends keyof ExtensionEventsV2>(method: M, params: ExtensionEventsV2[M]['params']) => void;
  onclose?: (reason: string) => void;

  constructor(ws: WebSocket) {
    this._ws = ws;
    this._ws.on('message', this._onMessage.bind(this));
    this._ws.on('close', this._onClose.bind(this));
    this._ws.on('error', this._onError.bind(this));
  }

  async send<M extends keyof ExtensionCommandV2>(method: M, params: ExtensionCommandV2[M]['params']): Promise<any> {
    if (this._ws.readyState !== WebSocket.OPEN)
      throw new Error(`Unexpected WebSocket state: ${this._ws.readyState}`);
    const id = ++this._lastId;
    this._ws.send(JSON.stringify({ id, method, params }));
    const error = new Error(`Protocol error: ${method}`);
    return new Promise((resolve, reject) => {
      this._callbacks.set(id, { resolve, reject, error });
    });
  }

  close(message: string) {
    debugLogger('closing extension connection:', message);
    if (this._ws.readyState === WebSocket.OPEN)
      this._ws.close(1000, fitCloseReason(message));
  }

  private _onMessage(event: websocket.RawData) {
    const eventData = event.toString();
    let parsedJson;
    try {
      parsedJson = JSON.parse(eventData);
    } catch (e) {
      debugLogger(`<closing ws> Closing websocket due to malformed JSON. eventData=${eventData} e=${errorMessage(e)}`);
      this._ws.close();
      return;
    }
    try {
      this._handleParsedMessage(parsedJson);
    } catch (e) {
      debugLogger(`<closing ws> Closing websocket due to failed onmessage callback. eventData=${eventData} e=${errorMessage(e)}`);
      this._ws.close();
    }
  }

  private _handleParsedMessage(object: ExtensionResponse) {
    const callback = object.id ? this._callbacks.get(object.id) : undefined;
    if (object.id && callback) {
      this._callbacks.delete(object.id);
      if (object.error) {
        const error = callback.error;
        error.message = object.error;
        callback.reject(error);
      } else {
        callback.resolve(object.result);
      }
    } else if (object.id) {
      debugLogger('← Extension: unexpected response', object);
    } else {
      this.onmessage?.(object.method as keyof ExtensionEventsV2, object.params);
    }
  }

  // The `ws` library emits 'close' with (code, reason), not a DOM CloseEvent.
  private _onClose(code: number, reason: Buffer) {
    const message = reason.toString();
    debugLogger(`<ws closed> code=${code} reason=${message}`);
    this._dispose();
    this.onclose?.(message);
  }

  private _onError(event: websocket.ErrorEvent) {
    debugLogger(`<ws error> message=${event.message} type=${event.type} target=${event.target}`);
    this._dispose();
  }

  private _dispose() {
    for (const callback of this._callbacks.values())
      callback.reject(new Error('WebSocket closed'));
    this._callbacks.clear();
  }
}

class CDPExtensionConnection {
  private readonly _ws: WebSocket;

  onmessage?: (message: CDPMessage) => void;
  onclose?: (reason: string) => void;

  constructor(ws: WebSocket) {
    this._ws = ws;
    this._ws.on('message', this._onMessage.bind(this));
    this._ws.on('close', this._onClose.bind(this));
    this._ws.on('error', this._onError.bind(this));
  }

  send(message: CDPMessage): void {
    if (this._ws.readyState !== WebSocket.OPEN)
      throw new Error(`Unexpected WebSocket state: ${this._ws.readyState}`);
    this._ws.send(JSON.stringify(message));
  }

  close(message: string): void {
    debugLogger('closing extension connection:', message);
    if (this._ws.readyState === WebSocket.OPEN)
      this._ws.close(1000, fitCloseReason(message));
  }

  private _onMessage(event: websocket.RawData): void {
    const eventData = event.toString();
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(eventData);
    } catch (e) {
      debugLogger(`<closing ws> Closing websocket due to malformed JSON. eventData=${eventData} e=${errorMessage(e)}`);
      this._ws.close();
      return;
    }
    if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
      debugLogger(`<closing ws> Closing websocket due to non-object CDP message. eventData=${eventData}`);
      this._ws.close();
      return;
    }
    try {
      this.onmessage?.(parsedJson);
    } catch (e) {
      debugLogger(`<closing ws> Closing websocket due to failed onmessage callback. eventData=${eventData} e=${errorMessage(e)}`);
      this._ws.close();
    }
  }

  // The `ws` library emits 'close' with (code, reason), not a DOM CloseEvent.
  private _onClose(code: number, reason: Buffer): void {
    const message = reason.toString();
    debugLogger(`<ws closed> code=${code} reason=${message}`);
    this.onclose?.(message);
  }

  private _onError(event: websocket.ErrorEvent): void {
    debugLogger(`<ws error> message=${event.message} type=${event.type} target=${event.target}`);
  }
}

// A WebSocket close reason may be at most 123 UTF-8 bytes; ws throws on longer ones.
function fitCloseReason(reason: string): string {
  let fitted = '';
  let bytes = 0;
  for (const char of reason) {
    bytes += Buffer.byteLength(char);
    if (bytes > 123)
      break;
    fitted += char;
  }
  return fitted;
}
