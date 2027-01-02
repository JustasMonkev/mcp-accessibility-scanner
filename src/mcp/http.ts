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
import dns from 'node:dns';
import { once } from 'node:events';
import net from 'node:net';
import http from 'node:http';
import { domainToASCII } from 'node:url';

import { testDebug } from '@/utils/log';
import { timingSafeTokenEqual, validateAuthToken } from '@/utils/authToken';

import { createMcpHandler, isInitializeRequest, isJSONRPCRequest, isLegacyRequest, STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from '@modelcontextprotocol/node';
import * as mcpServer from '@/mcp/server';

import type { NodeMcpRequestHandler } from '@modelcontextprotocol/node';
import type { ServerBackendFactory } from '@/mcp/server';

const allowedLoopbackHostnamePattern = /^127(?:\.\d{1,3}){3}$/;
const configuredHostnames = new WeakMap<http.Server, string>();
const maxJsonBodyBytes = STDIO_DEFAULT_MAX_BUFFER_SIZE;
/** @public */
export const legacySessionIdleTimeoutMs = 30 * 60 * 1000;

export async function startHttpServer(config: { host?: string, port?: number }, abortSignal?: AbortSignal): Promise<http.Server> {
  if (abortSignal?.aborted)
    throw new Error('Aborted');
  const host = config.host ?? 'localhost';
  const httpServer = http.createServer();
  configuredHostnames.set(httpServer, normalizeHostname(host));
  const sockets = new Set<net.Socket>();
  httpServer.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const close = httpServer.close;
  httpServer.close = (callback?: (err?: Error) => void) => {
    sockets.forEach(socket => socket.destroy());
    sockets.clear();
    return close.call(httpServer, callback);
  };
  try {
    const listening = once(httpServer, 'listening', { signal: abortSignal });
    // Resolve the name here, as Node's listen() does. Bun's listen() rejects Unicode hostnames.
    dns.lookup(domainToASCII(host) || host, (error, address) => {
      if (abortSignal?.aborted)
        return;
      if (error)
        httpServer.emit('error', error);
      else
        httpServer.listen(config.port, address);
    });
    await listening;
  } catch (error) {
    if (!abortSignal?.aborted || !(error instanceof Error) || error.name !== 'AbortError')
      throw error;
    httpServer.close();
    throw new Error('Aborted', { cause: error });
  }
  return httpServer;
}

export function httpAddressToString(address: string | net.AddressInfo | null): string {
  assert(address, 'Could not bind server socket');
  return typeof address === 'string' ? address : `http://${address.family === 'IPv4' ? address.address : `[${address.address}]`}:${address.port}`;
}

export async function installHttpTransport(httpServer: http.Server, serverBackendFactory: ServerBackendFactory, options?: { authToken?: string }) {
  const authToken = options?.authToken;
  validateAuthToken(authToken);
  const address = httpServer.address();
  const normalizedAddress = address && typeof address === 'object' ? normalizeHostname(address.address) : undefined;
  if (authToken !== undefined && normalizedAddress !== '127.0.0.1' && normalizedAddress !== '::1')
    throw new Error('Bearer authentication requires a loopback HTTP listener. Use --host 127.0.0.1 behind a TLS reverse proxy for remote access.');
  const sessions = new SessionStore(serverBackendFactory);
  httpServer.on('request', (req, res) => {
    const error = validateRequest(httpServer, req, authToken);
    if (error) {
      res.statusCode = error.statusCode;
      if (error.statusCode === 401)
        res.setHeader('WWW-Authenticate', 'Bearer').setHeader('Connection', 'close');
      return void res.end(error.message);
    }
    void sessions.handleRequest(req, res).catch(err => { testDebug(err); sendInternalError(req, res); });
  });
}

const jsonRpcError = (code: number, message: string, id: unknown = null) => ({ jsonrpc: '2.0', error: { code, message }, id });

function sendJsonRpcError(res: http.ServerResponse, statusCode: number, code: number, message: string) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json').end(JSON.stringify(jsonRpcError(code, message)));
}

async function sendBodyTooLarge(req: http.IncomingMessage, res: http.ServerResponse, error: BodyTooLargeError) {
  const reusable = req.headers['content-length'] === undefined && await discardRequestBody(req, error.overflowBytes);
  if (res.destroyed)
    return;
  const responseBody = JSON.stringify(jsonRpcError(-32600, error.message));
  res.statusCode = 413;
  res.setHeader('Content-Type', 'application/json');
  if (reusable)
    return void res.end(responseBody);
  res.setHeader('Connection', 'close').setHeader('Content-Length', Buffer.byteLength(responseBody));
  let closed = false;
  const cleanup = () => { clearTimeout(closeTimer); req.off('end', onRequestEnd); };
  const closeResponse = (destroyRequest: boolean) => {
    if (closed)
      return;
    closed = true;
    cleanup();
    res.end();
    if (destroyRequest)
      req.destroy();
  };
  const onRequestEnd = () => closeResponse(false);
  const closeTimer = setTimeout(() => closeResponse(true), 1000).unref();
  req.once('end', onRequestEnd).resume();
  res.once('close', cleanup).write(responseBody);
}

function sendInternalError(req: http.IncomingMessage, res: http.ServerResponse, parsedBody?: unknown) {
  if (res.headersSent)
    return void res.destroy();
  let responseBody: unknown = jsonRpcError(-32603, 'Internal server error');
  if (parsedBody !== undefined) {
    const responses = (Array.isArray(parsedBody) ? parsedBody : [parsedBody]).filter(isJSONRPCRequest).map(request => jsonRpcError(-32603, 'Internal server error', request.id));
    responseBody = Array.isArray(parsedBody) ? responses : responses[0];
    if (!responses.length)
      responseBody = undefined;
  }
  res.statusCode = 500;
  if (!req.complete)
    res.setHeader('Connection', 'close');
  if (responseBody !== undefined)
    res.setHeader('Content-Type', 'application/json');
  res.end(responseBody === undefined ? undefined : JSON.stringify(responseBody));
}

function createIdleExpiry(expire: () => void) {
  let inFlight = 0;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  const clear = () => { clearTimeout(timer); timer = undefined; };
  return {
    track(res: http.ServerResponse) {
      if (disposed)
        return;
      ++inFlight;
      clear();
      res.once('close', () => {
        if (!--inFlight && !disposed)
          timer = setTimeout(expire, legacySessionIdleTimeoutMs).unref();
      });
    },
    dispose() { disposed = true; clear(); },
  };
}

type StatefulSession = { transport: NodeStreamableHTTPServerTransport, eventStreamReady: () => void, idleExpiry: ReturnType<typeof createIdleExpiry> };

class SessionStore {
  private readonly _sessions = new Map<string, StatefulSession>();
  private readonly _modernHandler: NodeMcpRequestHandler;

  constructor(private readonly _factory: ServerBackendFactory) {
    const onerror = (error: unknown) => testDebug(error);
    this._modernHandler = toNodeHandler(createMcpHandler(() => this._createStatelessServer(), { legacy: 'reject', onerror }), { onerror });
  }

  private _createStatelessServer() {
    const backend = (this._factory.createStateless ?? this._factory.create)();
    return mcpServer.createServer(this._factory.name, this._factory.version, backend, false, this._factory);
  }

  async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId)
      return await this._handleSessionRequest(sessionId, req, res);
    if (req.method !== 'POST')
      return sendJsonRpcError(res, 405, -32000, 'Method not allowed.');
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return await this._handleStatelessRequest(req, res, undefined);
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError)
        return await sendBodyTooLarge(req, res, error);
      return sendJsonRpcError(res, 400, -32700, 'Parse error: Invalid JSON');
    }
    if (!(await isLegacyRequest(await toWebRequest(req, body), body)))
      return await this._modernHandler(req, res, body);
    const messages = Array.isArray(body) ? body : [body];
    await (messages.some(isInitializeRequest) ? this._createSession(req, res, body) : this._handleStatelessRequest(req, res, body));
  }

  private async _handleSessionRequest(sessionId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const session = this._sessions.get(sessionId);
    if (!session) {
      res.statusCode = 404;
      return void res.end('Session not found');
    }
    session.idleExpiry.track(res);
    if (req.method === 'GET' && req.headers.accept?.split(',').some(type => type.split(';')[0].trim().toLowerCase() === 'text/event-stream')) {
      const writeHead = res.writeHead.bind(res);
      res.writeHead = ((...args: Parameters<http.ServerResponse['writeHead']>) => {
        if (args[0] === 200)
          session.eventStreamReady();
        return writeHead(...args);
      }) as http.ServerResponse['writeHead'];
    }
    await session.transport.handleRequest(req, res);
  }

  private async _runTransport(transport: NodeStreamableHTTPServerTransport, req: http.IncomingMessage, res: http.ServerResponse, parsedBody: unknown, run: () => Promise<void>) {
    try {
      await run();
    } catch (error) {
      await transport.close().catch(testDebug);
      testDebug(error);
      sendInternalError(req, res, parsedBody);
    }
  }

  private async _handleStatelessRequest(req: http.IncomingMessage, res: http.ServerResponse, parsedBody: unknown): Promise<void> {
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.once('close', () => void transport.close().catch(testDebug));
    await this._runTransport(transport, req, res, parsedBody, async () => {
      await this._createStatelessServer().connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    });
  }

  private async _createSession(req: http.IncomingMessage, res: http.ServerResponse, parsedBody: unknown): Promise<void> {
    const { promise: heartbeatReady, resolve: eventStreamReady } = Promise.withResolvers<void>();
    const idleExpiry = createIdleExpiry(() => {
      testDebug(`expire idle http session: ${transport.sessionId}`);
      void transport.close().catch(testDebug);
    });
    idleExpiry.track(res);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: sessionId => {
        testDebug(`create http session: ${transport.sessionId}`);
        this._sessions.set(sessionId, { transport, eventStreamReady, idleExpiry });
      },
    });
    transport.onclose = () => {
      idleExpiry.dispose();
      if (transport.sessionId) {
        this._sessions.delete(transport.sessionId);
        testDebug(`delete http session: ${transport.sessionId}`);
      }
    };
    await this._runTransport(transport, req, res, parsedBody, async () => {
      await mcpServer.connect(this._factory, transport, true, heartbeatReady);
      await transport.handleRequest(req, res, parsedBody);
      if (!transport.sessionId)
        await transport.close();
    });
  }
}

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
    const finish = (reusable: boolean) => {
      clearTimeout(discardTimer);
      req.off('data', onData).off('end', onEnd).off('close', onClose);
      !reusable && req.pause();
      resolve(reusable);
    };
    const onData = (chunk: Buffer) => { (discardedBytes += chunk.length) >= maxJsonBodyBytes && finish(false); };
    const onEnd = () => finish(true);
    const onClose = () => finish(false);
    const discardTimer = setTimeout(() => finish(false), 1000).unref();
    req.on('data', onData).once('end', onEnd).once('close', onClose).resume();
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  if (Number(req.headers['content-length']) > maxJsonBodyBytes)
    throw new BodyTooLargeError();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((totalBytes += buffer.length) > maxJsonBodyBytes)
      throw new BodyTooLargeError(totalBytes - maxJsonBodyBytes);
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function validateRequest(httpServer: http.Server, req: http.IncomingMessage, authToken: string | undefined): { statusCode: number, message: string } | undefined {
  const reject = (statusCode: number, message: string, dbg?: string, ...args: unknown[]) => {
    if (dbg)
      testDebug(dbg, ...args);
    return { statusCode, message };
  };
  const allowedHosts = new Set<string>(['localhost', '::1', '127.0.0.1']);
  const address = httpServer.address();
  for (const host of [configuredHostnames.get(httpServer), address && typeof address !== 'string' ? normalizeHostname(address.address) : undefined]) {
    if (host && host !== '0.0.0.0' && host !== '::')
      allowedHosts.add(host);
  }
  const hostHeader = req.headers.host;
  const host = typeof hostHeader === 'string' ? parseAuthority(hostHeader) : undefined;
  if (!host)
    return reject(400, 'Invalid Host header', 'reject request with invalid host header: %o', hostHeader);
  if (!allowedHosts.has(host.hostname))
    return reject(403, 'Forbidden Host header', 'reject request for disallowed host %s; allowed hosts: %O', host.hostname, [...allowedHosts]);
  if (req.headers.origin !== undefined) {
    const origin = parseOriginAuthority(req.headers.origin);
    if (!origin)
      return reject(400, 'Invalid Origin header', 'reject request with invalid origin header: %o', req.headers.origin);
    if (!allowedHosts.has(origin.hostname) || origin.scheme !== host.scheme || origin.authority !== host.authority)
      return reject(403, 'Forbidden Origin header', 'reject request with forbidden origin %s for host %s', req.headers.origin, hostHeader);
  }
  // The MCP transport refuses a Host header that URL parsing would rewrite, such as [::ffff:127.0.0.1].
  req.headers.host = host.authority;
  if (authToken) {
    const header = req.headers.authorization;
    const provided = typeof header === 'string' ? /^Bearer +(.+)$/i.exec(header)?.[1] : undefined;
    if (provided === undefined)
      return reject(401, 'Unauthorized: missing Authorization: Bearer <token> header.');
    if (!timingSafeTokenEqual(provided, authToken))
      return reject(401, 'Unauthorized: invalid token.');
  }
  const requestPath = req.url ? URL.parse(req.url, 'http://127.0.0.1')?.pathname : undefined;
  if (!requestPath)
    return reject(400, 'Invalid request');
  if (requestPath !== '/mcp')
    return reject(404, 'Not found');
}

export function parseAuthority(authority: string): { hostname: string, authority: string, scheme: 'http' } | undefined {
  const parsed = authority.endsWith('/') ? undefined : parseOriginAuthority(`http://${authority}`);
  return parsed && { ...parsed, scheme: 'http' };
}

function parseOriginAuthority(origin: string): { hostname: string, authority: string, scheme: 'http' | 'https' } | undefined {
  const url = /^https?:\/\/[^\s/?#@\\]+\/?$/i.test(origin) ? URL.parse(origin) : undefined;
  if (!url)
    return;
  const hostname = normalizeHostname(url.hostname);
  const normalizedHost = hostname.includes(':') ? `[${hostname}]` : hostname;
  return { hostname, authority: url.port ? `${normalizedHost}:${url.port}` : normalizedHost, scheme: url.protocol === 'https:' ? 'https' : 'http' };
}

function normalizeHostname(hostname: string): string {
  const unbracketed = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
      .replace(/^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/, (_match, high: string, low: string) =>
        [high, low].flatMap(group => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join('.'))
      .replace(/^::ffff:(?=\d+\.)/, '');
  const lowerCase = unbracketed.includes(':') ? unbracketed : domainToASCII(unbracketed);
  if (allowedLoopbackHostnamePattern.test(lowerCase))
    return '127.0.0.1';
  return lowerCase.endsWith('.localhost') ? 'localhost' : lowerCase;
}
