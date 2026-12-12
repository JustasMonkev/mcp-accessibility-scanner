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

import { vi } from 'vitest';
import { wrapInProcess } from '../../src/mcp/server.js';

export function makeInnerBackend(toolName: string) {
  const backend = {
    toolName,
    closed: 0,
    calls: [] as string[],
    listTools: async () => [{ name: toolName, description: toolName, inputSchema: { type: 'object' as const, properties: {} } }],
    callTool: async (name: string) => {
      backend.calls.push(name);
      return { content: [{ type: 'text' as const, text: toolName }] };
    },
    serverClosed: () => {
      backend.closed++;
    },
  };
  return backend;
}

export function refusingTransport(message = 'handshake refused') {
  return {
    start: async () => { throw new Error(message); },
    send: async () => {},
    close: async () => {},
  };
}

export function mockProvider(toolName: string) {
  const instances: ReturnType<typeof makeInnerBackend>[] = [];
  const create = async () => {
    const inner = makeInnerBackend(toolName);
    instances.push(inner);
    return wrapInProcess(inner);
  };
  const connect = vi.fn(create);
  // Pause one transport factory, not the handshake that follows it.
  function holdNext() {
    const gate = Promise.withResolvers<void>();
    connect.mockImplementationOnce(async () => {
      await gate.promise;
      return create();
    });
    return gate.resolve;
  }
  return { instances, connect, holdNext };
}
