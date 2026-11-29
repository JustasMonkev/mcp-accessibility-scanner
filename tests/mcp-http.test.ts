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
import { EventEmitter } from 'events';
import crypto from 'crypto';
import dns from 'dns';
import http from 'http';
import net, { type Socket } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { BrowserSessionRegistry } from '../src/browserSessions.js';
import { resolveConfig } from '../src/config.js';
import { Context } from '../src/context.js';
import { httpAddressToString, installHttpTransport, legacySessionIdleTimeoutMs, startHttpServer } from '../src/mcp/http.js';

import type { ServerBackendFactory } from '../src/mcp/server.js';

const testBackendFactory: ServerBackendFactory = {
  name: 'test-http-backend',
  nameInConfig: 'test-http-backend',
  version: '0.0.0',
  create: () => ({
    async listTools() {
      return [];
    },
    async callTool() {
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  }),
};

const noStreamFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : undefined;
  const method = init?.method ?? request?.method;
  if (method === 'GET') {
    return await new Promise<Response>((_resolve, reject) => {
      (init?.signal ?? request?.signal)?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }
  return fetch(input, init);
};

describe('mcp http transport hardening', () => {
  const servers = new Set<http.Server>();

  afterEach(async () => {
    await Promise.all([...servers].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    servers.clear();
  });

  it('binds to localhost by default', async () => {
    const server = await startHttpServer({ port: 0 });
    servers.add(server);
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected TCP server address');

    expect(['127.0.0.1', '::1']).toContain(address.address);
  });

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
          const result = await new Promise<{ status: number | undefined, data: string }>((resolve, reject) => {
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
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }), { numRuns: 10, examples: [[undefined, [{ id: 'café', width: 1, length: false }, { id: 0, width: 5, length: true }]]] });
  });

  it('rejects immediately when startHttpServer receives an aborted signal and cleans up the abort listener after listen', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(startHttpServer({ port: 0 }, preAborted.signal)).rejects.toThrow('Aborted');

    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const server = await startHttpServer({ port: 0 }, controller.signal);
    servers.add(server);
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));

    controller.abort();
    expect(server.listening).toBe(true);
  });

  it('reports wildcard bind addresses without rewriting them to localhost', () => {
    expect(httpAddressToString({ address: '0.0.0.0', family: 'IPv4', port: 1234 })).toBe('http://0.0.0.0:1234');
    expect(httpAddressToString({ address: '::', family: 'IPv6', port: 1234 })).toBe('http://[::]:1234');
  });

  const probeFactory: ServerBackendFactory = {
    ...testBackendFactory,
    create: () => ({
      async listTools() {
        return [{ name: 'probe', description: 'Probe tool', inputSchema: { type: 'object' as const } }];
      },
      async callTool(name: string) {
        return { content: [{ type: 'text' as const, text: `called ${name}` }] };
      },
    }),
  };

  const failingFactory: ServerBackendFactory = {
    ...probeFactory,
    create: () => { throw new Error('private backend construction details'); },
  };

  async function startServer(serverBackendFactory = testBackendFactory, authToken?: string, host = '127.0.0.1') {
    const server = await startHttpServer({ host, port: 0 });
    servers.add(server);
    await installHttpTransport(server, serverBackendFactory, { authToken });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected TCP server address');
    return { server, port: address.port };
  }

  async function sendRequest(port: number, options?: { method?: string, path?: string, hostHeader?: string, origin?: string, sessionId?: string, accept?: string, protocolVersion?: string, body?: string, contentLength?: number, authorization?: string, agent?: http.Agent, onSocket?: (socket: Socket) => void }) {
    const headers: http.OutgoingHttpHeaders = {};
    if (options?.hostHeader)
      headers.host = options.hostHeader;
    if (options?.origin)
      headers.origin = options.origin;
    if (options?.sessionId)
      headers['mcp-session-id'] = options.sessionId;
    if (options?.accept)
      headers.accept = options.accept;
    if (options?.protocolVersion)
      headers['mcp-protocol-version'] = options.protocolVersion;
    if (options?.body)
      headers['content-type'] = 'application/json';
    if (options?.contentLength !== undefined)
      headers['content-length'] = String(options.contentLength);
    if (options?.authorization)
      headers.authorization = options.authorization;
    const response = await new Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: options?.path ?? '/mcp',
        method: options?.method ?? 'GET',
        agent: options?.agent,
        headers,
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      if (options?.onSocket)
        req.once('socket', options.onSocket);
      req.on('error', reject);
      req.end(options?.body);
    });
    return response;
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

  it('contains backend construction failures and serves subsequent requests', async () => {
    let failConstruction = true;
    const { server, port } = await startServer({
      ...probeFactory,
      create: () => {
        if (failConstruction)
          throw new Error('private backend construction details');
        return probeFactory.create();
      },
    });
    const requestHandler = server.listeners('request')[0];
    const escapedErrors: unknown[] = [];
    server.removeListener('request', requestHandler);
    server.on('request', (req, res) => {
      void Promise.resolve(requestHandler(req, res)).catch(error => {
        escapedErrors.push(error);
        res.statusCode = 599;
        res.end('Unhandled request rejection');
      });
    });
    const options = {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    };
    const failed = await sendRequest(port, options);
    expect(failed.statusCode).toBe(500);
    expect(JSON.parse(failed.body)).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: 1 });
    expect(escapedErrors).toEqual([]);

    failConstruction = false;
    const recovered = await sendRequest(port, options);
    expect(recovered.statusCode).toBe(200);
    expect(recovered.body).toContain('probe');
  });

  it.each([42, 0, 'request-id', ''])('correlates stateless setup errors with request ID %j', async id => {
    const { port } = await startServer(failingFactory);
    const failed = await sendRequest(port, {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }),
    });

    expect(failed.statusCode).toBe(500);
    expect(JSON.parse(failed.body)).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id });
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
      const response = await sendRequest(port, {
        method: 'POST', accept: 'application/json, text/event-stream', body: JSON.stringify(batch),
      });
      const expected = batch.flatMap(item => 'id' in item && 'method' in item ? [{
        id: item.id, jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' },
      }] : []);
      expect(response.statusCode).toBe(500);
      if (expected.length)
        expect(JSON.parse(response.body)).toEqual(expected);
      else
        expect(response.body).toBe('');
    }), { numRuns: 24, examples: [[[
      { jsonrpc: '2.0', id: 0, method: 'tools/list' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: '', method: 'tools/list' },
    ]]] });
  });

  it('correlates mixed batch setup errors without responding to notifications', async () => {
    const { port } = await startServer(failingFactory);
    const failed = await sendRequest(port, {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 0, method: 'tools/list' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: '', method: 'tools/list' },
      ]),
    });

    expect(failed.statusCode).toBe(500);
    expect(JSON.parse(failed.body)).toEqual([
      { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: 0 },
      { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: '' },
    ]);
  });

  it.each([false, true])('does not send JSON-RPC setup errors for notifications (batch: %j)', async batch => {
    const { port } = await startServer(failingFactory);
    const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const failed = await sendRequest(port, {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify(batch ? [notification, notification] : notification),
    });

    expect(failed.statusCode).toBe(500);
    expect(failed.body).toBe('');
  });

  it('does not answer posted JSON-RPC responses when setup fails', async () => {
    const { port } = await startServer(failingFactory);
    const failed = await sendRequest(port, {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
    });

    expect(failed.statusCode).toBe(500);
    expect(failed.body).toBe('');
  });

  it.each([
    { body: null, message: 'Bad Request: the request body is not a valid JSON-RPC message' },
    { body: [], message: 'Bad Request: empty JSON-RPC batch' },
    { body: { jsonrpc: '2.0', id: true, method: 'tools/list' }, message: 'Bad Request: the request body is not a valid JSON-RPC message' },
    { body: { jsonrpc: '2.0', id: null, method: 'tools/list' }, message: 'Bad Request: the request body is not a valid JSON-RPC message' },
  ])('preserves invalid-body rejection before backend setup for $body', async ({ body, message }) => {
    const { port } = await startServer(failingFactory);
    const failed = await sendRequest(port, {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify(body),
    });

    expect(failed.statusCode).toBe(400);
    expect(JSON.parse(failed.body)).toEqual({ jsonrpc: '2.0', error: { code: -32600, message }, id: null });
  });

  it.each([false, true])('preserves notification acceptance without setup failure (batch: %j)', async batch => {
    const { port } = await startServer(probeFactory);
    const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const response = await sendRequest(port, {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify(batch ? [notification, notification] : notification),
    });

    expect(response.statusCode).toBe(202);
    expect(response.body).toBe('');
  });

  it.each([true, null])('preserves the SDK invalid-message rejection for request ID %j', async id => {
    const { port } = await startServer(probeFactory);
    const response = await sendRequest(port, {
      method: 'POST',
      accept: 'application/json, text/event-stream',
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }),
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body)).toEqual({ jsonrpc: '2.0', error: { code: -32600, message: 'Bad Request: the request body is not a valid JSON-RPC message' }, id: null });
  });

  it.each(['declared', 'chunked'])('closes unread %s non-JSON uploads after setup failure', async framing => {
    const { port } = await startServer(failingFactory);
    const agent = new http.Agent({ keepAlive: true });
    let request: http.ClientRequest | undefined;
    let resolveClosed: (() => void) | undefined;
    const socketClosed = new Promise<void>(resolve => resolveClosed = resolve);
    try {
      const failed = await new Promise<{ statusCode: number, headers: http.IncomingHttpHeaders, body: string, complete: boolean }>((resolve, reject) => {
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
        request.once('socket', socket => socket.once('close', () => resolveClosed?.()));
        request.once('error', reject);
        request.setTimeout(2000, () => request?.destroy(new Error('Stalled setup-error response')));
        request.write('partial');
      });

      expect(failed.statusCode).toBe(500);
      expect(failed.headers.connection).toBe('close');
      expect(failed.complete).toBe(true);
      expect(JSON.parse(failed.body)).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      await socketClosed;
    } finally {
      request?.destroy();
      agent.destroy();
    }
  }, 3000);

  it('closes a partial response when transport handling fails after headers', async () => {
    const { server, port } = await startServer();
    const requestHandler = server.listeners('request')[0];
    const escapedErrors: unknown[] = [];
    server.removeListener('request', requestHandler);
    server.on('request', (req, res) => {
      void Promise.resolve(requestHandler(req, res)).catch(error => {
        escapedErrors.push(error);
        res.destroy();
      });
    });
    const handleRequest = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementationOnce(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ');
      throw new Error('Transport failed after response started');
    });
    try {
      await expect(fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        signal: AbortSignal.timeout(2000),
      }).then(response => response.text())).rejects.toThrow(/fetch failed|terminated/);
      expect(escapedErrors).toEqual([]);
    } finally {
      handleRequest.mockRestore();
    }
  });

  // Opens a request and resolves as soon as response headers arrive, then
  // aborts — needed for SSE streams that never end.
  async function openStream(port: number, options: { sessionId: string }) {
    return await new Promise<{ statusCode: number, headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'GET',
        headers: {
          'host': `127.0.0.1:${port}`,
          'mcp-session-id': options.sessionId,
          'accept': 'text/event-stream',
        },
      }, res => {
        resolve({ statusCode: res.statusCode ?? 0, headers: res.headers });
        res.destroy();
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('rejects disallowed host headers before routing', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, { hostHeader: `evil.example:${port}` });

    expect(response.statusCode).toBe(403);
    expect(response.body).toBe('Forbidden Host header');
  });

  it('rejects disallowed origin headers before routing', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      hostHeader: `localhost:${port}`,
      origin: 'https://evil.example',
    });

    expect(response.statusCode).toBe(403);
    expect(response.body).toBe('Forbidden Origin header');
  });

  it('rejects loopback origin aliases when the authority does not exactly match the host header', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      hostHeader: `localhost:${port}`,
      origin: `http://127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(403);
    expect(response.body).toBe('Forbidden Origin header');
  });

  it('rejects allowed origins when the authority does not exactly match the host header', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      hostHeader: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port + 1}`,
    });

    expect(response.statusCode).toBe(403);
    expect(response.body).toBe('Forbidden Origin header');
  });

  it('rejects allowed origins when the scheme does not match the host transport', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      hostHeader: `127.0.0.1:${port}`,
      origin: `https://127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(403);
    expect(response.body).toBe('Forbidden Origin header');
  });

  // A sessionless GET reaches method routing (past header validation), where
  // it is answered 405 like the SDK's own stateless mode answers non-POST.
  const methodNotAllowedBody = { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null };

  it('allows browser requests when origin authority exactly matches the host header', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      hostHeader: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(405);
    expect(JSON.parse(response.body)).toEqual(methodNotAllowedBody);
  });

  it('allows non-browser requests without an origin header', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      hostHeader: `127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(405);
    expect(JSON.parse(response.body)).toEqual(methodNotAllowedBody);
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

    it('serves the configured hostname with absent or matching HTTP origin', async () => {
      const { port } = await startNamedServer();
      for (const origin of [undefined, `http://mcp.example.test:${port}`]) {
        const response = await sendRequest(port, {
          method: 'POST',
          hostHeader: `mcp.example.test:${port}`,
          origin,
          accept: 'application/json, text/event-stream',
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(response.statusCode, JSON.stringify({ origin, response })).toBe(200);
        expect(response.body).toContain('probe');
      }
      const otherListener = await startServer();
      expect((await sendRequest(otherListener.port, { hostHeader: `mcp.example.test:${otherListener.port}` })).statusCode).toBe(403);
    });

    it('recognizes the configured internationalized listener across equivalent origin spellings', async () => {
      const { port } = await startNamedServer(undefined, 'MÜNCHEN.example');
      const label = fc.array(fc.boolean(), { minLength: 21, maxLength: 21 });
      await fc.assert(fc.asyncProperty(label, fc.boolean(), async (uppercase, withOrigin) => {
        const ascii = 'xn--mnchen-3ya.example';
        const hostName = Array.from(ascii, (char, i) => uppercase[i] ? char.toUpperCase() : char).join('');
        const allowed = await sendRequest(port, {
          hostHeader: `${hostName}:${port}`, origin: withOrigin ? `http://${ascii}:${port}` : undefined,
        });
        expect(allowed.statusCode).toBe(405);
        expect(JSON.parse(allowed.body)).toEqual(methodNotAllowedBody);
      }), { numRuns: 12 });
    });

    it('serves a configured Unicode hostname as its browser-serialized ASCII authority', async () => {
      const { port } = await startNamedServer(undefined, 'MÜNCHEN.example');
      const hostHeader = `xn--mnchen-3ya.example:${port}`;
      for (const origin of [undefined, `http://${hostHeader}`]) {
        const response = await sendRequest(port, {
          method: 'POST', hostHeader, origin,
          accept: 'application/json, text/event-stream',
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });
        expect(response.statusCode, JSON.stringify({ origin, response })).toBe(200);
        expect(response.body).toContain('probe');
      }
      expect((await sendRequest(port, { hostHeader: `unrelated.example:${port}` })).statusCode).toBe(403);
      expect((await sendRequest(port, { hostHeader, origin: `http://unrelated.example:${port}` })).statusCode).toBe(403);
    });

    it('does not trust other hosts or mismatched origins for a named listener', async () => {
      const { port } = await startNamedServer();
      const cases = [
        { hostHeader: `other.example.test:${port}` },
        { hostHeader: `mcp.example.test:${port}`, origin: `http://other.example.test:${port}` },
        { hostHeader: `mcp.example.test:${port}`, origin: `http://127.0.0.1:${port}` },
        { hostHeader: `mcp.example.test:${port}`, origin: `http://mcp.example.test:${port + 1}` },
        { hostHeader: `mcp.example.test:${port}`, origin: `https://mcp.example.test:${port}` },
      ];
      for (const headers of cases) {
        const response = await sendRequest(port, headers);
        expect(response.statusCode, JSON.stringify(headers)).toBe(403);
      }
    });

    it('still requires a Host header', async () => {
      const { port } = await startNamedServer();
      const statusCode = await new Promise<number | undefined>((resolve, reject) => {
        const request = http.get({ host: '127.0.0.1', port, path: '/mcp', setHost: false }, response => {
          response.resume();
          resolve(response.statusCode);
        });
        request.on('error', reject);
      });
      expect(statusCode).toBe(400);
    });

    it('keeps bearer authentication on a named loopback listener', async () => {
      const { port } = await startNamedServer('secret-token');
      const headers = { hostHeader: `mcp.example.test:${port}`, origin: `http://mcp.example.test:${port}` };
      expect((await sendRequest(port, headers)).statusCode).toBe(401);
      expect((await sendRequest(port, { ...headers, authorization: 'Bearer secret-token' })).statusCode).toBe(405);
    });
  });

  it('preserves bracketed IPv6 loopback Host and Origin authorities', async () => {
    const { port } = await startServer();
    const response = await sendRequest(port, { hostHeader: `[::1]:${port}`, origin: `http://[::1]:${port}` });
    expect(response.statusCode).toBe(405);
    expect(JSON.parse(response.body)).toEqual(methodNotAllowedBody);
  });

  it.each(['0.0.0.0', '::'])('keeps wildcard listener %s restricted to loopback hosts', async host => {
    const { port } = await startServer(testBackendFactory, undefined, host);
    expect((await sendRequest(port)).statusCode).toBe(405);
    for (const hostHeader of [`evil.example:${port}`, host === '::' ? `[::]:${port}` : `${host}:${port}`])
      expect((await sendRequest(port, { hostHeader })).statusCode).toBe(403);
  });

  describe('bearer token authentication', () => {
    async function postToolsList(port: number, authorization?: string) {
      return await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        accept: 'application/json, text/event-stream',
        authorization,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
    }

    it('rejects requests without an Authorization header when authToken is configured', async () => {
      const { port } = await startServer(probeFactory, 'secret-token');

      const response = await postToolsList(port);

      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
    });

    it('rejects requests with a wrong token', async () => {
      const { port } = await startServer(probeFactory, 'secret-token');

      const response = await postToolsList(port, 'Bearer wrong-token');

      expect(response.statusCode).toBe(401);
    });

    it('serves requests carrying the configured token', async () => {
      const { port } = await startServer(probeFactory, 'secret-token');

      const response = await postToolsList(port, 'Bearer secret-token');

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('probe');
    });

    it('accepts bearer scheme casing but compares the token exactly', async () => {
      const { port } = await startServer(probeFactory, 'secret-token');

      for (const scheme of ['bearer', 'BEARER', 'bEaReR']) {
        const response = await postToolsList(port, `${scheme} secret-token`);
        expect(response.statusCode, scheme).toBe(200);
      }
      const wrongCaseToken = await postToolsList(port, 'bearer Secret-token');
      expect(wrongCaseToken.statusCode).toBe(401);
    });

    it('rejects a blank token before installing the request handler', async () => {
      const server = await startHttpServer({ host: '127.0.0.1', port: 0 });
      servers.add(server);

      await expect(installHttpTransport(server, probeFactory, { authToken: '   ' }))
          .rejects.toThrow(/authToken.*blank/i);
    });

    it('rejects bearer auth on a non-loopback listener before attaching a handler', async () => {
      const server = await startHttpServer({ host: '127.0.0.1', port: 0 });
      servers.add(server);
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Expected TCP server address');
      vi.spyOn(server, 'address').mockReturnValue({ ...address, address: '0.0.0.0' });

      await expect(installHttpTransport(server, probeFactory, { authToken: 'secret-token' }))
          .rejects.toThrow(/loopback.*TLS reverse proxy/i);
      expect(server.listeners('request')).toHaveLength(0);
    });

    it('applies the same gate to sessionful initialize requests', async () => {
      const { port } = await startServer(testBackendFactory, 'secret-token');

      const response = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        accept: 'application/json, text/event-stream',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });

      expect(response.statusCode).toBe(401);
    });
  });

  it('answers sessionless non-POST methods with 405 like the SDK stateless mode', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      method: 'DELETE',
      hostHeader: `127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(405);
    expect(JSON.parse(response.body)).toEqual(methodNotAllowedBody);
  });

  it('does not expose the deprecated /sse endpoint', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      path: '/sse',
      hostHeader: `localhost:${port}`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe('Not found');
  });

  it('rejects session creation outside the canonical /mcp path', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      method: 'POST',
      path: '/not-mcp',
      hostHeader: `127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe('Not found');
  });

  it('accepts canonicalized /mcp paths before method validation', async () => {
    const { port } = await startServer();

    const response = await sendRequest(port, {
      path: '/mcp?trace=1',
      hostHeader: `127.0.0.1:${port}`,
    });

    expect(response.statusCode).toBe(405);
    expect(JSON.parse(response.body)).toEqual(methodNotAllowedBody);
  });

  // v1 session compatibility layer (Refs #166): until the v2 stateless
  // transport lands, POST without Mcp-Session-Id must initialize a session,
  // requests carrying the header must route to it, and unknown ids must 404.
  describe('v1 Mcp-Session-Id compatibility', () => {
    async function initializeSession(port: number, id: string | number = 1) {
      const response = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        accept: 'application/json, text/event-stream',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw-client', version: '1.0.0' } },
        }),
      });
      return response;
    }

    it.each([0, ''])('contains stateful backend construction failures for initialize ID %j', async id => {
      let failConstruction = true;
      const { port } = await startServer({
        ...probeFactory,
        create: () => {
          if (failConstruction)
            throw new Error('private stateful backend construction details');
          return probeFactory.create();
        },
      });
      const attemptedSessionId = '00000000-0000-4000-8000-000000000001';
      const randomUUID = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(attemptedSessionId);
      try {
        const failed = await initializeSession(port, id);
        expect(JSON.parse(failed.body)).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id });
        expect(failed.statusCode).toBe(500);
        expect(failed.headers['mcp-session-id']).toBeUndefined();

        const abandoned = await sendRequest(port, { sessionId: attemptedSessionId, accept: 'text/event-stream' });
        expect(abandoned.statusCode).toBe(404);
        expect(abandoned.body).toBe('Session not found');

        failConstruction = false;
        const recovered = await initializeSession(port, id);
        expect(recovered.statusCode).toBe(200);
        const sessionId = recovered.headers['mcp-session-id'];
        if (typeof sessionId !== 'string')
          throw new Error('Expected recovered stateful session');
        const ping = await sendRequest(port, {
          method: 'POST', sessionId, accept: 'application/json, text/event-stream',
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        });
        expect(ping.statusCode).toBe(200);
        const deleted = await sendRequest(port, { method: 'DELETE', sessionId });
        expect(deleted.statusCode).toBe(200);
      } finally {
        randomUUID.mockRestore();
      }
    });

    it('disposes the stateful backend when transport startup rejects', async () => {
      const closedBackends: string[] = [];
      const { port } = await startServer({
        ...probeFactory,
        create: () => ({ ...probeFactory.create(), serverClosed: () => closedBackends.push('stateful') }),
      });
      const start = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, 'start').mockRejectedValueOnce(new Error('private stateful transport startup details'));
      try {
        const failed = await initializeSession(port, 'startup');
        expect(failed.statusCode).toBe(500);
        expect(JSON.parse(failed.body)).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: 'startup' });
        expect(failed.headers['mcp-session-id']).toBeUndefined();
        expect(closedBackends).toEqual(['stateful']);
      } finally {
        start.mockRestore();
      }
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
      const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw-client', version: '1.0.0' } } };
      const rejected = await sendRequest(port, {
        method: 'POST', accept,
        body: JSON.stringify(batch ? [initialize, { jsonrpc: '2.0', id: 2, method: 'ping' }] : initialize),
      });

      expect(rejected.statusCode).toBe(statusCode);
      expect(rejected.headers['mcp-session-id']).toBeUndefined();
      expect(activeBackends).toBe(0);
    });

    it('returns 404 for an unknown session id', async () => {
      const { port } = await startServer();

      const response = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        sessionId: 'no-such-session',
        accept: 'application/json, text/event-stream',
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });

      expect(response.statusCode).toBe(404);
      expect(response.body).toBe('Session not found');
    });

    it('initializes a new session on POST without a session id and routes follow-ups by header', async () => {
      const { port } = await startServer();

      const initResponse = await initializeSession(port);
      expect(initResponse.statusCode).toBe(200);
      const sessionId = initResponse.headers['mcp-session-id'];
      expect(typeof sessionId).toBe('string');

      const notifyResponse = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        sessionId: sessionId as string,
        accept: 'application/json, text/event-stream',
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect(notifyResponse.statusCode).toBe(202);

      const pingResponse = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        sessionId: sessionId as string,
        accept: 'application/json, text/event-stream',
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(pingResponse.statusCode).toBe(200);
    });

    it('opens the standalone event stream on GET with Accept: text/event-stream', async () => {
      const { port } = await startServer();

      const initResponse = await initializeSession(port);
      const sessionId = initResponse.headers['mcp-session-id'] as string;

      const stream = await openStream(port, { sessionId });
      expect(stream.statusCode).toBe(200);
      expect(stream.headers['content-type']).toContain('text/event-stream');
    });

    it('forgets the session when the client terminates it', async () => {
      const { port } = await startServer();

      const initResponse = await initializeSession(port);
      const sessionId = initResponse.headers['mcp-session-id'] as string;

      const deleteResponse = await sendRequest(port, {
        method: 'DELETE',
        hostHeader: `127.0.0.1:${port}`,
        sessionId,
        accept: 'application/json, text/event-stream',
      });
      expect(deleteResponse.statusCode).toBe(200);

      const afterDelete = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        sessionId,
        accept: 'application/json, text/event-stream',
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      });
      expect(afterDelete.statusCode).toBe(404);
      expect(afterDelete.body).toBe('Session not found');
    });

    // A client that initializes, lists tools and disappears without DELETE
    // never starts the heartbeat (it waits for a tool call and the optional
    // event stream), so idle legacy sessions need their own expiry.
    describe('idle expiry', () => {
      async function startTrackedServer() {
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
        const response = await sendRequest(port, {
          method: 'POST', sessionId, accept: 'application/json, text/event-stream', body: JSON.stringify(message),
        });
        await settle();
        return response;
      }

      async function initializeAndList(port: number) {
        const init = await initializeSession(port);
        const sessionId = init.headers['mcp-session-id'];
        if (typeof sessionId !== 'string')
          throw new Error('Expected an initialized session');
        expect((await post(port, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode).toBe(202);
        const listed = await post(port, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
        expect(listed.statusCode).toBe(200);
        expect(listed.body).toContain('probe');
        return sessionId;
      }

      afterEach(() => {
        vi.useRealTimers();
      });

      it('extends each legacy session from its own last request, without keeping idle siblings alive', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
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

      it('expires a session that initialized and listed tools, then disappeared without DELETE', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { port, backends } = await startTrackedServer();
        const sessionId = await initializeAndList(port);
        expect(backends.closed).toBe(0);

        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - 1);
        expect(backends.closed).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        await settle();
        expect(backends.closed).toBe(1);

        vi.useRealTimers();
        const afterExpiry = await sendRequest(port, {
          method: 'POST', sessionId, accept: 'application/json, text/event-stream',
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
        });
        expect(afterExpiry.statusCode).toBe(404);
        expect(afterExpiry.body).toBe('Session not found');
      });

      it('restarts the idle window on activity and holds the session while its event stream is open', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { port, backends } = await startTrackedServer();
        const sessionId = await initializeAndList(port);

        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - 1000);
        expect((await post(port, sessionId, { jsonrpc: '2.0', id: 3, method: 'ping' })).statusCode).toBe(200);
        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - 1000);
        expect(backends.closed).toBe(0);

        const stream = await new Promise<{ statusCode: number, close: () => void }>((resolve, reject) => {
          const req = http.request({
            host: '127.0.0.1', port, path: '/mcp', method: 'GET',
            headers: { 'host': `127.0.0.1:${port}`, 'mcp-session-id': sessionId, 'accept': 'text/event-stream' },
          }, res => resolve({ statusCode: res.statusCode ?? 0, close: () => req.destroy() }));
          req.on('error', reject);
          req.end();
        });
        expect(stream.statusCode).toBe(200);
        await settle();
        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs * 2);
        expect(backends.closed).toBe(0);

        // Once the client is gone the idle window starts from its disconnect.
        stream.close();
        await settle();
        await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs - 1);
        expect(backends.closed).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        await settle();
        expect(backends.closed).toBe(1);
      });

      it('stops the idle timer once the client terminates the session', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { port, backends } = await startTrackedServer();
        const sessionId = await initializeAndList(port);

        const close = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close');
        try {
          const deleted = await sendRequest(port, { method: 'DELETE', sessionId });
          expect(deleted.statusCode).toBe(200);
          await settle();
          expect(backends.closed).toBe(1);
          const closesAfterDelete = close.mock.calls.length;

          await vi.advanceTimersByTimeAsync(legacySessionIdleTimeoutMs * 2);
          await settle();
          expect(close.mock.calls.length).toBe(closesAfterDelete);
          expect(backends.closed).toBe(1);
        } finally {
          close.mockRestore();
        }
      });
    });
  });

  // Clients on the MCP 2026-07-28 revision never send `initialize` — their
  // first POST is already tools/list or tools/call. The v1 stateful transport
  // would reject that with "Server not initialized", so sessionless
  // non-initialize POSTs must be dispatched statelessly instead. Refs #166.
  describe('handshake-free requests', () => {
    async function postJson(port: number, message: unknown) {
      return await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        accept: 'application/json, text/event-stream',
        body: JSON.stringify(message),
      });
    }

    // The stateless transport answers in SSE framing by default; a direct
    // JSON body is also accepted for robustness.
    function jsonRpcMessages(response: { headers: http.IncomingHttpHeaders, body: string }): any[] {
      if (response.headers['content-type']?.includes('application/json'))
        return [JSON.parse(response.body)];
      return response.body
          .split('\n\n')
          .map(chunk => chunk
              .split('\n')
              .filter(line => line.startsWith('data: '))
              .map(line => line.slice('data: '.length))
              .join(''))
          .filter(Boolean)
          .map(data => JSON.parse(data));
    }

    function resultOf(response: { statusCode: number, headers: http.IncomingHttpHeaders, body: string }, id: number): any {
      expect(response.statusCode).toBe(200);
      const message = jsonRpcMessages(response).find(m => m.id === id);
      expect(message?.error).toBeUndefined();
      expect(message?.result).toBeDefined();
      return message.result;
    }

    it('serves tools/list on a first POST without initialize', async () => {
      const { port } = await startServer(probeFactory);

      const response = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

      const result = resultOf(response, 1);
      expect(result.tools).toEqual([expect.objectContaining({ name: 'probe' })]);
      // Stateless: no session is minted for handshake-free clients.
      expect(response.headers['mcp-session-id']).toBeUndefined();
    });

    it('executes tools/call on a first POST without initialize', async () => {
      const { port } = await startServer(probeFactory);

      const response = await postJson(port, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'probe', arguments: {} },
      });

      const result = resultOf(response, 7);
      expect(result.content).toEqual([{ type: 'text', text: 'called probe' }]);
      expect(response.headers['mcp-session-id']).toBeUndefined();
    });

    it('answers malformed JSON with the SDK parse-error response', async () => {
      const { port } = await startServer(probeFactory);

      const response = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        accept: 'application/json, text/event-stream',
        body: '{ not json',
      });

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body)).toEqual({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: Invalid JSON' }, id: null });
    });

    it('rejects oversized bodies with 413 before buffering them', async () => {
      // readJsonBody buffers sessionless JSON POSTs in user land, so it must
      // enforce the message-size cap itself: without one, a single large (or
      // slow) request holds arbitrary memory, multiplied by concurrency.
      const { port } = await startServer(probeFactory);
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      let firstSocket: Socket | undefined;
      try {
        const response = await new Promise<{ statusCode: number, body: string }>((resolve, reject) => {
          let responseResult: { statusCode: number, body: string } | undefined;
          let responseStarted = false;
          let requestClosed = false;
          const maybeResolve = () => {
            if (responseResult && requestClosed)
              resolve(responseResult);
          };
          const req = http.request({
            host: '127.0.0.1',
            port,
            path: '/mcp',
            method: 'POST',
            agent,
            headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
          }, res => {
            responseStarted = true;
            const chunks: Buffer[] = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
              if (!res.complete) {
                reject(new Error('413 response ended before it was complete'));
                return;
              }
              responseResult = { statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') };
              maybeResolve();
            });
            res.on('error', reject);
          });
          req.once('socket', socket => firstSocket = socket);
          req.on('error', reject);
          req.on('close', () => {
            if (!responseStarted) {
              reject(new Error('Request closed before the 413 response started'));
              return;
            }
            requestClosed = true;
            maybeResolve();
          });
          // Stream 11 MB chunked (no Content-Length) to exercise the byte
          // counter, not the header short-circuit.
          const filler = Buffer.alloc(64 * 1024, 'a');
          let sent = 0;
          req.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"');
          const pump = () => {
            while (sent < 11 * 1024 * 1024) {
              sent += filler.length;
              if (!req.write(filler)) {
                req.once('drain', pump);
                return;
              }
            }
            req.end('"}');
          };
          pump();
        });

        expect(response.statusCode).toBe(413);
        expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32600 } });
        expect(firstSocket).toBeDefined();

        let followUpSocket: Socket | undefined;
        const followUp = await sendRequest(port, {
          method: 'POST',
          agent,
          onSocket: socket => followUpSocket = socket,
          accept: 'application/json, text/event-stream',
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        });
        resultOf(followUp, 2);
        expect(followUpSocket).toBe(firstSocket);
      } finally {
        agent.destroy();
      }
    });

    it('delivers 413 before closing a large chunked upload', async () => {
      const { server, port } = await startServer(probeFactory);
      const requestCompleted = new Promise<boolean>(resolve => {
        server.once('request', request => request.once('close', () => resolve(request.complete)));
      });
      const client = net.connect(port, '127.0.0.1');
      try {
        const responseChunks: Buffer[] = [];
        const response = new Promise<string>((resolve, reject) => {
          client.on('data', chunk => responseChunks.push(chunk));
          client.once('error', reject);
          client.once('close', () => resolve(Buffer.concat(responseChunks).toString('utf8')));
        });
        client.pause();
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => reject(error);
          client.once('error', onError);
          client.once('connect', () => {
            client.off('error', onError);
            resolve();
          });
        });
        client.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`);
        const filler = Buffer.alloc(64 * 1024, 'a');
        const chunkHeader = `${filler.length.toString(16)}\r\n`;
        for (let sent = 0; sent < 21 * 1024 * 1024; sent += filler.length) {
          client.write(chunkHeader);
          client.write(filler);
          client.write('\r\n');
        }
        client.end('0\r\n\r\n');
        setTimeout(() => client.resume(), 100);

        expectCompleteRaw413(await response);
        expect(await requestCompleted).toBe(true);
      } finally {
        client.destroy();
      }
    });

    it('closes a chunked upload at the exact discard limit', async () => {
      const { server, port } = await startServer(probeFactory);
      const requestCompleted = new Promise<boolean>(resolve => {
        server.once('request', request => request.once('close', () => resolve(request.complete)));
      });
      const client = net.connect(port, '127.0.0.1');
      try {
        await new Promise<void>((resolve, reject) => {
          client.once('error', reject);
          client.once('connect', resolve);
        });
        const responseChunks: Buffer[] = [];
        const response = new Promise<string>((resolve, reject) => {
          client.on('data', chunk => responseChunks.push(chunk));
          client.once('error', reject);
          client.once('close', () => resolve(Buffer.concat(responseChunks).toString('utf8')));
        });
        const writeChunk = async (chunk: Buffer) => {
          if (!client.write(`${chunk.length.toString(16)}\r\n`))
            await new Promise<void>(resolve => client.once('drain', resolve));
          if (!client.write(chunk))
            await new Promise<void>(resolve => client.once('drain', resolve));
          if (!client.write('\r\n'))
            await new Promise<void>(resolve => client.once('drain', resolve));
        };
        client.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`);
        await writeChunk(Buffer.alloc(10 * 1024 * 1024, 'a'));
        await writeChunk(Buffer.from('a'));
        await writeChunk(Buffer.alloc(10 * 1024 * 1024, 'a'));
        client.end('0\r\n\r\n');

        expectCompleteRaw413(await response);
        expect(await requestCompleted).toBe(true);
      } finally {
        client.destroy();
      }
    }, 3000);

    it('delivers 413 when an oversized chunked upload stalls', async () => {
      const { port } = await startServer(probeFactory);
      const client = net.connect(port, '127.0.0.1');
      try {
        await new Promise<void>((resolve, reject) => {
          client.once('error', reject);
          client.once('connect', resolve);
        });
        const responseChunks: Buffer[] = [];
        const response = new Promise<string>((resolve, reject) => {
          client.on('data', chunk => responseChunks.push(chunk));
          client.once('error', reject);
          client.once('close', () => resolve(Buffer.concat(responseChunks).toString('utf8')));
        });
        client.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`);
        const body = Buffer.alloc(10 * 1024 * 1024 + 1, 'a');
        client.write(`${body.length.toString(16)}\r\n`);
        client.write(body);
        client.write('\r\n');

        expectCompleteRaw413(await response);
      } finally {
        client.destroy();
      }
    }, 4000);

    it('rejects a declared oversize from its Content-Length without reading the body', async () => {
      const { port } = await startServer(probeFactory);

      const response = await sendRequest(port, {
        method: 'POST',
        hostHeader: `127.0.0.1:${port}`,
        accept: 'application/json, text/event-stream',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        contentLength: 11 * 1024 * 1024,
      });

      expect(response.statusCode).toBe(413);
      expect(response.headers.connection).toBe('close');
      expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32600 } });
    });

    it('serves handshake-free requests with the factory\'s stateless backend variant', async () => {
      // Per-request backends are torn down with the response; the factory can
      // shape them for that lifecycle (disposable browser profile). Stateful
      // initialize-handshake sessions must keep using create().
      const create = vi.fn(() => probeFactory.create());
      const createStateless = vi.fn(() => probeFactory.create());
      const { port } = await startServer({ ...probeFactory, create, createStateless });

      const response = await postJson(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      resultOf(response, 1);
      expect(createStateless).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();

      const initResponse = await postJson(port, {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw-client', version: '1.0.0' } },
      });
      expect(initResponse.statusCode).toBe(200);
      expect(create).toHaveBeenCalledTimes(1);
      expect(createStateless).toHaveBeenCalledTimes(1);
    });

    it('runs stateless default contexts in disposable browser-session profiles', async () => {
      // Handshake-free tools/call POSTs without a browserSessionId each mint a
      // per-request default context. Unflagged, parallel requests raced on
      // the stable persistent profile ("Browser is already in use"); flagged
      // like explicit sessions they get disposable profiles — a context torn
      // down at response end gains nothing from the stable profile anyway.
      const config = await resolveConfig({});
      const createBrowserContext = vi.fn(async (..._args: any[]) => {
        const browserContext: any = new EventEmitter();
        browserContext.newPage = vi.fn(async () => {
          // Like Playwright, announce the page through 'page' so its tab registers.
          const page = Object.assign(new EventEmitter(), { setDefaultNavigationTimeout: vi.fn(), setDefaultTimeout: vi.fn(), url: () => 'about:blank' });
          browserContext.emit('page', page);
          return page;
        });
        browserContext.pages = vi.fn().mockReturnValue([]);
        browserContext.route = vi.fn().mockResolvedValue(undefined);
        return { browserContext, close: vi.fn().mockResolvedValue(undefined) };
      });
      const sessionRegistry = new BrowserSessionRegistry();
      const factory: ServerBackendFactory = {
        ...testBackendFactory,
        create: () => new BrowserServerBackend(config, { createContext: createBrowserContext }, sessionRegistry),
        createStateless: () => new BrowserServerBackend(config, { createContext: createBrowserContext }, sessionRegistry, { ephemeralDefaultContext: true }),
      };
      const { port } = await startServer(factory);

      try {
        const response = await postJson(port, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_tabs', arguments: { action: 'list' } },
        });
        const result = resultOf(response, 1);
        expect(result.isError).not.toBe(true);
        expect(createBrowserContext).toHaveBeenCalledTimes(1);
        expect(createBrowserContext.mock.calls[0][2]).toMatchObject({ browserSession: true });
      } finally {
        await Context.disposeAll();
      }
    });

    it('resolves browser session handles across handshake-free requests', async () => {
      // Each handshake-free request gets a fresh backend, so cross-request
      // browser state must travel via the browser_session_open handles: the
      // registry shared by the factory has to route the second request's
      // browserSessionId to the context the first request created.
      const config = await resolveConfig({});
      const createBrowserContext = vi.fn(async () => {
        const browserContext: any = new EventEmitter();
        browserContext.newPage = vi.fn(async () => {
          // Like Playwright, announce the page through 'page' so its tab registers.
          const page = Object.assign(new EventEmitter(), { setDefaultNavigationTimeout: vi.fn(), setDefaultTimeout: vi.fn(), url: () => 'about:blank' });
          browserContext.emit('page', page);
          return page;
        });
        browserContext.pages = vi.fn().mockReturnValue([]);
        browserContext.route = vi.fn().mockResolvedValue(undefined);
        return { browserContext, close: vi.fn().mockResolvedValue(undefined) };
      });
      const sessionRegistry = new BrowserSessionRegistry();
      const factory: ServerBackendFactory = {
        ...testBackendFactory,
        create: () => new BrowserServerBackend(config, { createContext: createBrowserContext }, sessionRegistry),
      };
      const { port } = await startServer(factory);

      try {
        const openResponse = await postJson(port, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_session_open', arguments: {} },
        });
        const openResult = resultOf(openResponse, 1);
        expect(openResult.isError).not.toBe(true);
        const browserSessionId = openResult.structuredContent?.browserSessionId;
        expect(browserSessionId).toMatch(/^bs_/);

        const listResponse = await postJson(port, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_tabs', arguments: { action: 'list', browserSessionId } },
        });
        const listResult = resultOf(listResponse, 2);
        expect(listResult.isError).not.toBe(true);
        // The handle routed to the session's one context — resolved, not
        // recreated, by the second request's fresh backend.
        expect(createBrowserContext).toHaveBeenCalledTimes(1);
      } finally {
        await Context.disposeAll();
      }
    });
  });

  // Requests carrying the 2026-07-28 per-request `_meta` envelope are served
  // by the SDK's native modern endpoint (`createMcpHandler`), not the 2025
  // transports: `server/discover` is answered, results are stamped with
  // `resultType` and the SEP-2549 cache fields, and the SEP-2243 standard
  // headers are validated. Refs #165, #166.
  describe('MCP 2026-07-28 modern serving', () => {
    const envelope = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'raw-modern', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };

    async function modernPost(port: number, body: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          ...headers,
        },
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
      expect(json).toEqual({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id });
    });

    it('serves a modern-mode v2 client end to end without initialize or a session', async () => {
      const serverClosed = vi.fn();
      const { port } = await startServer({
        ...probeFactory,
        create: () => ({ ...probeFactory.create(), serverClosed }),
      });

      const client = new Client({ name: 'modern-client', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
      try {
        await client.connect(transport);
        expect(client.getProtocolEra()).toBe('modern');
        // server/discover was answered (SDK-built from the server identity
        // and capabilities) — a 2025-only endpoint would fail the pin.
        expect(client.getDiscoverResult()?.supportedVersions).toContain('2026-07-28');

        const tools = await client.listTools();
        expect(tools.tools).toEqual([expect.objectContaining({ name: 'probe' })]);

        const result = await client.callTool({ name: 'probe', arguments: {} });
        expect(result.content).toEqual([{ type: 'text', text: 'called probe' }]);

        // Stateless: no session id was ever minted.
        expect(transport.sessionId).toBeUndefined();
      } finally {
        await client.close();
      }
      // Each modern request was served by a disposable per-request server
      // whose backend was torn down once the exchange finished.
      await vi.waitFor(() => expect(serverClosed.mock.calls.length).toBeGreaterThanOrEqual(2));
    });

    it('stamps resultType and the advertised cache hint on tools/list', async () => {
      const { port } = await startServer({
        ...probeFactory,
        toolListCacheHint: { ttlMs: 3600000, cacheScope: 'private' },
      });

      const { statusCode, json } = await modernPost(port,
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope } },
          { 'Mcp-Method': 'tools/list', 'Mcp-Name': 'raw-modern' });

      expect(statusCode).toBe(200);
      expect(json.result.resultType).toBe('complete');
      expect(json.result.ttlMs).toBe(3600000);
      expect(json.result.cacheScope).toBe('private');
      expect(json.result.tools).toEqual([expect.objectContaining({ name: 'probe' })]);
    });

    it('defaults to an uncacheable tools/list when no hint is configured', async () => {
      // Backends with a runtime-mutable tool list (proxy context switch,
      // VS Code host) advertise no hint, which must surface as ttlMs: 0.
      const { port } = await startServer(probeFactory);

      const { statusCode, json } = await modernPost(port,
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope } },
          { 'Mcp-Method': 'tools/list', 'Mcp-Name': 'raw-modern' });

      expect(statusCode).toBe(200);
      expect(json.result.ttlMs).toBe(0);
      expect(json.result.cacheScope).toBe('private');
    });

    it('suppresses toolListCacheHint when the backend declares dynamicToolList', async () => {
      const { port } = await startServer({
        ...probeFactory,
        toolListCacheHint: { ttlMs: 3600000, cacheScope: 'private' },
        create: () => ({
          ...probeFactory.create(),
          dynamicToolList: true,
        }),
      });

      const { statusCode, json } = await modernPost(port,
          { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope } },
          { 'Mcp-Method': 'tools/list', 'Mcp-Name': 'raw-modern' });

      expect(statusCode).toBe(200);
      expect(json.result.ttlMs).toBe(0);
      expect(json.result.cacheScope).toBe('private');
    });

    it('rejects modern POSTs with missing or mismatched standard headers', async () => {
      const { port } = await startServer(probeFactory);

      const mismatch = await modernPost(port,
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: envelope } },
          { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'raw-modern' });
      expect(mismatch.statusCode).toBe(400);
      expect(mismatch.json.error.code).toBe(-32020);

      const missing = await modernPost(port,
          { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: envelope } });
      expect(missing.statusCode).toBe(400);
      expect(missing.json.error.code).toBe(-32020);

      const emptyVersion = await modernPost(port,
          { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: envelope } },
          { 'Mcp-Method': 'tools/list', 'MCP-Protocol-Version': '' });
      expect(emptyVersion.statusCode).toBe(400);
      expect(emptyVersion.json.error.code).toBe(-32020);
    });
  });

  // Roots are deprecated in MCP 2026-07-28 (SEP-2577); the server must not
  // fetch them even from a client that still advertises the capability, and
  // the first tool call must be served without waiting for the standalone
  // event stream (the old listRoots round-trip needed it). Refs #169.
  it('keeps POST-only sessions alive without the event stream or roots', async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const initialize = vi.fn(async () => undefined);
    const { port } = await startServer({
      ...testBackendFactory,
      create: () => ({
        initialize,
        async listTools() {
          return [];
        },
        callTool,
      }),
    });

    const listRoots = vi.fn(() => ({ roots: [{ uri: 'file:///workspace', name: 'workspace' }] }));
    // Never open the standalone GET stream: server-to-client requests such as
    // listRoots could not be delivered, so a tool call only succeeds if the
    // server no longer performs any.
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: { roots: {} } });
    client.setRequestHandler('roots/list', listRoots);
    client.setRequestHandler('ping', () => ({}));
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { fetch: noStreamFetch });
    const previousPingTimeout = process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS;
    process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS = '20';

    try {
      await client.connect(transport);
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
        await new Promise(resolve => setTimeout(resolve, 50));
        await client.callTool({ name: 'probe', arguments: {} });
        expect(callTool).toHaveBeenCalledTimes(before + actions.filter(action => action === 'call').length + 1);
        expect(listRoots).not.toHaveBeenCalled();
        expect(initialize).toHaveBeenCalledTimes(1);
      }), { numRuns: 5, examples: [[['no-stream GET', 'call']]] });
    } finally {
      if (previousPingTimeout === undefined)
        delete process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS;
      else
        process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS = previousPingTimeout;
      await client.close();
    }
  });

  it('does not arm the heartbeat off a rejected event-stream GET', async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const { port } = await startServer({
      ...testBackendFactory,
      create: () => ({
        async initialize() {},
        async listTools() {
          return [];
        },
        callTool,
      }),
    });

    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    client.setRequestHandler('ping', () => ({}));
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { fetch: noStreamFetch });
    const previousPingTimeout = process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS;
    process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS = '20';

    try {
      await client.connect(transport);

      const rejectedStream = await sendRequest(port, {
        sessionId: transport.sessionId,
        accept: 'text/event-stream',
        protocolVersion: '0.0.0',
      });
      expect(rejectedStream.statusCode).toBe(400);

      await client.callTool({ name: 'probe', arguments: {} });
      await new Promise(resolve => setTimeout(resolve, 50));
      await client.callTool({ name: 'probe', arguments: {} });
      expect(callTool).toHaveBeenCalledTimes(2);
    } finally {
      if (previousPingTimeout === undefined)
        delete process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS;
      else
        process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS = previousPingTimeout;
      await client.close();
    }
  });
});
