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
import { getEventListeners, once } from 'node:events';
import crypto from 'crypto';
import dns from 'dns';
import http from 'http';
import net, { type Socket } from 'net';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { BrowserServerBackend } from '@/browserServerBackend';
import { BrowserSessionRegistry } from '@/browser/browserSessions';
import { resolveConfig } from '@/config';
import { Context } from '@/browser/context';
import { httpAddressToString, installHttpTransport, legacySessionIdleTimeoutMs, startHttpServer } from '@/mcp/http';
import { mockContextHandle } from '@tests/browser/contextHarness';
import type { ServerBackendFactory } from '@/mcp/server';

const testBackendFactory: ServerBackendFactory = {
  name: 'test-http-backend',
  nameInConfig: 'test-http-backend',
  version: '0.0.0',
  create: () => ({
    listTools: async () => [],
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  }),
};

const probeFactory: ServerBackendFactory = {
  ...testBackendFactory,
  create: () => ({
    listTools: async () => [{ name: 'probe', description: 'Probe tool', inputSchema: { type: 'object' as const } }],
    callTool: async (name: string) => ({ content: [{ type: 'text', text: `called ${name}` }] }),
  }),
};

const failingFactory: ServerBackendFactory = {
  ...probeFactory,
  create: () => { throw new Error('private backend construction details'); },
};

const noStreamFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : undefined;
  if ((init?.method ?? request?.method) === 'GET') {
    return await new Promise<Response>((_resolve, reject) => {
      (init?.signal ?? request?.signal)?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }
  return fetch(input, init);
};

const methodNotAllowedBody = { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null };
const internalError = (id: string | number | null) => ({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id });
const initializeMessage = (id: string | number = 1) => ({
  jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw-client', version: '1.0.0' } },
});

function closeServer(server: http.Server) {
  return new Promise<void>(resolve => server.close(() => resolve()));
}

async function startServer(serverBackendFactory = testBackendFactory, authToken?: string, host = '127.0.0.1') {
  const server = await startHttpServer({ host, port: 0 });
  onTestFinished(() => closeServer(server));
  await installHttpTransport(server, serverBackendFactory, { authToken });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected TCP server address');
  return { server, port: address.port };
}

async function startRecoverableServer() {
  let factory = failingFactory;
  const server = await startServer({ ...probeFactory, create: () => factory.create() });
  return { ...server, recover: () => { factory = probeFactory; } };
}

function sendRequest(port: number, options?: {
  method?: string; path?: string; hostHeader?: string; origin?: string; sessionId?: string;
  accept?: string; protocolVersion?: string; body?: string; contentLength?: number;
  authorization?: string; agent?: http.Agent; onSocket?: (socket: Socket) => void;
}) {
  const headers: http.OutgoingHttpHeaders = Object.fromEntries(
      ([
        ['host', options?.hostHeader],
        ['origin', options?.origin],
        ['mcp-session-id', options?.sessionId],
        ['accept', options?.accept],
        ['mcp-protocol-version', options?.protocolVersion],
        ['content-type', options?.body ? 'application/json' : undefined],
        ['content-length', options?.contentLength !== undefined ? String(options.contentLength) : undefined],
        ['authorization', options?.authorization],
      ] as [string, string | undefined][]).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: options?.path ?? '/mcp',
      method: options?.method ?? 'GET', agent: options?.agent, headers,
    }, res => {
      const chunks: Buffer[] = [];
      res.once('error', reject);
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    if (options?.onSocket)
      req.once('socket', options.onSocket);
    req.on('error', reject);
    req.end(options?.body);
  });
}

function postJson(port: number, message: unknown, options?: Parameters<typeof sendRequest>[1]) {
  return sendRequest(port, { method: 'POST', accept: 'application/json, text/event-stream', body: JSON.stringify(message), ...options });
}

function openStream(port: number, sessionId: string) {
  return new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; close: () => void }>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/mcp', method: 'GET',
      headers: { 'host': `127.0.0.1:${port}`, 'mcp-session-id': sessionId, 'accept': 'text/event-stream' },
    }, res => resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, close: () => { res.destroy(); req.destroy(); } }));
    req.on('error', reject);
    req.end();
  });
}

function captureEscapedErrors(server: http.Server, onError: (res: http.ServerResponse) => void) {
  const requestHandler = server.listeners('request')[0];
  const escapedErrors: unknown[] = [];
  server.removeListener('request', requestHandler);
  server.on('request', (req, res) => {
    void Promise.resolve(requestHandler(req, res)).catch(error => {
      escapedErrors.push(error);
      onError(res);
    });
  });
  return escapedErrors;
}

function readRawResponse(client: Socket) {
  return new Promise<string>((resolve, reject) => {
    let response = '';
    client.setEncoding('utf8');
    client.on('data', chunk => { response += chunk; });
    client.once('error', reject);
    client.once('close', () => resolve(response));
  });
}

function expectCompleteRaw413(response: string) {
  const separator = response.indexOf('\r\n\r\n');
  expect(separator).toBeGreaterThan(0);
  const headers = response.slice(0, separator);
  const body = response.slice(separator + 4);
  expect(headers).toMatch(/^HTTP\/1\.1 413/);
  expect(headers).toMatch(/\r\nConnection: close\r\n/i);
  expect(Buffer.byteLength(body)).toBe(Number(headers.match(/\r\nContent-Length: (\d+)\r\n/i)?.[1]));
  expect(JSON.parse(body)).toMatchObject({ error: { code: -32600 } });
}

describe('mcp http transport hardening', () => {
  it('accepts small sequential pings on the advertised loopback address regardless of body chunk boundaries', async () => {
    const request = fc.record({ id: fc.oneof(fc.string({ maxLength: 12 }), fc.integer()), width: fc.integer({ min: 1, max: 12 }), length: fc.boolean() });
    await fc.assert(fc.asyncProperty(fc.constantFrom(undefined, 'localhost', '127.0.0.1'), fc.array(request, { minLength: 2, maxLength: 4 }), async (host, pings) => {
      const server = await startHttpServer({ host, port: 0 });
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      let connected = 0;
      server.on('connection', () => { connected++; });
      try {
        await installHttpTransport(server, testBackendFactory);
        const endpoint = new URL('/mcp', httpAddressToString(server.address()));
        expect(['127.0.0.1', '[::1]']).toContain(endpoint.hostname);
        for (const { id, width, length } of pings) {
          const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }));
          const headers: http.OutgoingHttpHeaders = { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' };
          if (length)
            headers['content-length'] = body.byteLength;
          const result = await new Promise<{ status: number | undefined; data: string }>((resolve, reject) => {
            const req = http.request(endpoint, { method: 'POST', agent, headers }, res => {
              const chunks: Buffer[] = [];
              res.on('data', chunk => chunks.push(chunk));
              res.on('error', reject);
              res.on('end', () => resolve({ status: res.statusCode, data: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            for (let start = 0; start < body.length; start += width)
              req.write(body.subarray(start, start + width));
            req.end();
          });
          expect(result.status).toBe(200);
          const message = result.data.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? result.data;
          expect(JSON.parse(message)).toMatchObject({ jsonrpc: '2.0', id, result: {} });
        }
        expect(connected).toBe(1);
      } finally {
        agent.destroy();
        await closeServer(server);
      }
    }), { numRuns: 10, examples: [[undefined, [{ id: 'café', width: 1, length: false }, { id: 0, width: 5, length: true }]]] });
  });

  it('handles startHttpServer abort signals, bind errors and address formatting', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(startHttpServer({ port: 0 }, preAborted.signal)).rejects.toThrow('Aborted');

    const pending = new AbortController();
    const starting = startHttpServer({ host: '127.0.0.1', port: 0 }, pending.signal);
    pending.abort();
    await expect(starting).rejects.toThrow('Aborted');
    expect(getEventListeners(pending.signal, 'abort')).toHaveLength(0);

    const active = new AbortController();
    const server = await startHttpServer({ port: 0 }, active.signal);
    onTestFinished(() => closeServer(server));
    expect(getEventListeners(active.signal, 'abort')).toHaveLength(0);
    active.abort();
    expect(server.listening).toBe(true);

    const { port } = await startServer();
    const busy = new AbortController();
    await expect(startHttpServer({ host: '127.0.0.1', port }, busy.signal)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(getEventListeners(busy.signal, 'abort')).toHaveLength(0);

    expect(httpAddressToString({ address: '0.0.0.0', family: 'IPv4', port: 1234 })).toBe('http://0.0.0.0:1234');
    expect(httpAddressToString({ address: '::', family: 'IPv6', port: 1234 })).toBe('http://[::]:1234');
  });

  describe('setup and transport failure handling', () => {
    it('contains backend construction failures and serves subsequent requests', async () => {
      const { server, port, recover } = await startRecoverableServer();
      const escapedErrors = captureEscapedErrors(server, res => { res.statusCode = 599; res.end('Unhandled request rejection'); });
      const message = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
      const failed = await postJson(port, message);
      expect(failed.statusCode).toBe(500);
      expect(JSON.parse(failed.body)).toEqual(internalError(1));
      expect(escapedErrors).toEqual([]);

      recover();
      const recovered = await postJson(port, message);
      expect(recovered.statusCode).toBe(200);
      expect(recovered.body).toContain('probe');
    });

    it('returns setup errors only for request IDs in mixed JSON-RPC batches, preserving type and order', async () => {
      const { port } = await startServer(failingFactory);
      const id = fc.oneof(fc.integer(), fc.string({ maxLength: 20 }));
      const message = fc.oneof(
          id.map(id => ({ jsonrpc: '2.0', id, method: 'tools/list' })),
          id.map(id => ({ jsonrpc: '2.0', id, result: {} })),
          fc.constant({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      );
      await fc.assert(fc.asyncProperty(fc.array(message, { minLength: 1, maxLength: 8 }), async batch => {
        const response = await postJson(port, batch);
        const expected = batch.flatMap(item => 'id' in item && 'method' in item ? [internalError(item.id)] : []);
        expect(response.statusCode).toBe(500);
        if (expected.length)
          expect(JSON.parse(response.body)).toEqual(expected);
        else
          expect(response.body).toBe('');
      }), { numRuns: 24, examples: [
        [[{ jsonrpc: '2.0', id: 0, method: 'tools/list' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: '', method: 'tools/list' }]],
        [[{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/initialized' }]],
      ] });
    });

    it.each<[string, unknown, number, unknown]>([
      ['single request with id 0', { jsonrpc: '2.0', id: 0, method: 'tools/list' }, 500, internalError(0)],
      ['single request with empty id', { jsonrpc: '2.0', id: '', method: 'tools/list' }, 500, internalError('')],
      ['single notification', { jsonrpc: '2.0', method: 'notifications/initialized' }, 500, ''],
      ['single posted response', { jsonrpc: '2.0', id: 1, result: {} }, 500, ''],
      ['null body', null, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Bad Request: the request body is not a valid JSON-RPC message' }, id: null }],
      ['empty batch', [], 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Bad Request: empty JSON-RPC batch' }, id: null }],
      ['boolean id', { jsonrpc: '2.0', id: true, method: 'tools/list' }, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Bad Request: the request body is not a valid JSON-RPC message' }, id: null }],
      ['null id', { jsonrpc: '2.0', id: null, method: 'tools/list' }, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Bad Request: the request body is not a valid JSON-RPC message' }, id: null }],
    ])('handles failing-backend POST for %s', async (_label, body, statusCode, expected) => {
      const { port } = await startServer(failingFactory);
      const failed = await postJson(port, body);
      expect(failed.statusCode).toBe(statusCode);
      expect(expected === '' ? failed.body : JSON.parse(failed.body)).toEqual(expected);
    });

    it.each([false, true])('preserves notification acceptance without setup failure (batch: %j)', async batch => {
      const { port } = await startServer(probeFactory);
      const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
      const response = await postJson(port, batch ? [notification, notification] : notification);
      expect(response.statusCode).toBe(202);
      expect(response.body).toBe('');
    });

    it.each(['declared', 'chunked'])('closes unread %s non-JSON uploads after setup failure', async framing => {
      const { port } = await startServer(failingFactory);
      const agent = new http.Agent({ keepAlive: true });
      let request: http.ClientRequest | undefined;
      onTestFinished(() => { request?.destroy(); agent.destroy(); });
      const { promise: socketClosed, resolve: resolveClosed } = Promise.withResolvers<void>();
      const failed = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string; complete: boolean }>((resolve, reject) => {
        request = http.request({
          host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent,
          headers: {
            'content-type': 'text/plain',
            'accept': 'application/json, text/event-stream',
            ...(framing === 'declared' ? { 'content-length': '1000' } : { 'transfer-encoding': 'chunked' }),
          },
        }, res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.once('end', () => resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), complete: res.complete }));
          res.once('error', reject);
        });
        request.once('socket', socket => socket.once('close', () => resolveClosed()));
        request.once('error', reject);
        request.setTimeout(2000, () => request?.destroy(new Error('Stalled setup-error response')));
        request.write('partial');
      });
      expect(failed.statusCode).toBe(500);
      expect(failed.headers.connection).toBe('close');
      expect(failed.complete).toBe(true);
      expect(JSON.parse(failed.body)).toEqual(internalError(null));
      await socketClosed;
    }, 3000);

    it('closes a partial response when transport handling fails after headers', async () => {
      const { server, port } = await startServer();
      const escapedErrors = captureEscapedErrors(server, res => res.destroy());
      const spy = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementationOnce(async (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ');
        throw new Error('Transport failed after response started');
      });
      onTestFinished(() => spy.mockRestore());
      await expect(fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        signal: AbortSignal.timeout(2000),
      }).then(response => response.text())).rejects.toThrow(/fetch failed|terminated|ECONNRESET/);
      expect(escapedErrors).toEqual([]);
    });
  });

  describe('host, origin, path and bearer hardening', () => {
    it.each<{
      label: string;
      req: (port: number) => Parameters<typeof sendRequest>[1];
      status: number;
      body: unknown;
    }>([
      { label: 'disallowed host header', req: port => ({ hostHeader: `evil.example:${port}` }), status: 403, body: 'Forbidden Host header' },
      { label: 'external origin', req: port => ({ hostHeader: `localhost:${port}`, origin: 'https://evil.example' }), status: 403, body: 'Forbidden Origin header' },
      { label: 'loopback alias origin', req: port => ({ hostHeader: `localhost:${port}`, origin: `http://127.0.0.1:${port}` }), status: 403, body: 'Forbidden Origin header' },
      { label: 'port mismatch origin', req: port => ({ hostHeader: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port + 1}` }), status: 403, body: 'Forbidden Origin header' },
      { label: 'scheme mismatch origin', req: port => ({ hostHeader: `127.0.0.1:${port}`, origin: `https://127.0.0.1:${port}` }), status: 403, body: 'Forbidden Origin header' },
      { label: 'matching origin reaches method routing', req: port => ({ hostHeader: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` }), status: 405, body: methodNotAllowedBody },
      { label: 'bracketed IPv6 loopback host/origin', req: port => ({ hostHeader: `[::1]:${port}`, origin: `http://[::1]:${port}` }), status: 405, body: methodNotAllowedBody },
      { label: 'matching origin with a trailing slash', req: port => ({ hostHeader: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}/` }), status: 405, body: methodNotAllowedBody },
      { label: 'POST outside /mcp', req: port => ({ method: 'POST', path: '/not-mcp', hostHeader: `127.0.0.1:${port}` }), status: 404, body: 'Not found' },
      { label: 'canonicalized /mcp query string', req: port => ({ path: '/mcp?trace=1', hostHeader: `127.0.0.1:${port}` }), status: 405, body: methodNotAllowedBody },
    ])('enforces routing and header policy for $label', async ({ req, status, body }) => {
      const { port } = await startServer();
      const response = await sendRequest(port, req(port));
      expect(response.statusCode).toBe(status);
      expect(typeof body === 'string' ? response.body : JSON.parse(response.body)).toEqual(body);
    });

    it('rejects Host and Origin values that carry more than an authority', async () => {
      const { port } = await startServer();
      const loopback = `127.0.0.1:${port}`;
      for (const hostHeader of [`evil.example@${loopback}`, `${loopback}/`, `${loopback}/evil`, `${loopback}?evil`, `${loopback}#evil`, `${loopback}\\evil`]) {
        const { statusCode, body } = await sendRequest(port, { hostHeader });
        expect({ statusCode, body }, hostHeader).toEqual({ statusCode: 400, body: 'Invalid Host header' });
      }
      for (const origin of ['', `http://evil.example@${loopback}`, `http://${loopback}/path`, `http://${loopback}?x=1`, `http://${loopback}#x`]) {
        const { statusCode, body } = await sendRequest(port, { hostHeader: loopback, origin });
        expect({ statusCode, body }, origin).toEqual({ statusCode: 400, body: 'Invalid Origin header' });
      }
    });

    it.each(['0.0.0.0', '::'])('keeps wildcard listener %s restricted to loopback hosts', async host => {
      const { port } = await startServer(testBackendFactory, undefined, host);
      expect((await sendRequest(port)).statusCode).toBe(405);
      for (const hostHeader of [`evil.example:${port}`, host === '::' ? `[::]:${port}` : `${host}:${port}`])
        expect((await sendRequest(port, { hostHeader })).statusCode).toBe(403);
    });

    it('accepts IPv4-mapped IPv6 spellings of loopback addresses', async () => {
      const { port } = await startServer(testBackendFactory, undefined, '::ffff:127.0.0.1');
      for (const address of ['::ffff:127.0.0.1', '::ffff:127.0.0.2']) {
        const { host, origin } = new URL(`http://[${address}]:${port}`);
        expect((await sendRequest(port, { hostHeader: host, origin })).statusCode, host).toBe(405);
      }
      const initialized = await postJson(port, initializeMessage(), { hostHeader: `[::ffff:127.0.0.1]:${port}` });
      expect(initialized.statusCode).toBe(200);
      const { host } = new URL(`http://[::ffff:192.0.2.1]:${port}`);
      expect((await sendRequest(port, { hostHeader: host })).statusCode, host).toBe(403);
    });

    it('enforces bearer auth token casing, exact match, blank rejection and loopback restriction', async () => {
      const { port } = await startServer(probeFactory, 'secret-token');
      const postList = (authorization?: string) => postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { authorization });

      for (const bad of [undefined, 'Bearer wrong-token', 'bearer Secret-token']) {
        const res = await postList(bad);
        expect(res.statusCode, String(bad)).toBe(401);
        expect(res.headers['www-authenticate']).toBe('Bearer');
      }
      for (const scheme of ['Bearer', 'bearer', 'BEARER', 'bEaReR']) {
        const res = await postList(`${scheme} secret-token`);
        expect(res.statusCode, scheme).toBe(200);
        expect(res.body).toContain('probe');
      }

      const blankServer = await startHttpServer({ host: '127.0.0.1', port: 0 });
      onTestFinished(() => closeServer(blankServer));
      await expect(installHttpTransport(blankServer, probeFactory, { authToken: '   ' })).rejects.toThrow(/authToken.*blank/i);

      const nonLoopback = await startHttpServer({ host: '127.0.0.1', port: 0 });
      onTestFinished(() => closeServer(nonLoopback));
      const address = nonLoopback.address();
      if (!address || typeof address === 'string')
        throw new Error('Expected TCP server address');
      vi.spyOn(nonLoopback, 'address').mockReturnValue({ ...address, address: '0.0.0.0' });
      await expect(installHttpTransport(nonLoopback, probeFactory, { authToken: 'secret-token' })).rejects.toThrow(/loopback.*TLS reverse proxy/i);
      expect(nonLoopback.listeners('request')).toHaveLength(0);
    });
  });

  describe('configured listener hostname', () => {
    async function startNamedServer(authToken?: string, host = 'MCP.EXAMPLE.TEST') {
      const lookup = dns.lookup;
      const lookupOverride = vi.spyOn(dns, 'lookup').mockImplementationOnce((_hostname, ...args) => lookup('127.0.0.1', ...args));
      try {
        return await startServer(probeFactory, authToken, host);
      } finally {
        lookupOverride.mockRestore();
      }
    }

    it.each([
      ['ASCII hostname', 'MCP.EXAMPLE.TEST', 'mcp.example.test'],
      ['Unicode hostname as ASCII authority', 'MÜNCHEN.example', 'xn--mnchen-3ya.example'],
    ])('serves %s with absent or matching origin and rejects mismatches', async (_label, bindHost, asciiHost) => {
      const { port } = await startNamedServer(undefined, bindHost);
      const hostHeader = `${asciiHost}:${port}`;
      for (const origin of [undefined, `http://${hostHeader}`]) {
        const response = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { hostHeader, origin });
        expect(response.statusCode, JSON.stringify({ origin, response })).toBe(200);
        expect(response.body).toContain('probe');
      }
      const otherListener = await startServer();
      expect((await sendRequest(otherListener.port, { hostHeader: `${asciiHost}:${otherListener.port}` })).statusCode).toBe(403);
      for (const headers of [
        { hostHeader: `other.example.test:${port}` },
        { hostHeader, origin: `http://other.example.test:${port}` },
        { hostHeader, origin: `http://127.0.0.1:${port}` },
        { hostHeader, origin: `http://${asciiHost}:${port + 1}` },
        { hostHeader, origin: `https://${asciiHost}:${port}` },
      ])
        expect((await sendRequest(port, headers)).statusCode, JSON.stringify(headers)).toBe(403);
    });

    it('recognizes the configured internationalized listener across equivalent origin spellings', async () => {
      const { port } = await startNamedServer(undefined, 'MÜNCHEN.example');
      const ascii = 'xn--mnchen-3ya.example';
      const label = fc.array(fc.boolean(), { minLength: ascii.length, maxLength: ascii.length });
      await fc.assert(fc.asyncProperty(label, fc.boolean(), async (uppercase, withOrigin) => {
        const hostName = Array.from(ascii, (char, i) => uppercase[i] ? char.toUpperCase() : char).join('');
        const allowed = await sendRequest(port, {
          hostHeader: `${hostName}:${port}`, origin: withOrigin ? `http://${ascii}:${port}` : undefined,
        });
        expect(allowed.statusCode).toBe(405);
        expect(JSON.parse(allowed.body)).toEqual(methodNotAllowedBody);
      }), { numRuns: 12 });
    });

    it('requires a Host header and keeps bearer authentication on named listeners', async () => {
      const { port } = await startNamedServer('secret-token');
      const client = net.connect(port, '127.0.0.1');
      onTestFinished(() => { client.destroy(); });
      await once(client, 'connect');
      const raw = readRawResponse(client);
      client.write('GET /mcp HTTP/1.0\r\n\r\n');
      expect((await raw).split('\r\n\r\n')).toEqual([expect.stringMatching(/^HTTP\/1\.[01] 400 /), 'Invalid Host header']);

      const headers = { hostHeader: `mcp.example.test:${port}`, origin: `http://mcp.example.test:${port}` };
      expect((await sendRequest(port, headers)).statusCode).toBe(401);
      expect((await sendRequest(port, { ...headers, authorization: 'Bearer secret-token' })).statusCode).toBe(405);
    });
  });

  describe('v1 Mcp-Session-Id compatibility', () => {
    const initializeSession = (port: number, id: string | number = 1) => postJson(port, initializeMessage(id));

    it.each([0, ''])('contains stateful backend construction failures for initialize ID %j', async id => {
      const { port, recover } = await startRecoverableServer();
      const attemptedSessionId = '00000000-0000-4000-8000-000000000001';
      const spy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(attemptedSessionId);
      onTestFinished(() => spy.mockRestore());

      const failed = await initializeSession(port, id);
      expect(JSON.parse(failed.body)).toEqual(internalError(id));
      expect(failed.statusCode).toBe(500);
      expect(failed.headers['mcp-session-id']).toBeUndefined();

      const abandoned = await sendRequest(port, { sessionId: attemptedSessionId, accept: 'text/event-stream' });
      expect(abandoned.statusCode).toBe(404);
      expect(abandoned.body).toBe('Session not found');

      recover();
      const recovered = await initializeSession(port, id);
      expect(recovered.statusCode).toBe(200);
      const sessionId = recovered.headers['mcp-session-id'] as string;
      expect(typeof sessionId).toBe('string');
      expect((await postJson(port, { jsonrpc: '2.0', id: 2, method: 'ping' }, { sessionId })).statusCode).toBe(200);
      expect((await sendRequest(port, { method: 'DELETE', sessionId })).statusCode).toBe(200);
    });

    it('disposes the stateful backend when transport startup rejects', async () => {
      const closedBackends: string[] = [];
      const { port } = await startServer({
        ...probeFactory,
        create: () => ({ ...probeFactory.create(), serverClosed: () => closedBackends.push('stateful') }),
      });
      const start = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, 'start').mockRejectedValueOnce(new Error('private stateful transport startup details'));
      onTestFinished(() => start.mockRestore());
      const failed = await initializeSession(port, 'startup');
      expect(failed.statusCode).toBe(500);
      expect(JSON.parse(failed.body)).toEqual(internalError('startup'));
      expect(failed.headers['mcp-session-id']).toBeUndefined();
      expect(closedBackends).toEqual(['stateful']);
    });

    it.each([
      { accept: 'application/json', batch: false, statusCode: 406 },
      { accept: 'application/json, text/event-stream', batch: true, statusCode: 400 },
    ])('leaves no stateful backend after SDK initialize rejection $statusCode', async ({ accept, batch, statusCode }) => {
      let activeBackends = 0;
      const { port } = await startServer({
        ...probeFactory,
        create: () => {
          ++activeBackends;
          return { ...probeFactory.create(), serverClosed: () => --activeBackends };
        },
      });
      const init = initializeMessage(1);
      const rejected = await sendRequest(port, {
        method: 'POST', accept,
        body: JSON.stringify(batch ? [init, { jsonrpc: '2.0', id: 2, method: 'ping' }] : init),
      });
      expect(rejected.statusCode).toBe(statusCode);
      expect(rejected.headers['mcp-session-id']).toBeUndefined();
      expect(activeBackends).toBe(0);
    });

    it('initializes, routes by header, opens SSE stream and forgets session on DELETE', async () => {
      const { port } = await startServer();
      const init = await initializeSession(port);
      expect(init.statusCode).toBe(200);
      const sessionId = init.headers['mcp-session-id'] as string;
      expect(typeof sessionId).toBe('string');

      expect((await postJson(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, { sessionId })).statusCode).toBe(202);
      expect((await postJson(port, { jsonrpc: '2.0', id: 2, method: 'ping' }, { sessionId })).statusCode).toBe(200);

      const stream = await openStream(port, sessionId);
      expect(stream.statusCode).toBe(200);
      expect(stream.headers['content-type']).toContain('text/event-stream');
      stream.close();

      expect((await sendRequest(port, { method: 'DELETE', sessionId, accept: 'application/json, text/event-stream' })).statusCode).toBe(200);
      const afterDelete = await postJson(port, { jsonrpc: '2.0', id: 3, method: 'ping' }, { sessionId });
      expect(afterDelete.statusCode).toBe(404);
      expect(afterDelete.body).toBe('Session not found');
    });

    describe('idle expiry', () => {
      async function startTrackedServer() {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        onTestFinished(() => { vi.useRealTimers(); });
        const backends = { created: 0, closed: 0 };
        const { port } = await startServer({
          ...probeFactory,
          create: () => {
            backends.created++;
            return { ...probeFactory.create(), serverClosed: () => backends.closed++ };
          },
        });
        return { port, backends };
      }

      async function settle() {
        for (let i = 0; i < 5; i++)
          await new Promise(resolve => setImmediate(resolve));
      }

      async function post(port: number, sessionId: string, message: unknown) {
        const response = await postJson(port, message, { sessionId });
        await settle();
        return response;
      }

      async function initializeAndList(port: number) {
        const init = await initializeSession(port);
        const sessionId = init.headers['mcp-session-id'] as string;
        expect(typeof sessionId).toBe('string');
        expect((await post(port, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode).toBe(202);
        const listed = await post(port, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
        expect(listed.statusCode).toBe(200);
        expect(listed.body).toContain('probe');
        return sessionId;
      }

      it('extends each legacy session from its own last request, without keeping idle siblings alive', async () => {
        const { port, backends } = await startTrackedServer();
        const request = { jsonrpc: '2.0', id: 0, method: 'tools/list' };
        await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: legacySessionIdleTimeoutMs - 1 }), async elapsed => {
          const active = await initializeAndList(port);
          const idle = await initializeAndList(port);
          const before = backends.closed;
          await vi.advanceTimersByTimeAsync(elapsed);
          expect((await post(port, active, request)).statusCode).toBe(200);
          await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - elapsed);
          await settle();
          expect(backends.closed).toBe(before + 1);
          expect((await post(port, idle, request)).statusCode).toBe(404);
          await vi.advanceTimersByTimeAsync(elapsed);
          await settle();
          expect(backends.closed).toBe(before + 2);
          expect((await post(port, active, request)).statusCode).toBe(404);
        }), { numRuns: 8, examples: [[1], [legacySessionIdleTimeoutMs - 1]] });
      });

      it('restarts the idle window on activity and holds the session while its event stream is open', async () => {
        const { port, backends } = await startTrackedServer();
        const sessionId = await initializeAndList(port);

        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - 1000);
        expect((await post(port, sessionId, { jsonrpc: '2.0', id: 3, method: 'ping' })).statusCode).toBe(200);
        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - 1000);
        expect(backends.closed).toBe(0);

        const stream = await openStream(port, sessionId);
        expect(stream.statusCode).toBe(200);
        await settle();
        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs * 2);
        expect(backends.closed).toBe(0);

        stream.close();
        await settle();
        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - 1);
        expect(backends.closed).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        await settle();
        expect(backends.closed).toBe(1);
      });

      it('stops the idle timer once the client terminates the session', async () => {
        const { port, backends } = await startTrackedServer();
        const sessionId = await initializeAndList(port);
        const close = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close');
        onTestFinished(() => close.mockRestore());
        expect((await sendRequest(port, { method: 'DELETE', sessionId })).statusCode).toBe(200);
        await settle();
        expect(backends.closed).toBe(1);
        const closesAfterDelete = close.mock.calls.length;
        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs * 2);
        await settle();
        expect(close.mock.calls.length).toBe(closesAfterDelete);
        expect(backends.closed).toBe(1);
      });
    });
  });

  describe('handshake-free requests', () => {
    function resultOf(response: { statusCode: number; headers: http.IncomingHttpHeaders; body: string }, id: number): any {
      expect(response.statusCode).toBe(200);
      const messages = response.headers['content-type']?.includes('application/json')
        ? [JSON.parse(response.body)]
        : response.body.split('\n\n')
            .map(chunk => chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join(''))
            .filter(Boolean).map(data => JSON.parse(data));
      const message = messages.find(m => m.id === id);
      expect(message?.error).toBeUndefined();
      expect(message?.result).toBeDefined();
      return message.result;
    }

    it('serves tools/list and tools/call statelessly without initialize and rejects malformed JSON', async () => {
      const { port } = await startServer(probeFactory);
      const list = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      expect(resultOf(list, 1).tools).toEqual([expect.objectContaining({ name: 'probe' })]);
      expect(list.headers['mcp-session-id']).toBeUndefined();

      const call = await postJson(port, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'probe', arguments: {} } });
      expect(resultOf(call, 7).content).toEqual([{ type: 'text', text: 'called probe' }]);
      expect(call.headers['mcp-session-id']).toBeUndefined();

      const malformed = await sendRequest(port, { method: 'POST', accept: 'application/json, text/event-stream', body: '{ not json' });
      expect(malformed.statusCode).toBe(400);
      expect(JSON.parse(malformed.body)).toEqual({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: Invalid JSON' }, id: null });
    });

    it('rejects oversized bodies with 413 before buffering them and keeps keep-alive reusable', async () => {
      const { port } = await startServer(probeFactory);
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      onTestFinished(() => agent.destroy());
      let firstSocket: Socket | undefined;
      const response = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        let responseResult: { statusCode: number; body: string } | undefined;
        let responseStarted = false;
        let requestClosed = false;
        const maybeResolve = () => {
          if (responseResult && requestClosed)
            resolve(responseResult);
        };
        const req = http.request({
          host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent,
          headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
        }, res => {
          responseStarted = true;
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            if (!res.complete)
              return reject(new Error('413 response ended before it was complete'));
            responseResult = { statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') };
            maybeResolve();
          });
          res.on('error', reject);
        });
        req.once('socket', socket => { firstSocket = socket; });
        req.on('error', reject);
        req.on('close', () => {
          if (!responseStarted)
            return reject(new Error('Request closed before the 413 response started'));
          requestClosed = true;
          maybeResolve();
        });
        const filler = Buffer.alloc(64 * 1024, 'a');
        let sent = 0;
        req.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"');
        const pump = () => {
          while (sent < 11 * 1024 * 1024) {
            sent += filler.length;
            if (!req.write(filler)) { req.once('drain', pump); return; }
          }
          req.end('"}}');
        };
        pump();
      });
      expect(response.statusCode).toBe(413);
      expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32600 } });
      expect(firstSocket).toBeDefined();

      let followUpSocket: Socket | undefined;
      const followUp = await postJson(port, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { agent, onSocket: s => { followUpSocket = s; } });
      resultOf(followUp, 2);
      expect(followUpSocket).toBe(firstSocket);

      // Declared oversize Content-Length short-circuits with 413 + Connection: close.
      const declared = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { contentLength: 11 * 1024 * 1024 });
      expect(declared.statusCode).toBe(413);
      expect(declared.headers.connection).toBe('close');
      expect(JSON.parse(declared.body)).toMatchObject({ error: { code: -32600 } });
    });

    const chunkedHeaders = (port: number) =>
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`;

    it.each(['large', 'exact-limit', 'stalled'] as const)('delivers complete raw 413 on %s chunked upload', async mode => {
      const { server, port } = await startServer(probeFactory);
      const requestCompleted = new Promise<boolean>(resolve => server.once('request', req => req.once('close', () => resolve(req.complete))));
      const serverSocketClosed = new Promise<void>(resolve => server.once('connection', (s: Socket) => s.once('close', () => resolve())));
      const client = net.connect(port, '127.0.0.1');
      onTestFinished(() => { client.destroy(); });
      const response = readRawResponse(client);
      if (mode === 'large')
        client.pause();
      await once(client, 'connect');
      client.write(chunkedHeaders(port));
      const writeChunk = async (chunk: Buffer) => {
        for (const part of [`${chunk.length.toString(16)}\r\n`, chunk, '\r\n']) {
          if (!client.write(part))
            await once(client, 'drain');
        }
      };
      if (mode === 'large') {
        const filler = Buffer.alloc(64 * 1024, 'a');
        const chunkHeader = `${filler.length.toString(16)}\r\n`;
        for (let sent = 0; sent < 21 * 1024 * 1024; sent += filler.length) {
          client.write(chunkHeader);
          client.write(filler);
          client.write('\r\n');
        }
        client.end('0\r\n\r\n');
        await serverSocketClosed;
        client.resume();
      } else if (mode === 'exact-limit') {
        await writeChunk(Buffer.alloc(10 * 1024 * 1024, 'a'));
        await writeChunk(Buffer.from('a'));
        await writeChunk(Buffer.alloc(10 * 1024 * 1024, 'a'));
        client.end('0\r\n\r\n');
      } else {
        const body = Buffer.alloc(10 * 1024 * 1024 + 1, 'a');
        client.write(`${body.length.toString(16)}\r\n`);
        client.write(body);
        client.write('\r\n');
      }
      expectCompleteRaw413(await response);
      if (mode !== 'stalled')
        expect(await requestCompleted).toBe(true);
    }, 4000);

    it('uses createStateless for handshake-free requests, disposable profiles, and shared session handles', async () => {
      const create = vi.fn(() => probeFactory.create());
      const createStateless = vi.fn(() => probeFactory.create());
      const { port: splitPort } = await startServer({ ...probeFactory, create, createStateless });
      resultOf(await postJson(splitPort, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }), 1);
      expect(createStateless).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      expect((await postJson(splitPort, initializeMessage(2))).statusCode).toBe(200);
      expect(create).toHaveBeenCalledTimes(1);

      const config = await resolveConfig({});
      const createBrowserContext = vi.fn(async (..._args: any[]) => ({ browserContext: mockContextHandle(), close: vi.fn().mockResolvedValue(undefined) }));
      const sessionRegistry = new BrowserSessionRegistry();
      onTestFinished(() => Context.disposeAll());
      onTestFinished(() => sessionRegistry.disposeAll());
      const { port } = await startServer({
        ...testBackendFactory,
        create: () => new BrowserServerBackend(config, { createContext: createBrowserContext }, sessionRegistry),
        createStateless: () => new BrowserServerBackend(config, { createContext: createBrowserContext }, sessionRegistry, { ephemeralDefaultContext: true }),
      });

      // Stateless default call uses disposable browser-session profile.
      const defaultRes = resultOf(await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_tabs', arguments: { action: 'list' } } }), 1);
      expect(defaultRes.isError).not.toBe(true);
      expect(createBrowserContext).toHaveBeenCalledTimes(1);
      expect(createBrowserContext.mock.calls[0][2]).toMatchObject({ browserSession: true });

      // Explicit browserSessionId routes across separate handshake-free requests without recreating the context.
      const openResult = resultOf(await postJson(port, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_session_open', arguments: {} } }), 2);
      expect(openResult.isError).not.toBe(true);
      const browserSessionId = openResult.structuredContent?.browserSessionId;
      expect(browserSessionId).toMatch(/^bs_/);

      for (const id of [3, 4]) {
        const listResult = resultOf(await postJson(port, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_tabs', arguments: { action: 'list', browserSessionId } } }), id);
        expect(listResult.isError).not.toBe(true);
        expect(createBrowserContext).toHaveBeenCalledTimes(2);
      }
    });
  });

  describe('MCP 2026-07-28 modern serving', () => {
    const envelope = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'raw-modern', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };

    async function modernPost(port: number, body: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', ...headers },
        body: JSON.stringify(body),
      });
      return { statusCode: response.status, json: await response.json() };
    }

    it.each([0, ''])('preserves SDK modern setup-error correlation for request ID %j', async id => {
      const { port } = await startServer(failingFactory);
      const { statusCode, json } = await modernPost(port,
          { jsonrpc: '2.0', id, method: 'tools/list', params: { _meta: envelope } },
          { 'Mcp-Method': 'tools/list', 'Mcp-Name': 'raw-modern' });
      expect(statusCode).toBe(500);
      expect(json).toEqual(internalError(id));
    });

    it('serves a modern-mode v2 client end to end without initialize or a session', async () => {
      const serverClosed = vi.fn();
      const { port } = await startServer({ ...probeFactory, create: () => ({ ...probeFactory.create(), serverClosed }) });
      const client = new Client({ name: 'modern-client', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
      try {
        await client.connect(transport);
        expect(client.getProtocolEra()).toBe('modern');
        expect(client.getDiscoverResult()?.supportedVersions).toContain('2026-07-28');
        expect((await client.listTools()).tools).toEqual([expect.objectContaining({ name: 'probe' })]);
        expect((await client.callTool({ name: 'probe', arguments: {} })).content).toEqual([{ type: 'text', text: 'called probe' }]);
        expect(transport.sessionId).toBeUndefined();
      } finally {
        await client.close();
      }
      await vi.waitFor(() => expect(serverClosed.mock.calls.length).toBeGreaterThanOrEqual(2));
    });

    it('keeps tools/list private with a zero cache lifetime', async () => {
      const { port } = await startServer(probeFactory);
      const { statusCode, json } = await modernPost(port,
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope } },
          { 'Mcp-Method': 'tools/list', 'Mcp-Name': 'raw-modern' });
      expect(statusCode).toBe(200);
      expect(json.result).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private', tools: [expect.objectContaining({ name: 'probe' })] });
    });

    it.each<[string, Record<string, string>]>([
      ['mismatched Mcp-Method', { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'raw-modern' }],
      ['missing standard headers', {}],
      ['empty MCP-Protocol-Version', { 'Mcp-Method': 'tools/list', 'MCP-Protocol-Version': '' }],
    ])('rejects modern POST with %s', async (_label, headers) => {
      const { port } = await startServer(probeFactory);
      const { statusCode, json } = await modernPost(port, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: envelope } }, headers);
      expect(statusCode).toBe(400);
      expect(json.error.code).toBe(-32020);
    });
  });

  describe('POST-only sessions and heartbeat gating', () => {
    async function connectNoStreamClient(port: number, capabilities: Record<string, unknown> = {}) {
      vi.stubEnv('PLAYWRIGHT_MCP_PING_TIMEOUT_MS', '20');
      onTestFinished(() => { vi.unstubAllEnvs(); });
      const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities });
      client.setRequestHandler('ping', () => ({}));
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { fetch: noStreamFetch });
      onTestFinished(() => client.close().catch(() => {}));
      await client.connect(transport);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      onTestFinished(() => { vi.useRealTimers(); });
      return { client, transport };
    }

    it('keeps POST-only sessions alive without the event stream or roots', async () => {
      const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
      const initialize = vi.fn(async () => undefined);
      const { port } = await startServer({ ...testBackendFactory, create: () => ({ initialize, listTools: async () => [], callTool }) });
      const listRoots = vi.fn(() => ({ roots: [{ uri: 'file:///workspace', name: 'workspace' }] }));
      const { client, transport } = await connectNoStreamClient(port, { roots: {} });
      client.setRequestHandler('roots/list', listRoots);
      if (!transport.sessionId)
        throw new Error('Expected initialized session');

      const request = fc.constantFrom('list', 'call', 'no-stream GET');
      await fc.assert(fc.asyncProperty(fc.array(request, { minLength: 1, maxLength: 5 }), async actions => {
        const before = callTool.mock.calls.length;
        for (const action of actions) {
          if (action === 'call')
            await client.callTool({ name: 'probe', arguments: {} });
          else if (action === 'list')
            await client.listTools();
          else
            expect((await sendRequest(port, { sessionId: transport.sessionId, accept: 'application/json' })).statusCode).toBe(406);
        }
        await vi.advanceTimersByTimeAsync(50);
        await client.callTool({ name: 'probe', arguments: {} });
        expect(callTool).toHaveBeenCalledTimes(before + actions.filter(action => action === 'call').length + 1);
        expect(listRoots).not.toHaveBeenCalled();
        expect(initialize).toHaveBeenCalledTimes(1);
      }), { numRuns: 5, examples: [[['no-stream GET', 'call']]] });
    });

    it('does not arm the heartbeat off a rejected event-stream GET', async () => {
      const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
      const { port } = await startServer({ ...testBackendFactory, create: () => ({ initialize: async () => {}, listTools: async () => [], callTool }) });
      const { client, transport } = await connectNoStreamClient(port);
      expect((await sendRequest(port, { sessionId: transport.sessionId, accept: 'text/event-stream', protocolVersion: '0.0.0' })).statusCode).toBe(400);
      await client.callTool({ name: 'probe', arguments: {} });
      await vi.advanceTimersByTimeAsync(50);
      await client.callTool({ name: 'probe', arguments: {} });
      expect(callTool).toHaveBeenCalledTimes(2);
    });
  });
});
