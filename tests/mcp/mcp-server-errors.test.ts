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
import { Client, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client';
import { createServer, type ServerBackend } from '../../src/mcp/server.js';
import { InProcessTransport } from '../../src/mcp/inProcessTransport.js';
import { connectInProcessClient, textOf } from '../helpers/fixtures.js';

async function connectHeartbeatClient(backend: ServerBackend, pingHandler: () => object | Promise<object>, autoClose = true) {
  const server = createServer('Test', '1.0.0', backend, true);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  client.setRequestHandler('ping', pingHandler);
  if (autoClose)
    onTestFinished(() => client.close().catch(() => {}));
  await client.connect(new InProcessTransport(server));
  return { client, server };
}

describe('mcp server error mapping', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('maps ProtocolError to protocol rejections and ordinary errors to isError results', async () => {
    const protocolBackend = {
      initialize: vi.fn(async () => undefined),
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => { throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Tool "missing_tool" not found'); }),
    };
    const { client: protocolClient } = await connectInProcessClient(protocolBackend);
    await expect(protocolClient.callTool({ name: 'missing_tool', arguments: {} }))
        .rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });

    const errorBackend = {
      initialize: vi.fn(async () => undefined),
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => { throw new Error('tool execution exploded'); }),
    };
    const { client: errorClient } = await connectInProcessClient(errorBackend);
    const result = await errorClient.callTool({ name: 'some_tool', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result as { content?: { type: string; text?: string }[] })).toContain('tool execution exploded');
  });

  it('exposes server title and instructions to the client', async () => {
    const backend = { initialize: vi.fn(async () => undefined), listTools: vi.fn(async () => []), callTool: vi.fn(async () => ({ content: [] })) };
    const server = createServer('Test', '1.0.0', backend, false, { title: 'Test Title', instructions: 'Use the tools wisely.' });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    client.setRequestHandler('ping', () => ({}));
    onTestFinished(() => client.close().catch(() => {}));
    await client.connect(new InProcessTransport(server));
    expect(client.getInstructions()).toBe('Use the tools wisely.');
    expect(client.getServerVersion()).toMatchObject({ name: 'Test', title: 'Test Title' });
  });

  it.each(['reply', 'send'] as const)('closes the server when heartbeat ping %s never settles', async hangAt => {
    vi.stubEnv('PLAYWRIGHT_MCP_PING_TIMEOUT_MS', '20');
    const backend = { listTools: vi.fn(async () => []), callTool: vi.fn(async () => ({ content: [] })), serverClosed: vi.fn() };
    const { client, server } = await connectHeartbeatClient(backend, hangAt === 'reply' ? () => new Promise<object>(() => {}) : () => ({}));
    if (hangAt === 'send') {
      const transport = server.transport!;
      const send = transport.send.bind(transport);
      vi.spyOn(transport, 'send').mockImplementation((message, options) =>
        'method' in message && message.method === 'ping' ? new Promise<void>(() => {}) : send(message, options));
    }
    await client.callTool({ name: 'some_tool', arguments: {} });
    await vi.waitFor(() => expect(backend.serverClosed).toHaveBeenCalledTimes(1), { timeout: 1000, interval: 10 });
  });

  it('stops heartbeating instead of closing when the client rejects ping as method-not-found', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.stubEnv('PLAYWRIGHT_MCP_PING_TIMEOUT_MS', '1000');
    const backend = { initialize: vi.fn(async () => undefined), listTools: vi.fn(async () => []), callTool: vi.fn(async () => ({ content: [] })), serverClosed: vi.fn() };
    // An MCP 2026-07-28 client no longer implements `ping`.
    const pingHandler = vi.fn(() => { throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found'); });
    const { client } = await connectHeartbeatClient(backend, pingHandler);

    await client.callTool({ name: 'some_tool', arguments: {} });
    await vi.waitFor(() => expect(pingHandler).toHaveBeenCalledTimes(1), { timeout: 1000, interval: 10 });
    await vi.advanceTimersByTimeAsync(3200);
    expect(pingHandler).toHaveBeenCalledTimes(1);
    expect(backend.serverClosed).not.toHaveBeenCalled();

    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async calls => {
      const before = backend.callTool.mock.calls.length;
      for (const invoke of calls) {
        if (invoke)
          await client.callTool({ name: 'some_tool', arguments: {} });
        else
          await client.listTools();
      }
      expect(backend.callTool.mock.calls.length - before).toBe(calls.filter(Boolean).length);
      expect(pingHandler).toHaveBeenCalledTimes(1);
      expect(backend.serverClosed).not.toHaveBeenCalled();
    }), { numRuns: 6, examples: [[[true, false, true]]] });
    await vi.advanceTimersByTimeAsync(100);
    expect(pingHandler).toHaveBeenCalledTimes(1);
    expect(backend.serverClosed).not.toHaveBeenCalled();
  }, 10_000);

  it('keeps disabled heartbeats off and passes only a valid positive timeout to a ping', async () => {
    const blank = fc.constantFrom('', ' ', '\t');
    await fc.assert(fc.asyncProperty(fc.oneof(fc.integer({ min: -10, max: 90000 }).map(String), blank, fc.constant('not-a-timeout')), async configured => {
      vi.stubEnv('PLAYWRIGHT_MCP_PING_TIMEOUT_MS', configured);
      const backend = { initialize: async () => {}, listTools: async () => [], callTool: async () => ({ content: [] }) };
      const { client, server } = await connectHeartbeatClient(backend, () => ({}), false);
      const request = vi.spyOn(server, 'request');
      try {
        await client.callTool({ name: 'some_tool', arguments: {} });
        const timeout = configured.trim() && Number.isFinite(Number(configured)) ? Number(configured) : 5000;
        if (timeout <= 0)
          expect(request).not.toHaveBeenCalled();
        else
          expect(request).toHaveBeenCalledWith({ method: 'ping' }, expect.objectContaining({ timeout }));
      } finally {
        await client.close();
      }
    }), { numRuns: 24, examples: [['0'], ['  '], ['120000']] });
  });
});
