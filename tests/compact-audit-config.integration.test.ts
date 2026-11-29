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

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { createConnection } from '../src/index.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';

const projectRoot = path.resolve(import.meta.dirname, '..');
const compactConfigPath = path.join(projectRoot, 'docs/configs/compact-audit.json');
const fixturePath = path.join(projectRoot, 'docs/assets/accessibility-demo.html');

async function startDemoServer(): Promise<{ server: http.Server, url: string }> {
  const html = await fs.readFile(fixturePath, 'utf8');
  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (urlPath === '/accessibility-demo.html' || urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Unexpected HTTP server address');
  return { server, url: `http://127.0.0.1:${address.port}/accessibility-demo.html` };
}

it.skipIf(!existsSync(chromium.executablePath()))('navigates, runs Axe and keyboard audits, and retrieves evidence under the compact audit config', async () => {
  const compactConfig = JSON.parse(await fs.readFile(compactConfigPath, 'utf8')) as { blockedTools: string[] };
  let outputDir: string | undefined;
  let httpServer: http.Server | undefined;
  let client: Client | undefined;
  try {
    outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'compact-audit-smoke-'));
    const fixture = await startDemoServer();
    httpServer = fixture.server;
    const mcpServer = await createConnection({
      ...compactConfig,
      browser: { browserName: 'chromium', isolated: true, launchOptions: { channel: 'chromium', headless: true } },
      outputDir,
    });
    client = new Client({ name: 'compact-audit-smoke-test', version: '1' });
    client.setRequestHandler('ping', () => ({}));
    await client.connect(new InProcessTransport(mcpServer));

    const listed = (await client.listTools()).tools.map(tool => tool.name);
    expect(listed).not.toContain('browser_click');
    await expect(client.callTool({ name: 'browser_click', arguments: { element: 'button', ref: 'e1' } })).rejects.toMatchObject({
      code: ProtocolErrorCode.InvalidParams,
    });

    const nav = await client.callTool({ name: 'browser_navigate', arguments: { url: fixture.url } });
    expect(nav.isError, JSON.stringify(nav.content)).not.toBe(true);

    const scan = await client.callTool({
      name: 'scan_page',
      arguments: { retainFindings: true, maxNodesPerViolation: 1, annotateScreenshot: true },
    });
    expect(scan.isError, JSON.stringify(scan.content)).not.toBe(true);
    const scanStructured = scan.structuredContent as {
      scanId: string;
      rules: { outcome: 'violation' | 'incomplete', ruleId: string, count: number }[];
    };
    expect(typeof scanStructured.scanId).toBe('string');
    const violationRules = scanStructured.rules.filter(rule => rule.outcome === 'violation');
    expect(violationRules.map(rule => rule.ruleId).sort()).toEqual(['button-name', 'color-contrast', 'image-alt', 'label']);

    const annotatedLink = scan.content.find(item => item.type === 'resource_link' && item.uri.endsWith('.png'));
    expect(annotatedLink?.type).toBe('resource_link');
    if (annotatedLink?.type === 'resource_link') {
      const stat = await fs.stat(fileURLToPath(annotatedLink.uri));
      expect(stat.size).toBeGreaterThan(0);
    }

    const keyboard = await client.callTool({
      name: 'audit_keyboard',
      arguments: { maxTabs: 10 },
    });
    expect(keyboard.isError, JSON.stringify(keyboard.content)).not.toBe(true);
    const keyboardStructured = keyboard.structuredContent as { reportUri: string };
    const keyboardReport = JSON.parse(await fs.readFile(fileURLToPath(keyboardStructured.reportUri), 'utf8')) as {
      stops: unknown[];
      uniqueFingerprints: number;
      focusVisibilityIssues: unknown[];
      skipLink: { found: boolean };
    };
    expect(keyboardReport.stops.length).toBeGreaterThan(0);
    expect(keyboardReport.uniqueFingerprints).toBeGreaterThan(0);
    expect(keyboardReport.focusVisibilityIssues.length).toBeGreaterThan(0);
    expect(keyboardReport.skipLink.found).toBe(false);

    const retrievedTargets = new Map<string, string[][]>();
    for (const rule of violationRules) {
      const findings = await client.callTool({
        name: 'get_scan_findings',
        arguments: { scanId: scanStructured.scanId, ruleId: rule.ruleId, outcome: 'violation', offset: 0, limit: 10 },
      });
      expect(findings.isError, JSON.stringify(findings.content)).not.toBe(true);
      const page = findings.structuredContent as { total: number, nextOffset: number | null, nodes: { target: string[] }[] };
      expect(page.total).toBe(rule.count);
      expect(page.nextOffset).toBeNull();
      expect(page.nodes).toHaveLength(rule.count);
      retrievedTargets.set(rule.ruleId, page.nodes.map(node => node.target));
    }
    expect(Object.fromEntries(retrievedTargets)).toEqual({
      'button-name': [['.icon']],
      'color-contrast': [['.muted']],
      'image-alt': [['img']],
      'label': [['#email']],
    });
  } finally {
    await client?.close().catch(() => {});
    if (httpServer)
      await new Promise(resolve => httpServer.close(resolve));
    if (outputDir)
      await fs.rm(outputDir, { recursive: true, force: true });
  }
});
