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
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveCLIConfig } from '../src/config.js';
import { Response } from '../src/response.js';
import { Tab } from '../src/tab.js';
import { allTools } from '../src/tools.js';
import type { Context } from '../src/context.js';

const settleMs = 500;
const insert = `() => {
  const main = document.querySelector('main');
  main.append(Object.assign(document.createElement('a'), { href: '#late', textContent: 'click here', style: 'outline: none' }));
  main.append(Object.assign(document.createElement('img'), { src: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' }));
}`;
const fetchThenInsert = (latency: number) => `fetch('/slow?ms=${latency}').then(response => response.text()).then(insert)`;
const fetchAt = (start: number, latency: number) => start ? `scheduler.postTask(() => ${fetchThenInsert(latency)}, { delay: ${start} })` : fetchThenInsert(latency);
const navigateAt = (delay: number) => `scheduler.postTask(() => location.href = '/late', { delay: ${delay} })`;
const workerAt = (delay: number, messageAfter: number) => `scheduler.postTask(() => { const worker = new Worker(URL.createObjectURL(new Blob(['setTimeout(() => postMessage(1), ${messageAfter})']))); worker.onmessage = insert; }, { delay: ${delay} })`;
const coveredRequestStartMs = 30;

type Scenario = { name: string, start: string, other?: string, covered: boolean };
const scenarios: Scenario[] = [
  ...[150, 450, 583, 900].flatMap(delay => [
    { name: `setTimeout insertion at ${delay} ms`, start: `setTimeout(insert, ${delay})`, covered: delay <= settleMs },
    { name: `scheduler.postTask insertion at ${delay} ms`, start: `scheduler.postTask(insert, { delay: ${delay} })`, covered: delay <= settleMs },
  ]),
  ...[0, 30, 50, 90, 150].flatMap(start => [300, 1200].map(latency => ({ name: `fetch at ${start} ms answered after ${latency} ms`, start: fetchAt(start, latency), covered: start <= coveredRequestStartMs }))),
  { name: 'postTask at 10 ms, then a fetch answered after 300 ms, then a postTask insertion after 100 ms', start: `scheduler.postTask(() => fetch('/slow?ms=300').then(response => response.text()).then(() => scheduler.postTask(insert, { delay: 100 })), { delay: 10 })`, covered: true },
  ...[10, 90].map(start => ({ name: `two clicks, only the first starts a fetch at ${start} ms answered after 1200 ms`, start: fetchAt(start, 1200), other: `document.body.dataset.other = 'clicked'`, covered: start <= coveredRequestStartMs })),
  ...[10, 60].map(delay => ({ name: `click that navigates at ${delay} ms to a page answered after 400 ms that inserts 300 ms after DOMContentLoaded`, start: navigateAt(delay), covered: delay <= coveredRequestStartMs })),
  { name: 'worker started by the click whose message 100 ms later inserts', start: workerAt(0, 100), covered: true },
  { name: 'worker started at 90 ms whose message 350 ms later inserts', start: workerAt(90, 350), covered: false },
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

type Timeline = { settleWaits: { start: number, end: number }[], clickBuilds: number[], auditStarts: number[] };
const timelines = new Map<string, Timeline>();
const timeline = (context: Context) => {
  const id = String(context.options.browserSessionId);
  if (!timelines.has(id))
    timelines.set(id, { settleWaits: [], clickBuilds: [], auditStarts: [] });
  return timelines.get(id)!;
};
const realWait = Tab.prototype.waitForTimeout;
vi.spyOn(Tab.prototype, 'waitForTimeout').mockImplementation(async function(this: Tab, time: number) {
  const start = performance.now();
  await realWait.call(this, time);
  if (time === settleMs)
    timeline(this.context).settleWaits.push({ start, end: performance.now() });
});
const finishStarts = new WeakMap<Response, number>();
const realFinish = Response.prototype.finish;
vi.spyOn(Response.prototype, 'finish').mockImplementation(function(this: Response) {
  finishStarts.set(this, performance.now());
  return realFinish.call(this);
});
const realSerializeFresh = Response.prototype.serializeFresh;
vi.spyOn(Response.prototype, 'serializeFresh').mockImplementation(async function(this: Response, ...args: Parameters<Response['serializeFresh']>) {
  const result = await realSerializeFresh.apply(this, args);
  const finishStart = finishStarts.get(this);
  if (this.toolName === 'browser_click' && finishStart !== undefined)
    timeline(this.context).clickBuilds.push(performance.now() - finishStart);
  return result;
});
for (const tool of allTools.filter(tool => audits.some(audit => audit.name === tool.schema.name))) {
  const handle = tool.handle;
  tool.handle = (context, ...args) => {
    timeline(context).auditStarts.push(performance.now());
    return handle(context, ...args);
  };
}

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
    const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory, settleMode: mode === 'fixed' ? 'fixed' : undefined, timeoutSettle: settleMs });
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
    vi.restoreAllMocks();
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
  const runTimeline: Timeline = { settleWaits: [], clickBuilds: [], auditStarts: [] };
  timelines.set(browserSessionId, runTimeline);
  await call(mode, browserSessionId, 'browser_click', { ref: ref('Start'), element: 'Start' });
  if (scenario.other)
    await call(mode, browserSessionId, 'browser_click', { ref: ref('Other'), element: 'Other' });
  const found = audit.found(await call(mode, browserSessionId, audit.name, audit.args));
  const auditStart = runTimeline.auditStarts[0];
  const waitsBeforeAudit = runTimeline.settleWaits.filter(wait => wait.start < auditStart);
  const clicks = scenario.other ? 2 : 1;
  const sampledAfterFixedWait = waitsBeforeAudit.length >= clicks && runTimeline.clickBuilds.length === clicks
    && auditStart >= Math.max(...waitsBeforeAudit.map(wait => wait.end)) + Math.min(...runTimeline.clickBuilds);
  return { found, sampledAfterFixedWait };
}

type Row = { scenario: string, covered: boolean, audit: string, fixed: boolean, adaptive: boolean, adaptiveSampledAfterFixedWait: boolean };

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
      const scenario = scenarios[scenarioIndex];
      rows.push({ scenario: scenario.name, covered: scenario.covered, audit: audit.name, fixed: fixed.found, adaptive: adaptive.found, adaptiveSampledAfterFixedWait: adaptive.sampledAfterFixedWait });
    }
  }));
  return rows;
}

it('finds late work that lands within the fixed wait in both settle modes, and never starts a default-mode audit before the fixed-equivalent wait and response build of the actions before it', async () => {
  const rows = await runRows();
  expect(rows).toHaveLength(scenarios.length * audits.length);
  expect(rows.filter(row => row.covered && !(row.fixed && row.adaptive))).toEqual([]);
  expect(rows.filter(row => !row.adaptiveSampledAfterFixedWait)).toEqual([]);
}, 180_000);
