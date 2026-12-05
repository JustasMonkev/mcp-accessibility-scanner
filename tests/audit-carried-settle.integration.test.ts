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
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveCLIConfig } from '../src/config.js';
import { wrapInProcess } from '../src/mcp/server.js';
import { Tab } from '../src/tab.js';
import { allTools } from '../src/tools.js';

const insertImage = (delay: number) => `scheduler.postTask(() => document.querySelector('main').append(Object.assign(document.createElement('img'), { src: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' })), { delay: ${delay} })`;
const page = `<!doctype html><html lang="en"><title>Carried settle</title><body><main><h1>Carried settle</h1>
<button id="quiet" onclick="document.body.dataset.clicked = 'yes'">Quiet</button>
<button id="late" onclick="${insertImage(400)}">Late</button>
<form onsubmit="event.preventDefault()"><label>Name <input id="name"></label><button id="submit">Submit</button><p id="error"></p></form>
</main></body></html>`;
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(page);
});
type SettleMode = 'adaptive' | 'adaptive-audits' | 'fixed';
const clients = new Map<SettleMode, Client>();
const realWait = Tab.prototype.waitForTimeout;
const waits = vi.spyOn(Tab.prototype, 'waitForTimeout');
const waitEnds: number[] = [];
const auditStarts: number[] = [];
for (const tool of allTools.filter(tool => /^(?:scan|audit)_/.test(tool.schema.name))) {
  const handle = tool.handle;
  tool.handle = (...args) => {
    auditStarts.push(performance.now());
    return handle(...args);
  };
}
let directory: string;
let origin: string;

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP fixture server');
  origin = `http://127.0.0.1:${address.port}`;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-carried-settle-'));
});

beforeEach(() => {
  waits.mockReset().mockImplementation(function(this: Tab, time: number) {
    waitEnds.push(performance.now() + time);
    return realWait.call(this, time);
  });
  waitEnds.length = 0;
  auditStarts.length = 0;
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
    waits.mockRestore();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory)
      await fs.rm(directory, { recursive: true, force: true });
  }
});

async function call(settleMode: SettleMode, name: string, args: Record<string, unknown> = {}) {
  let client = clients.get(settleMode);
  if (!client) {
    const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory, settleMode });
    client = new Client({ name: 'audit-carried-settle-test', version: '1' });
    clients.set(settleMode, client);
    await client.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  }
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string, text?: string }[]).map(part => part.text ?? '').join('\n');
  expect(result.isError, text).not.toBe(true);
  return text;
}

let refs: Record<string, string> = {};

async function openPage(settleMode: SettleMode = 'adaptive') {
  const snapshot = await call(settleMode, 'browser_navigate', { url: origin });
  refs = Object.fromEntries([...snapshot.matchAll(/button "(\w+)" \[ref=([^\]]+)\]/g)].map(([, name, ref]) => [name, ref]));
}

async function click(settleMode: SettleMode, name: string) {
  await call(settleMode, 'browser_click', { ref: refs[name], element: name });
}

async function scanImageAlt(settleMode: SettleMode = 'adaptive') {
  waits.mockClear();
  waitEnds.length = 0;
  return (await call(settleMode, 'scan_page', { withRules: ['image-alt'] })).includes('Violation rule: image-alt');
}

it('in adaptive settle mode, scans content from scheduler work an interactive action started just before the scan, within that action\'s full wait', async () => {
  await openPage();
  const clickStartedAt = performance.now();
  await click('adaptive', 'Late');

  expect(await scanImageAlt()).toBe(true);
  expect(auditStarts[0]).toBeGreaterThanOrEqual(clickStartedAt + 600);
});

it('in adaptive settle mode, waits for the background waits of the tab it samples when a tab selection changes the current tab while it waits', async () => {
  await openPage();
  await call('adaptive', 'browser_tabs', { action: 'new' });
  await openPage();
  await click('adaptive', 'Late');
  await call('adaptive', 'browser_tabs', { action: 'select', index: 0 });
  const realSettleWaitsEnded = Tab.prototype.settleWaitsEnded;
  const awaitedTabs: Tab[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settleWaitsEnded = vi.spyOn(Tab.prototype, 'settleWaitsEnded').mockImplementation(async function(this: Tab) {
    awaitedTabs.push(this);
    if (awaitedTabs.length === 1) {
      entered.resolve();
      await release.promise;
    }
    return realSettleWaitsEnded.call(this);
  });
  try {
    const scan = scanImageAlt();
    await entered.promise;
    await call('adaptive', 'browser_tabs', { action: 'select', index: 1 });
    release.resolve();

    expect(await scan).toBe(true);
    expect(awaitedTabs).toHaveLength(2);
    expect(awaitedTabs[1]).not.toBe(awaitedTabs[0]);
  } finally {
    settleWaitsEnded.mockRestore();
    await call('adaptive', 'browser_tabs', { action: 'close', index: 1 });
  }
});

it('in adaptive settle mode, waits for the unfinished full wait of every earlier fast action, including the latest one', async () => {
  await openPage();
  await click('adaptive', 'Quiet');
  const lateClickStartedAt = performance.now();
  await click('adaptive', 'Late');

  await scanImageAlt();

  expect(auditStarts[0]).toBeGreaterThanOrEqual(lateClickStartedAt + 600);
});

it('in adaptive settle mode, adds no wait to a scan that starts after the settle delay of the last action has passed', async () => {
  await openPage();
  await click('adaptive', 'Quiet');
  await new Promise(resolve => setTimeout(resolve, 600));

  await scanImageAlt();

  expect(waits).not.toHaveBeenCalled();
});

it('carries nothing in fixed settle mode, where the action already waited in full', async () => {
  await openPage('fixed');
  await click('fixed', 'Late');

  expect(await scanImageAlt('fixed')).toBe(true);
  expect(waits).not.toHaveBeenCalled();
});

it('lets an audit sample the page early after a fast action in adaptive-audits settle mode', async () => {
  await openPage('adaptive-audits');
  await click('adaptive-audits', 'Late');

  await scanImageAlt('adaptive-audits');

  expect(waits).not.toHaveBeenCalled();
});

const auditArgs: Record<string, Record<string, unknown>> = Object.fromEntries([
  ['scan_page', { withRules: ['image-alt'] }],
  ['scan_page_matrix', { variants: [{ name: 'baseline' }], withRules: ['image-alt'] }],
  ['audit_site', { strategy: 'provided', urls: ['/'], maxPages: 1, reportFile: 'site.json' }],
  ['audit_keyboard', { maxTabs: 1, settleAfterKeyMs: 0, reportFile: 'keyboard.json' }],
  ['audit_screen_reader', {}],
  ['audit_text_spacing', {}],
  ['audit_keyboard_operation', { steps: [{ key: 'Tab', expect: [{ selector: '#quiet', focused: true }] }], timeoutMs: 0, reportFile: 'operation.json' }],
  ['audit_form_validation', { fields: [{ selector: '#name', value: 'x' }], submitSelector: '#submit', expectedFeedback: [{ selector: '#error', kind: 'error' }], timeoutMs: 100, interactionMode: 'direct', reportFile: 'form.json' }],
]);

it.each(allTools.map(tool => tool.schema.name).filter(name => /^(?:scan|audit)_/.test(name)))('in adaptive settle mode, waits out the unfinished full wait of a fast action before %s samples the page', async name => {
  expect(auditArgs, `add a case for ${name}`).toHaveProperty([name]);
  await openPage();
  const clickStartedAt = performance.now();
  await click('adaptive', 'Late');
  auditStarts.length = 0;

  await call('adaptive', name, auditArgs[name]);

  expect(auditStarts[0]).toBeGreaterThanOrEqual(clickStartedAt + 600);
});

it('in adaptive settle mode, lets get_scan_findings read stored results without waiting for a fast action', async () => {
  await openPage();
  await click('adaptive', 'Late');
  const scanId = (await call('adaptive', 'scan_page', { withRules: ['image-alt'], retainFindings: true })).match(/Retained scan: (scan_[\w-]+)/)?.[1];
  expect(scanId).toEqual(expect.any(String));
  await click('adaptive', 'Late');
  const settleWaitsEnded = vi.spyOn(Tab.prototype, 'settleWaitsEnded');

  expect(await call('adaptive', 'get_scan_findings', { scanId, ruleId: 'image-alt', outcome: 'violation' })).toContain('image-alt');

  expect(settleWaitsEnded).not.toHaveBeenCalled();
  settleWaitsEnded.mockRestore();
});

it('in adaptive settle mode, releases the claim of a cancelled scan that is waiting for the full wait of a fast action, while that wait keeps running for the next scan', async () => {
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory, settleMode: 'adaptive', timeoutSettle: 2000 });
  const backend = new BrowserServerBackend(config, contextFactory(config));
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'audit-carried-settle-cancel', version: '1' });
  const text = (result: Awaited<ReturnType<BrowserServerBackend['callTool']>>) => result.content.map(part => part.type === 'text' ? part.text : '').join('\n');
  try {
    const snapshot = text(await backend.callTool('browser_navigate', { url: origin }));
    const ref = snapshot.match(/button "Quiet" \[ref=([^\]]+)\]/)?.[1];
    const clickStartedAt = performance.now();
    await backend.callTool('browser_click', { ref, element: 'Quiet' });
    const stop = new AbortController();
    const matrix = backend.callTool('scan_page_matrix', { variants: [{ name: 'baseline' }], withRules: ['image-alt'] }, { signal: stop.signal } as Parameters<BrowserServerBackend['callTool']>[2]);
    await new Promise(resolve => setTimeout(resolve, 20));
    stop.abort(new Error('cancelled by the test'));
    await new Promise(resolve => setTimeout(resolve, 100));

    const other = await backend.callTool('browser_snapshot', {});
    const cancelled = await matrix;

    expect(text(other)).not.toMatch(/busy/i);
    expect(other.isError).not.toBe(true);
    expect(cancelled.isError).toBe(true);
    auditStarts.length = 0;
    await backend.callTool('scan_page', { withRules: ['image-alt'] });
    expect(auditStarts[0]).toBeGreaterThanOrEqual(clickStartedAt + 2000);
  } finally {
    backend.serverClosed();
  }
});

it('in adaptive settle mode, starts an audit only after the full wait of a fast action that registered its wait while the audit was already waiting', async () => {
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory, settleMode: 'adaptive', timeoutSettle: 1400 });
  const backend = new BrowserServerBackend(config, contextFactory(config));
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'audit-carried-settle-late', version: '1' });
  const text = (result: Awaited<ReturnType<BrowserServerBackend['callTool']>>) => result.content.map(part => part.type === 'text' ? part.text : '').join('\n');
  const carried: { registered: number, end?: number }[] = [];
  const continueSettleWait = Tab.prototype.continueSettleWait;
  const carry = vi.spyOn(Tab.prototype, 'continueSettleWait').mockImplementation(function(this: Tab, wait: Promise<void>, end: () => void) {
    const entry: { registered: number, end?: number } = { registered: performance.now() };
    carried.push(entry);
    void wait.then(() => entry.end = performance.now());
    return continueSettleWait.call(this, wait, end);
  });
  const settleWaitsEnded = Tab.prototype.settleWaitsEnded;
  const auditWaiting = Promise.withResolvers<number>();
  const waiting = vi.spyOn(Tab.prototype, 'settleWaitsEnded').mockImplementation(function(this: Tab, ...args: Parameters<Tab['settleWaitsEnded']>) {
    auditWaiting.resolve(performance.now());
    return settleWaitsEnded.apply(this, args);
  });
  try {
    const snapshot = text(await backend.callTool('browser_navigate', { url: origin }));
    const ref = snapshot.match(/button "Quiet" \[ref=([^\]]+)\]/)?.[1];
    await backend.callTool('browser_click', { ref, element: 'Quiet' });
    expect(carried).toHaveLength(1);
    auditStarts.length = 0;
    const audit = backend.callTool('audit_screen_reader', { checkReadingOrder: false });
    const auditWaitingAt = await auditWaiting.promise;
    await backend.callTool('browser_click', { ref, element: 'Quiet' });
    expect((await audit).isError).not.toBe(true);

    expect(carried).toHaveLength(2);
    expect(carried[1].registered).toBeGreaterThan(auditWaitingAt);
    expect(auditStarts).toHaveLength(1);
    const registeredBefore = carried.filter(wait => wait.registered < auditStarts[0]);
    expect(registeredBefore).toHaveLength(2);
    for (const wait of registeredBefore)
      expect(auditStarts[0]).toBeGreaterThanOrEqual(wait.end ?? Infinity);
  } finally {
    carry.mockRestore();
    waiting.mockRestore();
    backend.serverClosed();
  }
});
