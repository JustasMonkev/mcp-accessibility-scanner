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

import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { resolveCLIConfig } from '../../../src/config.js';
import { createConnection } from '../../../src/index.js';
import { InProcessTransport } from '../../../src/mcp/inProcessTransport.js';
import { filteredTools } from '../../../src/tools.js';

const projectRoot = path.resolve(import.meta.dirname, '../../..');
const compactConfigPath = path.join(projectRoot, 'docs/configs/compact-audit.json');
const compactConfig = JSON.parse(fs.readFileSync(compactConfigPath, 'utf8')) as { blockedTools: string[] };
const expectedCompactTools = [
  'audit_keyboard',
  'audit_screen_reader',
  'audit_site',
  'audit_text_spacing',
  'browser_navigate',
  'browser_snapshot',
  'browser_take_screenshot',
  'get_scan_findings',
  'scan_page',
  'scan_page_matrix',
];

describe('compact audit-focused blockedTools config', () => {
  it('loads from the documented config file and selects the audit tools', async () => {
    const config = await resolveCLIConfig({ config: compactConfigPath });
    expect(config.blockedTools).toEqual(compactConfig.blockedTools);
    expect(filteredTools(config).map(tool => tool.schema.name).sort()).toEqual(expectedCompactTools);
  });

  it('lists only the compact tools over MCP and rejects blocked ones', async () => {
    const client = new Client({ name: 'compact-surface-test', version: '1' });
    client.setRequestHandler('ping', () => ({}));
    try {
      await client.connect(new InProcessTransport(await createConnection(compactConfig)));
      expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(expectedCompactTools);
      expect(client.getInstructions()).not.toContain('audit_form_validation');
      for (const blocked of ['browser_click', 'browser_evaluate', 'browser_session_open'])
        await expect(client.callTool({ name: blocked, arguments: {} })).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
    } finally {
      await client.close();
    }
  });
});
