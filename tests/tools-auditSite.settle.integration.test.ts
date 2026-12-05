/**
 * Copyright (c) MCP Accessibility Scanner contributors.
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

import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveCLIConfig } from '../src/config.js';
import { wrapInProcess } from '../src/mcp/server.js';

const pages: Record<string, string> = {
  '/quiet': '<main><h1>Quiet</h1></main>',
  '/late': `<main><h1>Late</h1></main><script>setTimeout(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<img src="/missing.png">'), 300)</script>`,
};
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<!doctype html><html lang="en"><title>${request.url}</title>${pages[request.url!] ?? ''}</html>`);
});
let client: Client;
let directory: string;
let origin: string;

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP fixture server');
  origin = `http://127.0.0.1:${address.port}`;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-site-settle-'));
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory });
  client = new Client({ name: 'audit-site-settle-test', version: '1' });
  await client.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  const navigated = await client.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/quiet` } });
  expect(navigated.isError, JSON.stringify(navigated.content)).not.toBe(true);
});

afterAll(async () => {
  try {
    await client?.callTool({ name: 'browser_close', arguments: {} });
  } finally {
    await client?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory)
      await fs.rm(directory, { recursive: true, force: true });
  }
});

async function audit(url: string, waitAfterNavigationMs: number) {
  const reportFile = `${path.basename(url)}.json`;
  const result = await client.callTool({ name: 'audit_site', arguments: {
    strategy: 'provided', urls: [url], concurrency: 1, waitAfterNavigationMs, reportFile,
  } });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return JSON.parse(await fs.readFile(path.join(directory, reportFile), 'utf8'));
}

it('ends the navigation wait early on a quiet page', async () => {
  const startedAt = performance.now();
  const report = await audit(`${origin}/quiet`, 5000);

  expect(performance.now() - startedAt).toBeLessThan(5000);
  expect(report.summary.totals).toMatchObject({ scannedPages: 1, erroredPages: 0 });
});

it('still scans content a page renders from a timer during the navigation wait', async () => {
  const report = await audit(`${origin}/late`, 1000);

  const imageAlt = report.summary.violations.find((violation: { id: string }) => violation.id === 'image-alt');
  expect(imageAlt?.pagesAffected).toEqual([`${origin}/late`]);
});
