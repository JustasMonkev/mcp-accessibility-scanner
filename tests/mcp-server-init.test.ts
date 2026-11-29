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
import { createServer } from '../src/mcp/server.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';

import type { JSONRPCResultResponse } from '@modelcontextprotocol/server';

function createBackend() {
  return {
    initialize: vi.fn(async () => undefined),
    listTools: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
  };
}

// Drives the server over raw JSON-RPC, deliberately skipping the
// initialize/initialized handshake — the way an MCP 2026-07-28 client behaves.
async function startRawClient(backend: unknown) {
  const server = createServer('Test', '1.0.0', backend as any, false);
  const transport = new InProcessTransport(server);
  const pending = new Map<number, (response: JSONRPCResultResponse) => void>();
  transport.onmessage = message => {
    const response = message as JSONRPCResultResponse;
    if (response.id !== undefined)
      pending.get(response.id as number)?.(response);
  };
  await transport.start();
  const sendRequest = (id: number, method: string, params?: Record<string, unknown>) => {
    const response = new Promise<JSONRPCResultResponse>(resolve => pending.set(id, resolve));
    void transport.send({ jsonrpc: '2.0', id, method, params });
    return response;
  };
  return { transport, sendRequest };
}

describe('in-process MCP transport', () => {
  it('rejects requests outside the connection lifetime and closes the server once', async () => {
    const serverClosed = vi.fn();
    const backend = { ...createBackend(), callTool: async () => ({ content: [] }), serverClosed };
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
      expect(response.result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      expect(backend.initialize).toHaveBeenCalledTimes(1);
      // No handshake means no client info.
      expect(backend.initialize.mock.calls[0][1]).toEqual({ name: 'unknown', version: 'unknown' });
      expect(backend.callTool).toHaveBeenCalledWith('some_tool', {}, expect.anything());
    } finally {
      await transport.close();
    }
  });

  it('serves tools/list without any handshake instead of hanging', async () => {
    const backend = createBackend();
    const { transport, sendRequest } = await startRawClient(backend);
    try {
      const response = await sendRequest(1, 'tools/list');
      expect(response.result).toMatchObject({ tools: [] });
      expect(backend.initialize).toHaveBeenCalledTimes(1);
    } finally {
      await transport.close();
    }
  });

  it('shares one backend initialization across concurrent first requests', async () => {
    let releaseInitialize = () => {};
    const initializeGate = new Promise<void>(resolve => releaseInitialize = resolve);
    const backend = createBackend();
    backend.initialize.mockImplementation(() => initializeGate);

    const { transport, sendRequest } = await startRawClient(backend);
    try {
      const firstCall = sendRequest(1, 'tools/call', { name: 'some_tool', arguments: {} });
      const secondCall = sendRequest(2, 'tools/call', { name: 'some_tool', arguments: {} });
      const listCall = sendRequest(3, 'tools/list');

      // All three requests are now blocked on the same in-flight initialization.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(backend.initialize).toHaveBeenCalledTimes(1);
      releaseInitialize();

      const [first, second, list] = await Promise.all([firstCall, secondCall, listCall]);
      expect(first.result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      expect(second.result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      expect(list.result).toMatchObject({ tools: [] });
      expect(backend.initialize).toHaveBeenCalledTimes(1);
      expect(backend.callTool).toHaveBeenCalledTimes(2);
    } finally {
      await transport.close();
    }
  });

  it('retries backend initialization after a failed attempt instead of memoizing the failure', async () => {
    const backend = createBackend();
    backend.initialize.mockRejectedValueOnce(new Error('backend offline'));

    const { transport, sendRequest } = await startRawClient(backend);
    try {
      // The first request observes the initialization failure.
      const failed = await sendRequest(1, 'tools/call', { name: 'some_tool', arguments: {} });
      expect(failed.result).toBeUndefined();
      expect((failed as unknown as { error: { message: string } }).error.message).toContain('backend offline');
      expect(backend.initialize).toHaveBeenCalledTimes(1);
      expect(backend.callTool).not.toHaveBeenCalled();

      // The backend has recovered: the next request initializes again.
      const recovered = await sendRequest(2, 'tools/call', { name: 'some_tool', arguments: {} });
      expect(recovered.result).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      expect(backend.initialize).toHaveBeenCalledTimes(2);

      // Success stays memoized: no third initialization.
      const list = await sendRequest(3, 'tools/list');
      expect(list.result).toMatchObject({ tools: [] });
      expect(backend.initialize).toHaveBeenCalledTimes(2);
    } finally {
      await transport.close();
    }
  });

  it('rejects all concurrent requests awaiting the same failed initialization', async () => {
    let failInitialize = (_: Error) => {};
    const initializeGate = new Promise<void>((_, reject) => failInitialize = reject);
    const backend = createBackend();
    backend.initialize.mockImplementationOnce(() => initializeGate);

    const { transport, sendRequest } = await startRawClient(backend);
    try {
      const firstCall = sendRequest(1, 'tools/call', { name: 'some_tool', arguments: {} });
      const secondCall = sendRequest(2, 'tools/list');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(backend.initialize).toHaveBeenCalledTimes(1);

      failInitialize(new Error('backend offline'));
      const [first, second] = await Promise.all([firstCall, secondCall]);
      expect((first as unknown as { error: { message: string } }).error.message).toContain('backend offline');
      expect((second as unknown as { error: { message: string } }).error.message).toContain('backend offline');

      // A later request still retries.
      const recovered = await sendRequest(3, 'tools/list');
      expect(recovered.result).toMatchObject({ tools: [] });
      expect(backend.initialize).toHaveBeenCalledTimes(2);
    } finally {
      await transport.close();
    }
  });

  it('still initializes from the handshake with the client identity', async () => {
    const backend = createBackend();
    const server = createServer('Test', '1.0.0', backend as any, false);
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
          if (attempt < failures)
            expect(result).toMatchObject({ error: { message: expect.stringContaining('backend offline') } });
          else
            expect(result.result).toHaveProperty(methods[index] === 'tools/list' ? 'tools' : 'content');
        }
      }
      await sendRequest(++id, 'tools/list');
      expect(backend.initialize).toHaveBeenCalledTimes(failures + 1);
      expect(backend.callTool).toHaveBeenCalledTimes(methods.filter(method => method === 'tools/call').length);
    } finally {
      await transport.close();
    }
  }), { numRuns: 24, examples: [[['tools/list', 'tools/call'], 1]] });
});
