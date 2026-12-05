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
  '/late-task': `<main><h1>Late task</h1></main><script>scheduler.postTask(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<img src="/missing.png">'), { delay: 200 })</script>`,
  '/buttons': '<main><h1>Buttons</h1><button>One</button><button>Two</button><button>Three</button><button>Four</button></main>',
};
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<!doctype html><html lang="en"><title>${request.url}</title>${pages[request.url!] ?? ''}</html>`);
});
type SettleMode = 'adaptive' | 'adaptive-audits' | 'fixed';
const clients = new Map<SettleMode | undefined, Client>();
let directory: string;
let origin: string;

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP fixture server');
  origin = `http://127.0.0.1:${address.port}`;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-site-settle-'));
});

afterAll(async () => {
  try {
    for (const client of clients.values()) {
      try {
        await client.callTool({ name: 'browser_close', arguments: {} });
      } finally {
        await client.close();
      }
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory)
      await fs.rm(directory, { recursive: true, force: true });
  }
});

async function connect(settleMode?: SettleMode) {
  let client = clients.get(settleMode);
  if (!client) {
    const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory, settleMode });
    client = new Client({ name: 'audit-site-settle-test', version: '1' });
    clients.set(settleMode, client);
    await client.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  }
  return client;
}

async function call(settleMode: SettleMode | undefined, name: string, args: Record<string, unknown>) {
  const result = await (await connect(settleMode)).callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return result;
}

async function audit(url: string, { waitAfterNavigationMs, settleMode }: { waitAfterNavigationMs?: number, settleMode?: SettleMode } = {}) {
  const reportFile = `${path.basename(url)}-${settleMode ?? 'default'}.json`;
  await call(settleMode, 'browser_navigate', { url: `${origin}/quiet` });
  await call(settleMode, 'audit_site', { strategy: 'provided', urls: [url], concurrency: 1, waitAfterNavigationMs, reportFile });
  return JSON.parse(await fs.readFile(path.join(directory, reportFile), 'utf8'));
}

const imageAltPages = (report: { summary: { violations: { id: string, pagesAffected: string[] }[] } }) =>
  report.summary.violations.find(violation => violation.id === 'image-alt')?.pagesAffected;

it('ends the navigation wait early on a quiet page in adaptive-audits settle mode', async () => {
  const startedAt = performance.now();
  const report = await audit(`${origin}/quiet`, { waitAfterNavigationMs: 5000, settleMode: 'adaptive-audits' });

  expect(performance.now() - startedAt).toBeLessThan(5000);
  expect(report.summary.totals).toMatchObject({ scannedPages: 1, erroredPages: 0 });
});

it('still scans content a page renders from a timer during the navigation wait', async () => {
  const report = await audit(`${origin}/late`, { waitAfterNavigationMs: 1000, settleMode: 'adaptive-audits' });

  expect(imageAltPages(report)).toEqual([`${origin}/late`]);
});

it.each(['adaptive', 'fixed'] as const)('takes the full navigation wait and scans content from a delayed scheduler task in %s settle mode', async settleMode => {
  const report = await audit(`${origin}/late-task`, { settleMode });

  expect(imageAltPages(report)).toEqual([`${origin}/late-task`]);
});

async function auditKeyboard(settleMode: SettleMode | undefined, settleAfterKeyMs = 400) {
  await call(settleMode, 'browser_navigate', { url: `${origin}/buttons` });
  const startedAt = performance.now();
  await call(settleMode, 'audit_keyboard', { maxTabs: 3, settleAfterKeyMs, reportFile: `keyboard-${settleMode ?? 'default'}.json` });
  return performance.now() - startedAt;
}

it.each([undefined, 'adaptive'] as const)('takes the full wait after each audit_keyboard keypress in %s settle mode', async settleMode => {
  expect(await auditKeyboard(settleMode)).toBeGreaterThanOrEqual(1200);
});

it('ends the audit_keyboard keypress wait early on a quiet page in adaptive-audits settle mode', async () => {
  expect(await auditKeyboard('adaptive-audits', 4000)).toBeLessThan(4000);
});
