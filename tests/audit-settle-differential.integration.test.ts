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
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveCLIConfig } from '../src/config.js';

const insert = `() => {
  const main = document.querySelector('main');
  main.append(Object.assign(document.createElement('a'), { href: '#late', textContent: 'click here', style: 'outline: none' }));
  main.append(Object.assign(document.createElement('img'), { src: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' }));
}`;
const fetchThenInsert = (latency: number) => `fetch('/slow?ms=${latency}').then(response => response.text()).then(insert)`;
const fetchAt = (start: number, latency: number) => start ? `scheduler.postTask(() => ${fetchThenInsert(latency)}, { delay: ${start} })` : fetchThenInsert(latency);
const delays = [150, 450, 583, 900];

type Scenario = { name: string, start: string, other?: string };
const scenarios: Scenario[] = [
  ...delays.map(delay => ({ name: `setTimeout insertion at ${delay} ms`, start: `setTimeout(insert, ${delay})` })),
  ...delays.map(delay => ({ name: `scheduler.postTask insertion at ${delay} ms`, start: `scheduler.postTask(insert, { delay: ${delay} })` })),
  ...[0, 50, 90, 150].flatMap(start => [300, 1200].map(latency => ({ name: `fetch at ${start} ms answered after ${latency} ms`, start: fetchAt(start, latency) }))),
  { name: 'postTask at 50 ms, then a fetch answered after 300 ms, then a postTask insertion after 100 ms', start: `scheduler.postTask(() => fetch('/slow?ms=300').then(response => response.text()).then(() => scheduler.postTask(insert, { delay: 100 })), { delay: 50 })` },
  { name: 'two clicks, only the first starts a fetch at 90 ms answered after 1200 ms', start: fetchAt(90, 1200), other: `document.body.dataset.other = 'clicked'` },
  { name: 'click that navigates at 60 ms to a slow page that inserts 300 ms after DOMContentLoaded', start: `scheduler.postTask(() => location.href = '/late', { delay: 60 })` },
  { name: 'worker started at 90 ms whose message 350 ms later inserts', start: `scheduler.postTask(() => { const worker = new Worker(URL.createObjectURL(new Blob(['setTimeout(() => postMessage(1), 350)']))); worker.onmessage = insert; }, { delay: 90 })` },
];

const audits = [
  { name: 'scan_page', args: { withRules: ['image-alt'] }, found: (text: string) => text.includes('Violation rule: image-alt') },
  { name: 'audit_screen_reader', args: { checkReadingOrder: false }, found: (text: string) => text.includes('click here') },
  { name: 'audit_keyboard', args: { maxTabs: 2, settleAfterKeyMs: 0, checkFocusJumps: false, checkTargetSize: false }, found: (text: string) => /No visible focus indicator: [1-9]/.test(text) },
];

const page = (scenario: Scenario) => `<!doctype html><html lang="en"><title>Late work</title><body><main><h1>Late work</h1>
<button id="start">Start</button><button id="other">Other</button></main>
<script>const insert = ${insert}; start.onclick = () => { ${scenario.start} }; other.onclick = () => { ${scenario.other ?? ''} };</script></body></html>`;
const latePage = `<!doctype html><html lang="en"><title>Late page</title><body><main><h1>Late page</h1></main>
<script>const insert = ${insert}; addEventListener('DOMContentLoaded', () => scheduler.postTask(insert, { delay: 300 }));</script></body></html>`;

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname === '/slow') {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('done');
    }, Number(url.searchParams.get('ms')));
    return;
  }
  if (url.pathname === '/late') {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(latePage);
    }, 400);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(page(scenarios[Number(url.searchParams.get('scenario'))]));
});

type Mode = 'fixed' | 'adaptive';
const concurrency = 4;
const backends = new Map<Mode, BrowserServerBackend>();
const sessions = new Map<Mode, string[]>();
let directory: string;
let origin: string;

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP fixture server');
  origin = `http://127.0.0.1:${address.port}`;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-settle-differential-'));
  for (const mode of ['fixed', 'adaptive'] as const) {
    const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory, settleMode: mode === 'fixed' ? 'fixed' : undefined });
    const backend = new BrowserServerBackend(config, contextFactory(config));
    await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'audit-settle-differential', version: '1' });
    backends.set(mode, backend);
    const ids: string[] = [];
    for (let index = 0; index < concurrency; index++) {
      const opened = await backend.callTool('browser_session_open', {});
      ids.push(String(opened.structuredContent?.browserSessionId));
    }
    sessions.set(mode, ids);
  }
}, 60_000);

afterAll(async () => {
  try {
    for (const backend of backends.values())
      backend.serverClosed();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory)
      await fs.rm(directory, { recursive: true, force: true });
  }
});

async function call(mode: Mode, browserSessionId: string, name: string, args: Record<string, unknown> = {}) {
  const result = await backends.get(mode)!.callTool(name, { ...args, browserSessionId });
  const text = result.content.map(part => part.type === 'text' ? part.text : '').join('\n');
  if (result.isError)
    throw new Error(`${name} failed: ${text}`);
  return text;
}

async function observe(mode: Mode, browserSessionId: string, scenarioIndex: number, audit: typeof audits[number]) {
  const scenario = scenarios[scenarioIndex];
  const snapshot = await call(mode, browserSessionId, 'browser_navigate', { url: `${origin}/?scenario=${scenarioIndex}` });
  const ref = (name: string) => snapshot.match(new RegExp(`button "${name}" \\[ref=([^\\]]+)\\]`))?.[1];
  await call(mode, browserSessionId, 'browser_click', { ref: ref('Start'), element: 'Start' });
  if (scenario.other)
    await call(mode, browserSessionId, 'browser_click', { ref: ref('Other'), element: 'Other' });
  return audit.found(await call(mode, browserSessionId, audit.name, audit.args));
}

type Row = { scenario: string, audit: string, fixed: boolean, adaptive: boolean };

async function runRows(): Promise<Row[]> {
  const queue = scenarios.flatMap((_, scenarioIndex) => audits.map(audit => ({ scenarioIndex, audit })));
  const rows: Row[] = [];
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const { scenarioIndex, audit } = item;
      const [fixed, adaptive] = await Promise.all([
        observe('fixed', sessions.get('fixed')![worker], scenarioIndex, audit),
        observe('adaptive', sessions.get('adaptive')![worker], scenarioIndex, audit),
      ]);
      rows.push({ scenario: scenarios[scenarioIndex].name, audit: audit.name, fixed, adaptive });
    }
  }));
  return rows;
}

it('reports late work in the default settle mode whenever the fixed settle mode reports it', async () => {
  const rows = await runRows();
  const missed = rows.filter(row => row.fixed && !row.adaptive);
  const outsideInvariant = rows.filter(row => !row.fixed).map(row => `${row.audit}: ${row.scenario}`);
  expect(rows).toHaveLength(scenarios.length * audits.length);
  expect(rows.filter(row => row.fixed).length).toBeGreaterThan(0);
  expect(missed, `The fixed mode itself misses (outside the invariant):\n${outsideInvariant.join('\n')}`).toEqual([]);
}, 180_000);
