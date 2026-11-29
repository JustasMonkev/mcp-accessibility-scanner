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
import { resolveCLIConfig, resolveConfig } from '../src/config.js';
import { createConnection } from '../src/index.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';
import { filteredTools } from '../src/tools.js';

const projectRoot = path.resolve(import.meta.dirname, '..');
const compactConfigPath = path.join(projectRoot, 'docs/configs/compact-audit.json');
const compactConfigText = fs.readFileSync(compactConfigPath, 'utf8').trim();
const compactConfig = JSON.parse(compactConfigText) as { blockedTools: string[] };
const readmeText = fs.readFileSync(path.join(projectRoot, 'README.md'), 'utf8');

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
  it('stays valid, sorted, deduplicated and in sync with README.md', async () => {
    expect(Object.keys(compactConfig)).toEqual(['blockedTools']);
    expect(compactConfig.blockedTools).toEqual([...new Set(compactConfig.blockedTools)].sort());
    expect(readmeText).toContain(`\`\`\`json\n${compactConfigText}\n\`\`\``);

    const fromConfigFile = await resolveCLIConfig({ config: compactConfigPath });
    expect(fromConfigFile.blockedTools).toEqual(compactConfig.blockedTools);

    const fromResolveConfig = await resolveConfig(compactConfig);
    expect(filteredTools(fromResolveConfig).map(tool => tool.schema.name).sort()).toEqual(expectedCompactTools);
  });

  it('shrinks real MCP tools/list output while preserving default exposure and rejecting blocked tools', async () => {
    const defaultServer = await createConnection({});
    const compactServer = await createConnection(compactConfig);
    const defaultClient = new Client({ name: 'default-surface-test', version: '1' });
    const compactClient = new Client({ name: 'compact-surface-test', version: '1' });
    defaultClient.setRequestHandler('ping', () => ({}));
    compactClient.setRequestHandler('ping', () => ({}));
    try {
      await defaultClient.connect(new InProcessTransport(defaultServer));
      await compactClient.connect(new InProcessTransport(compactServer));

      const defaultList = await defaultClient.listTools();
      const compactList = await compactClient.listTools();

      expect(defaultList.tools.length).toBe(expectedCompactTools.length + compactConfig.blockedTools.length);
      expect(compactList.tools.map(tool => tool.name).sort()).toEqual(expectedCompactTools);

      const defaultBytes = Buffer.byteLength(JSON.stringify(defaultList), 'utf8');
      const compactBytes = Buffer.byteLength(JSON.stringify(compactList), 'utf8');
      expect(compactBytes).toBeLessThan(defaultBytes);

      const defaultInstructions = defaultClient.getInstructions() ?? '';
      const compactInstructions = compactClient.getInstructions() ?? '';
      expect(Buffer.byteLength(compactInstructions, 'utf8')).toBeLessThan(Buffer.byteLength(defaultInstructions, 'utf8'));
      expect(compactInstructions).toContain('`scan_page`');
      expect(compactInstructions).toContain('`get_scan_findings`');
      expect(compactInstructions).not.toContain('audit_keyboard_operation');
      expect(compactInstructions).not.toContain('audit_form_validation');
      expect(compactInstructions).not.toContain('browser_session_open');

      for (const blocked of ['browser_click', 'browser_evaluate', 'audit_keyboard_operation', 'audit_form_validation', 'browser_session_open']) {
        await expect(compactClient.callTool({ name: blocked, arguments: {} })).rejects.toMatchObject({
          code: ProtocolErrorCode.InvalidParams,
        });
      }
    } finally {
      await Promise.allSettled([defaultClient.close(), compactClient.close()]);
    }
  });
});
