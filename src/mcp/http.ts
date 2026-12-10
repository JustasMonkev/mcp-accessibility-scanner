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

import assert from 'node:assert';
import net from 'node:net';
import http from 'node:http';
import { domainToASCII } from 'node:url';
import crypto from 'node:crypto';

import { testDebug } from '../utils/log.js';

import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createMcpHandler, isInitializeRequest, isJSONRPCRequest, isLegacyRequest, STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from '@modelcontextprotocol/node';
import { ManualPromise } from './manualPromise.js';
import { isHttpUrl } from '../utils/url/httpUrl.js';
import * as mcpServer from './server.js';
import { printToStderr } from '../utils/terminal.js';

import type { NodeMcpRequestHandler } from '@modelcontextprotocol/node';
import type { ServerBackendFactory } from './server.js';

const allowedLoopbackHostnamePattern = /^127(?:\.\d{1,3}){3}$/;
const configuredHostnames = new WeakMap<http.Server, string>();

export async function startHttpServer(config: { host?: string, port?: number }, abortSignal?: AbortSignal): Promise<http.Server> {
  if (abortSignal?.aborted)
    throw new Error('Aborted');
  const host = config.host ?? 'localhost';
  const { port } = config;
  const httpServer = http.createServer();
  configuredHostnames.set(httpServer, normalizeHostname(host));
  decorateServer(httpServer);
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      httpServer.removeListener('error', onError);
      abortSignal?.removeEventListener('abort', onAbort);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      cleanup();
      httpServer.close();
      reject(new Error('Aborted'));
    };
    httpServer.on('error', onError);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    httpServer.listen(port, host, () => {
      cleanup();
      resolve();
    });
  });
  return httpServer;
}

export function httpAddressToString(address: string | net.AddressInfo | null): string {
  assert(address, 'Could not bind server socket');
  if (typeof address === 'string')
    return address;
  const resolvedPort = address.port;
  const resolvedHost = address.family === 'IPv4' ? address.address : `[${address.address}]`;
  return `http://${resolvedHost}:${resolvedPort}`;
}

export async function start(serverBackendFactory: ServerBackendFactory, options: { host?: string; port?: number; authToken?: string }) {
  if (options.port === undefined) {
    await mcpServer.connect(serverBackendFactory, new StdioServerTransport(), false);
    return;
  }

  const httpServer = await startHttpServer(options);
  try {
    await installHttpTransport(httpServer, serverBackendFactory, { authToken: options.authToken });
  } catch (error) {
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
    throw error;
  }
  const url = httpAddressToString(httpServer.address());

  const clientConfig: { url: string; headers?: { Authorization: string } } = {
    url: `${url}/mcp`
  };
  if (options.authToken !== undefined)
    clientConfig.headers = { Authorization: 'Bearer <YOUR_AUTH_TOKEN>' };
  const mcpConfig = { mcpServers: { [serverBackendFactory.nameInConfig]: clientConfig } };
  const message = [
    `Listening on ${url}`,
    options.authToken !== undefined ? 'Put this in your client config and replace <YOUR_AUTH_TOKEN> locally with your configured token:' : 'Put this in your client config:',
    JSON.stringify(mcpConfig, undefined, 2),
  ].join('\n');
  printToStderr(message);
}

export function validateAuthToken(token: string | undefined): void {
  if (token !== undefined && (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)))
    throw new Error('server.authToken must be a non-blank Bearer token without whitespace.');
}

/** @public */
export async function installHttpTransport(httpServer: http.Server, serverBackendFactory: ServerBackendFactory, options?: { authToken?: string }) {
  validateAuthToken(options?.authToken);
  const address = httpServer.address();
  if (options?.authToken !== undefined && (!address || typeof address !== 'object' ||
    !(allowedLoopbackHostnamePattern.test(address.address) || address.address === '::1' || address.address === '::ffff:127.0.0.1')))
    throw new Error('Bearer authentication requires a loopback HTTP listener. Use --host 127.0.0.1 behind a TLS reverse proxy for remote access.');
  const sessions = new SessionStore(serverBackendFactory);
  const authToken = options?.authToken;
  httpServer.on('request', (req, res) => {
    const validationError = validateRequestHeaders(httpServer, req) ?? validateAuthorization(req, authToken) ?? validateRequestRouting(req);
    if (validationError) {
      res.statusCode = validationError.statusCode;
      if (validationError.statusCode === 401) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.setHeader('Connection', 'close');
      }
      res.end(validationError.message);
      return;
    }
    void sessions.handleRequest(req, res).catch(error => {
      testDebug(error);
      sendInternalError(req, res);
    });
  });
}

function sendInternalError(req: http.IncomingMessage, res: http.ServerResponse, parsedBody?: unknown) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const error = { code: -32603, message: 'Internal server error' };
  const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  let responseBody: unknown = { jsonrpc: '2.0', error, id: null };
  if (parsedBody !== undefined) {
    const responses = messages.filter(isJSONRPCRequest).map(message => ({ jsonrpc: '2.0', error, id: message.id }));
    if (!responses.length)
      responseBody = undefined;
    else
      responseBody = Array.isArray(parsedBody) ? responses : responses[0];
  }
  res.statusCode = 500;
  if (!req.complete)
    res.setHeader('Connection', 'close');
  if (responseBody !== undefined)
    res.setHeader('Content-Type', 'application/json');
  res.end(responseBody === undefined ? undefined : JSON.stringify(responseBody));
}

function validateAuthorization(req: http.IncomingMessage, authToken: string | undefined): { statusCode: number, message: string } | undefined {
  if (!authToken)
    return;
  const header = req.headers.authorization;
  const provided = typeof header === 'string' ? /^Bearer +(.+)$/i.exec(header)?.[1] : undefined;
  if (provided === undefined)
    return { statusCode: 401, message: 'Unauthorized: missing Authorization: Bearer <token> header.' };
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(authToken);
  if (providedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(providedBuffer, expectedBuffer))
    return { statusCode: 401, message: 'Unauthorized: invalid token.' };
}

// A legacy Mcp-Session-Id session otherwise lives until DELETE or a failed
// heartbeat, and the heartbeat waits for both a tool call and the optional
// event stream: a client that initializes, lists tools and disappears would
// hold its backend forever. A session with no request in flight (an open event
// stream counts as one) expires after this long without activity.
/** @public */
export const legacySessionIdleTimeoutMs = 30 * 60 * 1000;

class SessionIdleExpiry {
  private _inFlight = 0;
  private _timer: NodeJS.Timeout | undefined;
  private _disposed = false;

  constructor(private readonly _expire: () => void) {}

  track(res: http.ServerResponse): void {
    if (this._disposed)
      return;
    ++this._inFlight;
    this._clearTimer();
    res.once('close', () => {
      if (--this._inFlight || this._disposed)
        return;
      this._timer = setTimeout(() => this._expire(), legacySessionIdleTimeoutMs);
      this._timer.unref();
    });
  }

  dispose(): void {
    this._disposed = true;
    this._clearTimer();
  }

  private _clearTimer(): void {
    clearTimeout(this._timer);
    this._timer = undefined;
  }
}

type StatefulSession = { transport: NodeStreamableHTTPServerTransport, eventStreamReady: ManualPromise, idleExpiry: SessionIdleExpiry };

class SessionStore {
  private readonly _sessions = new Map<string, StatefulSession>();
  private readonly _modernHandler: NodeMcpRequestHandler;

  constructor(private readonly _serverBackendFactory: ServerBackendFactory) {
    const handler = createMcpHandler(
        () => this._createStatelessServer(),
        { legacy: 'reject', onerror: error => testDebug(error) },
    );
    this._modernHandler = toNodeHandler(handler, { onerror: error => testDebug(error) });
  }

  private _createStatelessServer() {
    const backend = (this._serverBackendFactory.createStateless ?? this._serverBackendFactory.create)();
    return mcpServer.createServer(this._serverBackendFactory.name, this._serverBackendFactory.version, backend, false, this._serverBackendFactory);
  }

  async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId) {
      await this._handleSessionRequest(sessionId, req, res);
      return;
    }
    if (req.method === 'POST') {
      await this._handleSessionlessPost(req, res);
      return;
    }
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
  }

  private async _handleSessionRequest(sessionId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const session = this._sessions.get(sessionId);
    if (!session) {
      res.statusCode = 404;
      res.end('Session not found');
      return;
    }
    session.idleExpiry.track(res);
    if (req.method === 'GET' && req.headers.accept?.split(',').some(type => type.split(';')[0].trim().toLowerCase() === 'text/event-stream')) {
      const writeHead = res.writeHead.bind(res);
      const resolveOnEstablished = (...args: Parameters<http.ServerResponse['writeHead']>) => {
        if (args[0] === 200)
          session.eventStreamReady.resolve();
        return writeHead(...args);
      };
      res.writeHead = resolveOnEstablished as http.ServerResponse['writeHead'];
    }
    await session.transport.handleRequest(req, res);
  }

  private async _handleSessionlessPost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!hasJsonContentType(req)) {
      await this._handleStatelessRequest(req, res, undefined);
      return;
    }
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        const reusable = req.headers['content-length'] === undefined && await discardRequestBody(req, error.overflowBytes);
        if (res.destroyed)
          return;
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json');
        const responseBody = JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: `Request body exceeded maximum size of ${maxJsonBodyBytes} bytes` }, id: null });
        if (reusable) {
          res.end(responseBody);
          return;
        }
        res.setHeader('Connection', 'close');
        res.setHeader('Content-Length', Buffer.byteLength(responseBody));
        let closed = false;
        const closeResponse = (destroyRequest: boolean) => {
          if (closed)
            return;
          closed = true;
          clearTimeout(closeTimer);
          req.off('end', onRequestEnd);
          res.end();
          if (destroyRequest)
            req.destroy();
        };
        const onRequestEnd = () => closeResponse(false);
        const closeTimer = setTimeout(() => closeResponse(true), 1000);
        closeTimer.unref();
        req.once('end', onRequestEnd);
        res.once('close', () => {
          clearTimeout(closeTimer);
          req.off('end', onRequestEnd);
        });
        res.write(responseBody);
        req.resume();
        return;
      }
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: Invalid JSON' }, id: null }));
      return;
    }
    if (!(await isLegacyRequest(await toWebRequest(req, body), body))) {
      await this._modernHandler(req, res, body);
      return;
    }
    const messages = Array.isArray(body) ? body : [body];
    if (messages.some(message => isInitializeRequest(message)))
      await this._createSession(req, res, body);
    else
      await this._handleStatelessRequest(req, res, body);
  }

  private async _handleStatelessRequest(req: http.IncomingMessage, res: http.ServerResponse, parsedBody: unknown): Promise<void> {
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.once('close', () => void transport.close().catch(e => testDebug(e)));
    try {
      await this._createStatelessServer().connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      await transport.close().catch(e => testDebug(e));
      testDebug(error);
      sendInternalError(req, res, parsedBody);
    }
  }

  private async _createSession(req: http.IncomingMessage, res: http.ServerResponse, parsedBody: unknown): Promise<void> {
    const eventStreamReady = new ManualPromise();
    const idleExpiry = new SessionIdleExpiry(() => {
      testDebug(`expire idle http session: ${transport.sessionId}`);
      void transport.close().catch(e => testDebug(e));
    });
    idleExpiry.track(res);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: sessionId => {
        testDebug(`create http session: ${transport.sessionId}`);
        this._sessions.set(sessionId, { transport, eventStreamReady, idleExpiry });
      }
    });

    transport.onclose = () => {
      idleExpiry.dispose();
      if (!transport.sessionId)
        return;
      this._sessions.delete(transport.sessionId);
      testDebug(`delete http session: ${transport.sessionId}`);
    };

    try {
      await mcpServer.connect(this._serverBackendFactory, transport, true, eventStreamReady);
      await transport.handleRequest(req, res, parsedBody);
      if (!transport.sessionId) {
        idleExpiry.dispose();
        await transport.close();
      }
    } catch (error) {
      idleExpiry.dispose();
      await transport.close().catch(e => testDebug(e));
      testDebug(error);
      sendInternalError(req, res, parsedBody);
    }
  }
}

function hasJsonContentType(req: http.IncomingMessage): boolean {
  const contentType = req.headers['content-type'];
  if (!contentType)
    return false;
  return contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}

const maxJsonBodyBytes = STDIO_DEFAULT_MAX_BUFFER_SIZE;

class BodyTooLargeError extends Error {
  constructor(readonly overflowBytes = 0) {
    super(`Request body exceeded maximum size of ${maxJsonBodyBytes} bytes`);
  }
}

function discardRequestBody(req: http.IncomingMessage, discardedBytes: number): Promise<boolean> {
  if (req.destroyed || discardedBytes >= maxJsonBodyBytes)
    return Promise.resolve(false);
  if (req.readableEnded)
    return Promise.resolve(true);
  return new Promise(resolve => {
    const discardTimer = setTimeout(() => finish(false), 1000);
    discardTimer.unref();
    const finish = (reusable: boolean) => {
      clearTimeout(discardTimer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      if (!reusable)
        req.pause();
      resolve(reusable);
    };
    const onData = (chunk: Buffer) => {
      discardedBytes += chunk.length;
      if (discardedBytes >= maxJsonBodyBytes)
        finish(false);
    };
    const onEnd = () => finish(true);
    const onClose = () => finish(false);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('close', onClose);
    req.resume();
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  if (Number(req.headers['content-length']) > maxJsonBodyBytes)
    throw new BodyTooLargeError();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxJsonBodyBytes)
      throw new BodyTooLargeError(totalBytes - maxJsonBodyBytes);
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function decorateServer(server: net.Server) {
  const sockets = new Set<net.Socket>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  const close = server.close;
  server.close = (callback?: (err?: Error) => void) => {
    for (const socket of sockets)
      socket.destroy();
    sockets.clear();
    return close.call(server, callback);
  };
}

function validateRequestHeaders(httpServer: http.Server, req: http.IncomingMessage): { statusCode: number, message: string } | undefined {
  const allowedHosts = allowedHostnamesForServer(httpServer);
  const hostHeader = req.headers.host;
  const host = typeof hostHeader === 'string' ? parseAuthority(hostHeader) : undefined;
  if (!host) {
    testDebug('reject request with invalid host header: %o', hostHeader);
    return { statusCode: 400, message: 'Invalid Host header' };
  }
  if (!allowedHosts.has(host.hostname)) {
    testDebug('reject request for disallowed host %s; allowed hosts: %o', host.hostname, [...allowedHosts]);
    return { statusCode: 403, message: 'Forbidden Host header' };
  }

  const originHeader = req.headers.origin;
  if (!originHeader)
    return;

  const origin = parseOriginAuthority(originHeader);
  if (!origin) {
    testDebug('reject request with invalid origin header: %o', originHeader);
    return { statusCode: 400, message: 'Invalid Origin header' };
  }
  if (!allowedHosts.has(origin.hostname)) {
    testDebug('reject request for disallowed origin %s; allowed hosts: %o', origin.hostname, [...allowedHosts]);
    return { statusCode: 403, message: 'Forbidden Origin header' };
  }
  if (origin.scheme !== host.scheme) {
    testDebug('reject request with mismatched origin scheme %s for host scheme %s', origin.scheme, host.scheme);
    return { statusCode: 403, message: 'Forbidden Origin header' };
  }
  if (origin.authority !== host.authority) {
    testDebug('reject request with mismatched origin authority %s for host authority %s', origin.authority, host.authority);
    return { statusCode: 403, message: 'Forbidden Origin header' };
  }
}

function allowedHostnamesForServer(httpServer: http.Server): Set<string> {
  const allowed = new Set<string>(['localhost', '::1', '127.0.0.1']);
  const configuredHostname = configuredHostnames.get(httpServer);
  if (configuredHostname && !isWildcardAddress(configuredHostname))
    allowed.add(configuredHostname);
  const address = httpServer.address();
  if (!address || typeof address === 'string')
    return allowed;

  const boundAddress = normalizeHostname(address.address);
  if (boundAddress && !isWildcardAddress(boundAddress))
    allowed.add(boundAddress);
  return allowed;
}

function isWildcardAddress(hostname: string): boolean {
  return hostname === '0.0.0.0' || hostname === '::';
}

function validateRequestRouting(req: http.IncomingMessage): { statusCode: number, message: string } | undefined {
  const requestPath = parseRequestPath(req.url);
  if (!requestPath)
    return { statusCode: 400, message: 'Invalid request' };
  if (requestPath !== '/mcp')
    return { statusCode: 404, message: 'Not found' };
}

export function parseAuthority(authority: string): { hostname: string, authority: string, scheme: 'http' } | undefined {
  const parsed = parseOriginAuthority(`http://${authority}`);
  return parsed && { ...parsed, scheme: 'http' };
}

function parseOriginAuthority(origin: string): { hostname: string, authority: string, scheme: 'http' | 'https' } | undefined {
  try {
    const url = new URL(origin);
    if (!isHttpUrl(url))
      return;
    const hostname = normalizeHostname(url.hostname);
    const normalizedHost = hostname.includes(':') ? `[${hostname}]` : hostname;
    return {
      hostname,
      authority: url.port ? `${normalizedHost}:${url.port}` : normalizedHost,
      scheme: url.protocol === 'https:' ? 'https' : 'http',
    };
  } catch {
    return;
  }
}

function parseRequestPath(requestUrl: string | undefined): string | undefined {
  if (!requestUrl)
    return;
  try {
    return new URL(requestUrl, 'http://127.0.0.1').pathname;
  } catch {
    return;
  }
}

function normalizeHostname(hostname: string): string {
  const unbracketed = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const lowerCase = unbracketed.includes(':') ? unbracketed : domainToASCII(unbracketed);
  if (lowerCase.startsWith('::ffff:'))
    return lowerCase.slice('::ffff:'.length);
  if (allowedLoopbackHostnamePattern.test(lowerCase))
    return '127.0.0.1';
  if (lowerCase.endsWith('.localhost'))
    return 'localhost';
  return lowerCase;
}
