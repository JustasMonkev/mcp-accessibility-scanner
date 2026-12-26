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
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { isJSONRPCResponse, type JSONRPCResponse } from '@modelcontextprotocol/server';
import { createServer, type ServerBackend } from '@/mcp/server';
import { InProcessTransport } from '@/mcp/inProcessTransport';

function createBackend() {
  return {
    initialize: vi.fn<NonNullable<ServerBackend['initialize']>>(async () => undefined),
    listTools: vi.fn(async () => []),
    callTool: vi.fn<ServerBackend['callTool']>(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
  };
}

// Drives the server over raw JSON-RPC, deliberately skipping the
// initialize/initialized handshake — the way an MCP 2026-07-28 client behaves.
async function startRawClient(backend: ServerBackend) {
  const server = createServer('Test', '1.0.0', backend, false);
  const transport = new InProcessTransport(server);
  const pending = new Map<number, (response: JSONRPCResponse) => void>();
  transport.onmessage = message => {
    if (isJSONRPCResponse(message) && typeof message.id === 'number')
      pending.get(message.id)?.(message);
  };
  await transport.start();
  const sendRequest = async (id: number, method: string, params?: Record<string, unknown>) => {
    const { promise, resolve } = Promise.withResolvers<JSONRPCResponse>();
    pending.set(id, resolve);
    try {
      await transport.send({ jsonrpc: '2.0', id, method, params });
      return await promise;
    } finally {
      pending.delete(id);
    }
  };
  return { transport, sendRequest };
}

describe('in-process MCP transport', () => {
  it('rejects requests outside the connection lifetime and closes the server once', async () => {
    const serverClosed = vi.fn();
    const backend = { ...createBackend(), serverClosed };
    const transport = new InProcessTransport(createServer('Test', '1.0.0', backend, false));
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/list' } as const;

    await expect(transport.send(request)).rejects.toThrow('Transport not connected');
    await transport.start();
    try {
      await expect(transport.start()).rejects.toThrow('already started');
    } finally {
      await transport.close();
    }

    await transport.close();
    expect(serverClosed).toHaveBeenCalledTimes(1);
    await expect(transport.send(request)).rejects.toThrow('Transport not connected');
    expect(backend.listTools).not.toHaveBeenCalled();
  });
});

describe('mcp server lazy initialization', () => {
  it('serves tools/call without any handshake instead of hanging', async () => {
    const backend = createBackend();
    const { transport, sendRequest } = await startRawClient(backend);
    try {
      const response = await sendRequest(1, 'tools/call', { name: 'some_tool', arguments: {} });
      expect(response).toMatchObject({ result: { content: [{ type: 'text', text: 'ok' }] } });
      expect(backend.initialize).toHaveBeenCalledTimes(1);
      // No handshake means no client info.
      expect(backend.initialize.mock.calls[0][1]).toEqual({ name: 'unknown', version: 'unknown' });
      expect(backend.callTool).toHaveBeenCalledWith('some_tool', {}, expect.anything());
    } finally {
      await transport.close();
    }
  });

  it('still initializes from the handshake with the client identity', async () => {
    const backend = createBackend();
    const server = createServer('Test', '1.0.0', backend, false);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new InProcessTransport(server));
    try {
      const { tools } = await client.listTools();
      expect(tools).toEqual([]);
      await client.callTool({ name: 'some_tool', arguments: {} });
      // The handshake path and the request path share one initialization.
      expect(backend.initialize).toHaveBeenCalledTimes(1);
      expect(backend.initialize.mock.calls[0][1]).toMatchObject({ name: 'test-client', version: '1.0.0' });
    } finally {
      await client.close();
    }
  });

  it('shares each lazy-init attempt across a mixed burst and retries only failed attempts', async () => {
    const burst = fc.array(fc.constantFrom('tools/list', 'tools/call'), { minLength: 1, maxLength: 7 });
    await fc.assert(fc.asyncProperty(burst, fc.integer({ min: 0, max: 3 }), async (methods, failures) => {
      const backend = createBackend();
      const { transport, sendRequest } = await startRawClient(backend);
      let id = 0;
      try {
        for (let attempt = 0; attempt <= failures; attempt++) {
          const gate = Promise.withResolvers<undefined>();
          backend.initialize.mockImplementationOnce(() => gate.promise);
          const responses = methods.map(method => sendRequest(++id, method, method === 'tools/call' ? { name: 'some_tool', arguments: {} } : undefined));
          await new Promise(resolve => setImmediate(resolve));
          expect(backend.initialize).toHaveBeenCalledTimes(attempt + 1);
          if (attempt < failures)
            gate.reject(new Error('backend offline'));
          else
            gate.resolve(undefined);
          const results = await Promise.all(responses);
          for (const [index, result] of results.entries()) {
            if (attempt < failures) {
              expect(result).not.toHaveProperty('result');
              expect(result).toMatchObject({ error: { message: expect.stringContaining('backend offline') } });
            } else {
              expect(result).toHaveProperty('result', methods[index] === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'ok' }] });
            }
          }
        }
        expect(await sendRequest(++id, 'tools/list')).toHaveProperty('result', { tools: [] });
        expect(backend.initialize).toHaveBeenCalledTimes(failures + 1);
        expect(backend.callTool).toHaveBeenCalledTimes(methods.filter(method => method === 'tools/call').length);
      } finally {
        await transport.close();
      }
    }), { numRuns: 24, examples: [[['tools/list'], 0], [['tools/call', 'tools/call', 'tools/list'], 0], [['tools/list', 'tools/call'], 1]] });
  });
});
