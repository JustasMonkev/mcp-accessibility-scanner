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

import { expect, it } from 'vitest';
import { BrowserServerBackend } from '@/browserServerBackend';
import { resolveConfig } from '@/config';
import { ProxyBackend } from '@/mcp/proxyBackend';
import { connectInProcessClient } from '@tests/helpers/fixtures';
import { mockProvider } from '@tests/helpers/proxy';

it('lists only required inputs while retaining defaults and object constraints', async () => {
  const backend = new BrowserServerBackend(await resolveConfig({}), {
    createContext: async () => { throw new Error('tools/list should not launch a browser'); },
  });
  const { client } = await connectInProcessClient(backend);
  const { tools } = await client.listTools();
  const schemas = new Map(tools.map(tool => [tool.name, tool.inputSchema]));
  expect(schemas.get('browser_navigate')).toMatchObject({
    required: ['url'],
    additionalProperties: false,
    properties: { waitUntil: { default: 'load' }, browserSessionId: { type: 'string' } },
  });
  for (const name of ['audit_site', 'scan_page']) {
    const schema = schemas.get(name);
    expect(schema?.properties?.includeIncomplete).toMatchObject({ default: true });
    expect(schema?.required ?? []).toEqual([]);
  }
  expect(schemas.get('audit_keyboard_operation')).toMatchObject({ required: ['steps'], additionalProperties: false });
  expect(schemas.get('browser_drop')?.properties?.data).toMatchObject({ additionalProperties: { type: 'string' } });
});

it('advertises provider replacement as a destructive operation', async () => {
  const { client } = await connectInProcessClient(new ProxyBackend([
    { name: 'default', description: 'Default', connect: mockProvider('scan_page').connect },
    { name: 'alternate', description: 'Alternate', connect: mockProvider('scan_page').connect },
  ]));
  const { tools } = await client.listTools();
  expect(tools.find(tool => tool.name === 'browser_connect')).toMatchObject({
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: { required: ['name'], properties: { name: { enum: ['default', 'alternate'], default: 'default' } } },
  });
});
