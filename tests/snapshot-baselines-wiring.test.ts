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

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveCLIConfig, resolveConfig } from '../src/config.js';
import { connectToolProviders } from '../src/connectToolProviders.js';
import { Tab } from '../src/tab.js';

import type { ChildProcess } from 'node:child_process';
import type { Browser, BrowserServer } from 'playwright';

const rootDir = path.resolve(import.meta.dirname, '..');
const page = `data:text/html,${encodeURIComponent(`<button>Go</button><ul>${Array.from({ length: 20 }, (_, index) => `<li>Item ${index}</li>`).join('')}</ul>`)}`;
const manyButtons = `data:text/html,${encodeURIComponent(`${Array.from({ length: 399 }, (_, index) => `<button>Button ${index}</button>`).join('')}<button>Pay now</button><script>onkeydown = () => document.querySelectorAll('button')[200].textContent = 'Changed 200'; onclick = event => document.title = 'Clicked ' + event.target.textContent</script>`)}`;

let server: BrowserServer | undefined;
let child: ChildProcess | undefined;
let browser: Browser | undefined;
let inProcess: { close: () => void } | undefined;

beforeAll(() => {
  execFileSync(process.execPath, [path.join(rootDir, 'node_modules/typescript/bin/tsc'), '--project', path.join(rootDir, 'tsconfig.json')]);
});

afterEach(async () => {
  const running = child;
  if (running?.exitCode === null) {
    const exited = new Promise(resolve => running.once('exit', resolve));
    running.kill('SIGTERM');
    await exited;
  }
  child = undefined;
  await server?.close();
  server = undefined;
  await browser?.close();
  browser = undefined;
  inProcess?.close();
  inProcess = undefined;
});

async function startInProcess(html: string, snapshotMode?: 'incremental' | 'full') {
  const site = http.createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(html);
  });
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, timeoutSettle: 0, snapshotMode, outputDir: fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-wiring-')) });
  const backend = new BrowserServerBackend(config, contextFactory(config));
  inProcess = {
    close: () => {
      backend.serverClosed();
      site.closeAllConnections();
      site.close();
    },
  };
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1' });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await backend.callTool(name, args);
    const text = result.content.map(item => item.type === 'text' ? item.text : '').join('\n');
    expect(result.isError, text).not.toBe(true);
    return text;
  };
  return { url: `http://127.0.0.1:${(site.address() as { port: number }).port}/`, call };
}

async function startHttp(...modeArgs: string[]): Promise<string> {
  const started = spawn(process.execPath, [path.join(rootDir, 'cli.js'), ...modeArgs, '--browser', 'chromium', '--headless', '--host', '127.0.0.1', '--port', '0', '--timeout-settle', '50'], { stdio: ['ignore', 'ignore', 'pipe'] });
  child = started;
  let stderr = '';
  return await new Promise<string>((resolve, reject) => {
    started.once('exit', code => reject(new Error(`server exited with ${code}: ${stderr}`)));
    started.stderr.on('data', chunk => {
      stderr += String(chunk);
      const url = /Listening on (http:\/\/\S+)/.exec(stderr)?.[1];
      if (url)
        resolve(new URL('/mcp', url).toString());
    });
  });
}

async function statelessCall(endpoint: string, name: string, args: Record<string, unknown>): Promise<string> {
  return (await statelessResult(endpoint, name, args)).text;
}

async function statelessResult(endpoint: string, name: string, args: Record<string, unknown>): Promise<{ text: string, structuredContent?: Record<string, unknown> }> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.text();
  const message = JSON.parse(body.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? body);
  const text = (message.result?.content ?? []).filter((item: { type: string }) => item.type === 'text').map((item: { text: string }) => item.text).join('\n');
  expect(message.result?.isError, body).not.toBe(true);
  return { text, structuredContent: message.result?.structuredContent };
}

it('never diffs a stateless request against a snapshot only another request received after a --vscode provider switch', async () => {
  server = await chromium.launchServer();
  const endpoint = await startHttp('--vscode');
  await statelessCall(endpoint, 'browser_connect', { connectionString: server.wsEndpoint(), lib: 'playwright' });
  expect(await statelessCall(endpoint, 'browser_navigate', { url: page })).toContain('- Page Snapshot:\n');
  const pressed = await statelessCall(endpoint, 'browser_press_key', { key: 'Escape' });
  expect(pressed).not.toContain('(incremental)');
  expect(pressed).toContain('Item 7');
}, 60_000);

it('keeps snapshot baselines for the one client of a stateful --vscode provider switch', async () => {
  server = await chromium.launchServer();
  const client = new Client({ name: 'vitest', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(rootDir, 'cli.js'), '--vscode', '--headless', '--timeout-settle', '50'] }));
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return (result.content as { type: string, text: string }[]).map(item => item.text).join('\n');
    };
    await call('browser_connect', { connectionString: server.wsEndpoint(), lib: 'playwright' });
    expect(await call('browser_navigate', { url: page })).toContain('- Page Snapshot:\n');
    expect(await call('browser_press_key', { key: 'Escape' })).toContain('(incremental)');
  } finally {
    await client.close();
  }
}, 60_000);

it.each([
  { sharedAcrossClients: true, incremental: false },
  { sharedAcrossClients: false, incremental: true },
])('gives --connect-tool providers snapshot baselines only when one client owns them: %j', async ({ sharedAcrossClients, incremental }) => {
  browser = await chromium.launch();
  const launched = browser;
  const factory = {
    createContext: async () => {
      const context = await launched.newContext();
      return { browserContext: context, close: () => context.close() };
    },
  };
  const providers = connectToolProviders(await resolveConfig({ timeouts: { settle: 50 } }), factory, factory)(false, sharedAcrossClients);
  for (const provider of providers) {
    const client = new Client({ name: 'vitest', version: '1' });
    await client.connect(await provider.connect());
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        return (result.content as { type: string, text: string }[]).map(item => item.text).join('\n');
      };
      expect(await call('browser_navigate', { url: page })).toContain('- Page Snapshot:\n');
      expect(await call('browser_press_key', { key: 'Escape' }), provider.name).toContain(incremental ? '(incremental)' : 'Item 7');
    } finally {
      await client.close();
    }
  }
}, 60_000);

it('sends the full tree inline to a stateless HTTP request without a browser session, whose page is gone after the response', async () => {
  const endpoint = await startHttp();
  const navigated = await statelessCall(endpoint, 'browser_navigate', { url: manyButtons });
  expect(navigated).not.toContain('elided');
  expect(navigated).toContain('button "Pay now"');
  expect(navigated).toContain('button "Button 200"');

  const opened = await statelessResult(endpoint, 'browser_session_open', {});
  const browserSessionId = opened.structuredContent?.browserSessionId;
  expect(typeof browserSessionId).toBe('string');
  const inSession = await statelessCall(endpoint, 'browser_navigate', { url: manyButtons, browserSessionId });
  expect(inSession).toContain('more button elided');
  expect(inSession).toContain('browser_snapshot returns the full tree');
  expect(await statelessCall(endpoint, 'browser_snapshot', { browserSessionId })).toContain('button "Pay now"');
  await statelessCall(endpoint, 'browser_session_close', { browserSessionId });
}, 60_000);

it('elides long sibling runs for a stateful client, tells it browser_snapshot returns the full tree, and names an actionable ref for a later change inside the elided run', async () => {
  const client = new Client({ name: 'vitest', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(rootDir, 'cli.js'), '--browser', 'chromium', '--headless', '--timeout-settle', '50'],
    env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  }));
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string, text?: string }[]).map(item => item.text ?? '').join('\n');
      expect(result.isError, text).not.toBe(true);
      return text;
    };
    const navigated = await call('browser_navigate', { url: manyButtons });
    expect(navigated).toContain('more button elided');
    expect(navigated).not.toContain('button "Button 200"');
    expect(navigated).toContain('browser_snapshot returns the full tree');

    const pressed = await call('browser_press_key', { key: 'a' });
    expect(pressed).toContain('(incremental)');
    const ref = /button "Changed 200" \[ref=(\w+)\]/.exec(pressed)?.[1];
    expect(ref, pressed).toBeDefined();
    expect(await call('browser_click', { element: 'Changed 200 button', ref })).toContain('Page Title: Clicked Changed 200');
    expect(await call('browser_snapshot', {})).toContain('button "Button 201"');
  } finally {
    await client.close();
  }
}, 60_000);

it.each(['browser_navigate', 'browser_snapshot'])('never sends or keeps the tree %s captured once a newer capture of the page reached the client', async first => {
  const { url, call } = await startInProcess(`<main><button id="action">Old</button>${Array.from({ length: 200 }, (_, index) => `<button>Product description item padded with text ${index}</button>`).join('')}</main>`);
  if (first === 'browser_snapshot')
    await call('browser_navigate', { url });
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const capture = Tab.prototype.captureSnapshot;
  let held = false;
  const spy = vi.spyOn(Tab.prototype, 'captureSnapshot').mockImplementation(async function(this: Tab, ...args: Parameters<Tab['captureSnapshot']>) {
    const snapshot = await capture.apply(this, args);
    if (!held) {
      held = true;
      captured.resolve();
      await release.promise;
    }
    return snapshot;
  });
  try {
    const older = call(first, first === 'browser_navigate' ? { url } : {});
    await captured.promise;
    expect(await call('browser_evaluate', { function: '() => { action.textContent = "Current"; }' })).toMatch(/button "Current" \[ref=\w+\]/);
    release.resolve();
    const olderText = await older;
    expect(olderText).toContain('- Page Snapshot: omitted; a newer snapshot of this page was already sent. browser_snapshot returns the current tree.');
    expect(olderText).not.toContain('"Old"');
    expect(olderText).not.toContain('Removed');
  } finally {
    spy.mockRestore();
  }
  const third = await call('browser_evaluate', { function: '() => { document.querySelectorAll("button")[150].textContent = "Third"; }' });
  expect(third).toContain('(incremental)');
  expect(third).toContain('button "Third"');
  expect(third).not.toContain('Current');
  expect(third).not.toContain('Old');
}, 60_000);

it.each(['incremental', 'full'] as const)('in %s snapshot mode, omits a tree captured in a tab that is no longer current when its response goes out, and keeps each tab\'s comparison point', async snapshotMode => {
  const { url, call } = await startInProcess(`<main><button id="a">First</button><button id="b">Second</button>${Array.from({ length: 80 }, (_, index) => `<button>Filler ${index}</button>`).join('')}</main>`, snapshotMode);
  await call('browser_navigate', { url });
  await call('browser_tabs', { action: 'new' });
  await call('browser_navigate', { url });
  await call('browser_tabs', { action: 'select', index: 0 });
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const capture = Tab.prototype.captureSnapshot;
  let held = false;
  const spy = vi.spyOn(Tab.prototype, 'captureSnapshot').mockImplementation(async function(this: Tab, ...args: Parameters<Tab['captureSnapshot']>) {
    const snapshot = await capture.apply(this, args);
    if (!held) {
      held = true;
      captured.resolve();
      await release.promise;
    }
    return snapshot;
  });
  let heldText: string;
  try {
    const pending = call('browser_evaluate', { function: '() => { a.textContent = "Updated in zero"; }' });
    await captured.promise;
    expect(await call('browser_tabs', { action: 'select', index: 1 })).toContain('- 1: (current)');
    release.resolve();
    heldText = await pending;
  } finally {
    spy.mockRestore();
  }
  expect(heldText).toContain('- 1: (current)');
  expect(heldText).toContain('- Page Snapshot: omitted; this tab is no longer the current tab. Select it with browser_tabs, then browser_snapshot returns its tree.');
  expect(heldText).not.toContain('button "Updated in zero"');
  expect(heldText).not.toContain('[ref=');

  const inOne = await call('browser_evaluate', { function: '() => { b.textContent = "Changed in one"; }' });
  expect(inOne).toContain('button "Changed in one"');
  expect(inOne).not.toContain('button "Updated in zero"');
  if (snapshotMode === 'incremental') {
    expect(inOne).toContain('(incremental)');
    expect(inOne).toMatch(/Removed since the previous snapshot:\n```yaml\n- button "Second" \[ref=\w+\]\n```/);
  }

  const backInZero = await call('browser_tabs', { action: 'select', index: 0 });
  expect(backInZero).toContain('button "Updated in zero"');
  expect(backInZero).not.toContain('button "Changed in one"');
  if (snapshotMode === 'incremental') {
    expect(backInZero).toContain('(incremental)');
    expect(backInZero).toMatch(/Removed since the previous snapshot:\n```yaml\n- button "First"/);
  }
}, 60_000);

it('shows a changed link in the incremental snapshot exactly as browser_snapshot shows it', async () => {
  const { url, call } = await startInProcess(`<main><button onclick="document.querySelector('a').setAttribute('href', '/go?icon=data:image/svg+xml,%3Csvg%2F%3E&step=2')">Change</button><a href="/go?icon=data:image/svg+xml,%3Csvg%2F%3E&amp;step=1">Follow</a>${Array.from({ length: 60 }, (_, index) => `<button>Filler ${index}</button>`).join('')}</main>`);
  const ref = /button "Change" \[ref=(\w+)\]/.exec(await call('browser_navigate', { url }))?.[1];
  const clicked = await call('browser_click', { element: 'Change', ref });
  const urlLine = (text: string) => text.split('\n').find(line => line.includes('- /url:'))?.trim();
  expect(clicked).toContain('(incremental)');
  const full = await call('browser_snapshot');
  expect(urlLine(full)).toContain('&step=2');
  expect(urlLine(clicked)).toBe(urlLine(full));
}, 60_000);

it('orders overlapping captures of a tab by when their tree was read, not by when their response began', async () => {
  const { url, call } = await startInProcess(`<main><button id="key">Old value</button>${Array.from({ length: 60 }, (_, index) => `<button>Filler ${index}</button>`).join('')}</main>`);
  await call('browser_navigate', { url });
  const firstReading = Promise.withResolvers<Tab['page']>();
  const releaseFirst = Promise.withResolvers<void>();
  const secondRead = Promise.withResolvers<void>();
  const secondCaptured = Promise.withResolvers<void>();
  const firstDone = Promise.withResolvers<void>();
  const capture = Tab.prototype.captureSnapshot;
  let reads = 0;
  let captures = 0;
  const spy = vi.spyOn(Tab.prototype, 'captureSnapshot').mockImplementation(async function(this: Tab, ...args: Parameters<Tab['captureSnapshot']>) {
    const index = ++captures;
    if (index === 1) {
      const page = this.page;
      const read = page.ariaSnapshot.bind(page);
      vi.spyOn(page, 'ariaSnapshot').mockImplementation(async options => {
        const readIndex = ++reads;
        if (readIndex === 1) {
          firstReading.resolve(page);
          await releaseFirst.promise;
        }
        const tree = await read(options);
        if (readIndex === 2)
          secondRead.resolve();
        return tree;
      });
    }
    const pending = capture.apply(this, args);
    if (index !== 2)
      return await pending;
    if (reads === 2)
      await secondRead.promise;
    secondCaptured.resolve();
    const snapshot = await pending;
    await firstDone.promise;
    return snapshot;
  });
  let firstText: string;
  let secondText: string;
  try {
    const first = call('browser_snapshot');
    const page = await firstReading.promise;
    const second = call('browser_evaluate', { function: '() => true' });
    await secondCaptured.promise;
    await page.evaluate(() => { document.getElementById('key')!.textContent = 'Latest value'; });
    releaseFirst.resolve();
    firstText = await first;
    firstDone.resolve();
    secondText = await second;
  } finally {
    releaseFirst.resolve();
    firstDone.resolve();
    spy.mockRestore();
  }
  expect(firstText).toMatch(/button "Latest value" \[ref=\w+\]/);
  expect(secondText).not.toContain('Old value');
  expect(secondText).not.toContain('Removed');
  const third = await call('browser_evaluate', { function: '() => { document.querySelectorAll("button")[30].textContent = "Third"; }' });
  expect(third).toContain('(incremental)');
  expect(third).toContain('button "Third"');
  expect(third).not.toContain('Old value');
  expect(third).not.toContain('Latest value');
}, 60_000);
