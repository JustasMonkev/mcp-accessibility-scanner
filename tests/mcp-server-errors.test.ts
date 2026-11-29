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
import { Client, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client';
import { createServer, wrapInProcess, type ServerBackend } from '../src/mcp/server.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';

async function connectClient(backend: ServerBackend) {
  const transport = await wrapInProcess(backend);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  client.setRequestHandler('ping', () => ({}));
  await client.connect(transport);
  return client;
}

async function connectHeartbeatClient(backend: ServerBackend, pingHandler: () => object | Promise<object>) {
  const server = createServer('Test', '1.0.0', backend, true);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  client.setRequestHandler('ping', pingHandler);
  await client.connect(new InProcessTransport(server));
  return { client, server };
}

async function withPingTimeout<T>(value: string, callback: () => Promise<T>) {
  const previous = process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS;
  process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS = value;
  try {
    return await callback();
  } finally {
    if (previous === undefined)
      delete process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS;
    else
      process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS = previous;
  }
}

describe('mcp server error mapping', () => {
  it('surfaces ProtocolError from the backend as a protocol error', async () => {
    const backend = {
      initialize: vi.fn(async () => undefined),
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Tool "missing_tool" not found');
      }),
    };

    const client = await connectClient(backend);
    try {
      await expect(client.callTool({ name: 'missing_tool', arguments: {} }))
          .rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
    } finally {
      await client.close();
    }
  });

  it('converts ordinary backend errors into isError tool results', async () => {
    const backend = {
      initialize: vi.fn(async () => undefined),
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => {
        throw new Error('tool execution exploded');
      }),
    };

    const client = await connectClient(backend);
    try {
      const result = await client.callTool({ name: 'some_tool', arguments: {} });
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ type: string, text: string }>)[0].text).toContain('tool execution exploded');
    } finally {
      await client.close();
    }
  });

  it('exposes server title and instructions to the client', async () => {
    const backend = {
      initialize: vi.fn(async () => undefined),
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => ({ content: [] })),
    };

    const server = createServer('Test', '1.0.0', backend, false, {
      title: 'Test Title',
      instructions: 'Use the tools wisely.',
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    client.setRequestHandler('ping', () => ({}));
    await client.connect(new InProcessTransport(server));
    try {
      expect(client.getInstructions()).toBe('Use the tools wisely.');
      expect(client.getServerVersion()).toMatchObject({ name: 'Test', title: 'Test Title' });
    } finally {
      await client.close();
    }
  });

  it('closes the server when heartbeat ping times out', async () => {
    await withPingTimeout('20', async () => {
      const backend = {
        initialize: vi.fn(async () => undefined),
        listTools: vi.fn(async () => []),
        callTool: vi.fn(async () => ({ content: [] })),
        serverClosed: vi.fn(),
      };

      const { client } = await connectHeartbeatClient(backend, () => new Promise<object>(() => {}));
      try {
        await client.callTool({ name: 'some_tool', arguments: {} });
        await vi.waitFor(() => expect(backend.serverClosed).toHaveBeenCalledTimes(1), { timeout: 1000, interval: 10 });
      } finally {
        await client.close();
      }
    });
  });

  it('closes the server when sending the heartbeat ping never settles', async () => {
    await withPingTimeout('20', async () => {
      const backend = {
        listTools: vi.fn(async () => []),
        callTool: vi.fn(async () => ({ content: [] })),
        serverClosed: vi.fn(),
      };
      const { client, server } = await connectHeartbeatClient(backend, () => ({}));
      const transport = server.transport!;
      const send = transport.send.bind(transport);
      vi.spyOn(transport, 'send').mockImplementation((message, options) => {
        if ('method' in message && message.method === 'ping')
          return new Promise<void>(() => {});
        return send(message, options);
      });
      try {
        await client.callTool({ name: 'some_tool', arguments: {} });
        await vi.waitFor(() => expect(backend.serverClosed).toHaveBeenCalledTimes(1), { timeout: 1000, interval: 10 });
      } finally {
        await client.close();
      }
    });
  });

  it('stops heartbeating instead of closing when the client rejects ping as method-not-found', async () => {
    await withPingTimeout('1000', async () => {
      const backend = {
        initialize: vi.fn(async () => undefined),
        listTools: vi.fn(async () => []),
        callTool: vi.fn(async () => ({ content: [] })),
        serverClosed: vi.fn(),
      };

      // An MCP 2026-07-28 client no longer implements `ping`.
      const pingHandler = vi.fn(() => {
        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found');
      });
      const { client } = await connectHeartbeatClient(backend, pingHandler);
      try {
        await client.callTool({ name: 'some_tool', arguments: {} });
        await vi.waitFor(() => expect(pingHandler).toHaveBeenCalledTimes(1), { timeout: 1000, interval: 10 });

        // Wait past the 3s re-beat interval: the heartbeat must not retry.
        await new Promise(resolve => setTimeout(resolve, 3200));
        expect(pingHandler).toHaveBeenCalledTimes(1);
        expect(backend.serverClosed).not.toHaveBeenCalled();

        // The connection stays healthy; neither more calls nor catalog reads
        // should re-arm a heartbeat which the client does not support.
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
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(pingHandler).toHaveBeenCalledTimes(1);
        expect(backend.serverClosed).not.toHaveBeenCalled();
      } finally {
        await client.close();
      }
    });
  }, 10_000);

  it('does not run heartbeat when ping timeout is non-positive', async () => {
    await withPingTimeout('0', async () => {
      const backend = {
        initialize: vi.fn(async () => undefined),
        listTools: vi.fn(async () => []),
        callTool: vi.fn(async () => ({ content: [] })),
        serverClosed: vi.fn(),
      };

      const pingHandler = vi.fn(() => new Promise<object>(() => {}));
      const { client } = await connectHeartbeatClient(backend, pingHandler);
      try {
        await client.callTool({ name: 'some_tool', arguments: {} });
        await new Promise(resolve => setTimeout(resolve, 100));
        await client.callTool({ name: 'some_tool', arguments: {} });

        expect(pingHandler).not.toHaveBeenCalled();
        expect(backend.callTool).toHaveBeenCalledTimes(2);
        expect(backend.serverClosed).not.toHaveBeenCalled();
      } finally {
        await client.close();
      }
    });
  });

  it('passes configured heartbeat timeout into the ping request', async () => {
    await withPingTimeout('120000', async () => {
      const backend = {
        initialize: vi.fn(async () => undefined),
        listTools: vi.fn(async () => []),
        callTool: vi.fn(async () => ({ content: [] })),
      };

      const { client, server } = await connectHeartbeatClient(backend, () => ({}));
      const requestSpy = vi.spyOn(server, 'request');
      try {
        await client.callTool({ name: 'some_tool', arguments: {} });

        expect(requestSpy).toHaveBeenCalledWith(
            { method: 'ping' },
            expect.objectContaining({ timeout: 120000 }),
        );
      } finally {
        await client.close();
      }
    });
  });

  it('uses the default heartbeat timeout when env value is blank', async () => {
    await withPingTimeout('  ', async () => {
      const backend = {
        initialize: vi.fn(async () => undefined),
        listTools: vi.fn(async () => []),
        callTool: vi.fn(async () => ({ content: [] })),
      };

      const { client, server } = await connectHeartbeatClient(backend, () => ({}));
      const requestSpy = vi.spyOn(server, 'request');
      try {
        await client.callTool({ name: 'some_tool', arguments: {} });

        expect(requestSpy).toHaveBeenCalledWith(
            { method: 'ping' },
            expect.objectContaining({ timeout: 5000 }),
        );
      } finally {
        await client.close();
      }
    });
  });
});

it('keeps disabled heartbeats off and passes only a valid positive timeout to a ping', async () => {
  const blank = fc.constantFrom('', ' ', '\t');
  await fc.assert(fc.asyncProperty(fc.oneof(fc.integer({ min: -10, max: 90000 }).map(String), blank, fc.constant('not-a-timeout')), async configured => {
    await withPingTimeout(configured, async () => {
      const backend = { initialize: async () => {}, listTools: async () => [], callTool: async () => ({ content: [] }) };
      const { client, server } = await connectHeartbeatClient(backend, () => ({}));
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
    });
  }), { numRuns: 24, examples: [['0'], ['  '], ['120000']] });
});
