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

import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { BrowserServerBackend } from '../../../src/browserServerBackend.js';
import { contextFactory } from '../../../src/browser/browserContextFactory.js';
import { resolveConfig, type FullConfig } from '../../../src/config.js';

const require = createRequire(import.meta.url);
const playwrightCoreVersion: string = require('playwright-core/package.json').version;

let origin: string;
const busyTab = { spinning: Promise.withResolvers<void>(), release: () => {} };
const busyWorker = `onmessage = async ({ data: { flags, origin } }) => {
  postMessage('ready');
  Atomics.wait(flags, 1, 0);
  await fetch(origin + '/spinning');
  await fetch(origin + '/unblock');
  Atomics.store(flags, 0, 1);
};`;
const isolated = { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' };
const server = http.createServer((request, response) => {
  if (request.url === '/busy-worker.js') {
    response.writeHead(200, { 'content-type': 'text/javascript', ...isolated });
    response.end(busyWorker);
    return;
  }
  if (request.url === '/spinning') {
    busyTab.spinning.resolve();
    response.end();
    return;
  }
  if (request.url === '/unblock') {
    busyTab.release = () => {
      busyTab.release = () => {};
      response.end();
    };
    return;
  }
  if (request.url === '/busy') {
    response.writeHead(200, { 'content-type': 'text/html', ...isolated });
    response.end('<title>Busy tab</title><p>Busy page body</p>');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  if (request.url === '/healthy')
    response.end('<title>Healthy tab</title><p>Still here</p>');
  else
    response.end('<title>Doomed tab</title>');
});

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  process.stdout.write(JSON.stringify({ platform: process.platform, node: process.version, playwrightCore: playwrightCoreVersion }) + '\n');
});

afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

function trackCleanup(ctx: TestContext) {
  const localBrowsers: Browser[] = [];
  const localBackends: BrowserServerBackend[] = [];
  ctx.onTestFinished(async () => {
    for (const backend of localBackends.splice(0))
      backend.serverClosed();
    await Promise.all(localBrowsers.splice(0).map(browser => browser.close()));
  });
  return { browsers: localBrowsers, backends: localBackends };
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

/** A disposable browser with one healthy tab and one whose renderer crashed. */
async function launchWithCrashedTab(localBrowsers: Browser[]) {
  const port = await freePort();
  localBrowsers.push(await chromium.launch({ args: [`--remote-debugging-port=${port}`] }));
  const endpoint = `http://127.0.0.1:${port}`;
  const setup = await chromium.connectOverCDP(endpoint);
  const context = setup.contexts()[0];
  await (await context.newPage()).goto(`${origin}/healthy`);
  const doomed = await context.newPage();
  await doomed.goto(`${origin}/doomed`);
  const crashed = doomed.waitForEvent('crash');
  doomed.goto('chrome://crash').catch(() => {});
  await crashed;
  await setup.close();
  const tabs = await listTabs(endpoint);
  expect(tabs).toHaveLength(2);
  expect(tabs).toContainEqual({ url: `${origin}/healthy`, title: 'Healthy tab' });
  return { endpoint, port, tabs };
}

/** The browser's own tab list, read without attaching Playwright. */
async function listTabs(endpoint: string) {
  const targets = await (await fetch(`${endpoint}/json/list`)).json() as { type: string, url: string, title: string }[];
  return targets.filter(target => target.type === 'page').map(({ url, title }) => ({ url, title })).sort((a, b) => a.url.localeCompare(b.url));
}

async function listTabsThroughMcp(config: FullConfig, localBackends: BrowserServerBackend[]) {
  const backend = new BrowserServerBackend(config, contextFactory(config));
  localBackends.push(backend);
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
  const result = await backend.callTool('browser_tabs', { action: 'list' });
  const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  return { result, text };
}

it.concurrent('requires an explicit index to close a tab from a fresh CDP backend', async ctx => {
  const { browsers, backends } = trackCleanup(ctx);
  const port = await freePort();
  browsers.push(await chromium.launch({ args: [`--remote-debugging-port=${port}`] }));
  const endpoint = `http://127.0.0.1:${port}`;
  const setup = await chromium.connectOverCDP(endpoint);
  try {
    const context = setup.contexts()[0];
    await (await context.newPage()).goto(`${origin}/first`);
    await (await context.newPage()).goto(`${origin}/second`);
  } finally {
    await setup.close();
  }
  const config = await resolveConfig({ browser: { cdpEndpoint: endpoint }, timeouts: { settle: 0 } });
  const factory = contextFactory(config);
  const freshBackend = async () => {
    const backend = new BrowserServerBackend(config, factory, undefined, { ephemeralDefaultContext: true });
    backends.push(backend);
    await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
    return backend;
  };
  const before = await listTabs(endpoint);
  expect(before.map(tab => tab.url)).toEqual([`${origin}/first`, `${origin}/second`]);
  const selecting = await freshBackend();
  const selected = await selecting.callTool('browser_tabs', { action: 'select', index: 1 });
  expect(selected.isError).not.toBe(true);
  const selectedText = selected.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  const selectedUrl = selectedText.match(/^- 1: \(current\) \[.*] \((.+)\)$/m)?.[1];
  expect(before.map(tab => tab.url)).toContain(selectedUrl);
  expect(selectedText).toContain(`Page URL: ${selectedUrl}`);

  const closing = await freshBackend();
  const result = await closing.callTool('browser_tabs', { action: 'close' });
  expect(await listTabs(endpoint)).toEqual(before);
  expect(result).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining('Tab index is required') })] });

  expect((await closing.callTool('browser_tabs', { action: 'close', index: 1 })).isError).not.toBe(true);
  const survivors = await listTabs(endpoint);
  expect(survivors).toEqual(before.filter(tab => tab.url !== selectedUrl));

  expect((await selecting.callTool('browser_tabs', { action: 'close' })).isError).not.toBe(true);
  expect(await listTabs(endpoint)).toEqual([]);
});

it.concurrent.for([
  ['browser_wait_for', { text: 'Still here' }, (): string => 'Waited for Still here'],
  ['browser_evaluate', { function: '() => document.title' }, (): string => 'Healthy tab'],
  ['scan_page', {}, (): string => `URL: ${origin}/healthy`],
] as const)('runs %s on an existing tab from a fresh CDP backend', async ([name, args, expected], ctx) => {
  const { browsers, backends } = trackCleanup(ctx);
  const port = await freePort();
  browsers.push(await chromium.launch({ args: [`--remote-debugging-port=${port}`] }));
  const endpoint = `http://127.0.0.1:${port}`;
  const setup = await chromium.connectOverCDP(endpoint);
  try {
    await (await setup.contexts()[0].newPage()).goto(`${origin}/healthy`);
  } finally {
    await setup.close();
  }
  const config = await resolveConfig({ browser: { cdpEndpoint: endpoint }, timeouts: { settle: 0 } });
  const backend = new BrowserServerBackend(config, contextFactory(config));
  backends.push(backend);
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
  const result = await backend.callTool(name, args);
  const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  expect(result.isError, text).not.toBe(true);
  expect(text).toContain(expected());
});

describe.concurrent('CDP attach with a tab without a renderer (#244)', () => {
  it('attaches over CDP and omits crashed tabs', async ctx => {
    const { browsers } = trackCleanup(ctx);
    const { endpoint, tabs } = await launchWithCrashedTab(browsers);
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 2000 });
    try {
      expect(browser.contexts()[0].pages().map(page => page.url())).toEqual([`${origin}/healthy`]);
    } finally {
      await browser.close();
    }
    expect(await listTabs(endpoint)).toEqual(tabs);
  });

  it('attaches via --cdp-endpoint without touching the user\'s tabs', async ctx => {
    const { browsers, backends } = trackCleanup(ctx);
    const { endpoint, tabs } = await launchWithCrashedTab(browsers);
    const config = await resolveConfig({ browser: { cdpEndpoint: endpoint, cdpTimeout: 2000 }, timeouts: { settle: 50 } });
    const { result, text } = await listTabsThroughMcp(config, backends);
    expect(result.isError, text).not.toBe(true);
    expect(text).toContain(`${origin}/healthy`);
    expect(await listTabs(endpoint)).toEqual(tabs);
  });

  it.for([1000, 0])('attaches via --cdp-launch (cdpTimeout %i) without touching the user\'s tabs', async (cdpTimeout, ctx) => {
    const { browsers, backends } = trackCleanup(ctx);
    const { endpoint, port, tabs } = await launchWithCrashedTab(browsers);
    // The "launched application" forwards its CDP port to the prepared
    // browser, so the tab has crashed before the launch path's first attach.
    const forwarder = `const net = require('node:net');
      const [port, target] = process.argv.slice(1).map(Number);
      net.createServer(socket => {
        const upstream = net.connect(target, '127.0.0.1');
        socket.pipe(upstream).pipe(socket);
        socket.on('error', () => upstream.destroy());
        upstream.on('error', () => socket.destroy());
      }).listen(port, '127.0.0.1');`;
    const launchPort = await freePort();
    const config = await resolveConfig({
      browser: {
        cdpLaunch: { command: process.execPath, args: ['-e', forwarder, '{port}', String(port)], port: launchPort, startupTimeoutMs: 3000 },
        cdpTimeout,
      },
      timeouts: { settle: 50 },
    });
    const { result, text } = await listTabsThroughMcp(config, backends);
    expect(result.isError, text).not.toBe(true);
    expect(text).toContain(`${origin}/healthy`);
    expect(await listTabs(endpoint)).toEqual(tabs);
  });
});

/** A disposable browser with one healthy tab and one whose renderer is busy. */
async function launchWithBusyTab(localBrowsers: Browser[]) {
  busyTab.spinning = Promise.withResolvers<void>();
  const port = await freePort();
  localBrowsers.push(await chromium.launch({ args: [`--remote-debugging-port=${port}`] }));
  const endpoint = `http://127.0.0.1:${port}`;
  const setup = await chromium.connectOverCDP(endpoint);
  try {
    const context = setup.contexts()[0];
    await (await context.newPage()).goto(`${origin}/healthy`);
    const busy = await context.newPage();
    await busy.goto(`${origin}/busy`);
    await busy.evaluate(async () => {
      const flags = new Int32Array(new SharedArrayBuffer(8));
      const worker = new Worker('/busy-worker.js');
      await new Promise(resolve => {
        worker.onmessage = resolve;
        worker.postMessage({ flags, origin: location.origin });
      });
      setTimeout(() => {
        Atomics.store(flags, 1, 1);
        Atomics.notify(flags, 1);
        while (Atomics.load(flags, 0) === 0) {}
        document.title = 'Unblocked tab';
      }, 0);
    });
  } finally {
    await setup.close();
  }
  await busyTab.spinning.promise;
  return endpoint;
}

describe('CDP attach with a busy renderer tab (#393)', () => {
  it('attaches --cdp-endpoint past a still-busy tab within cdpTimeout by default and lists the late tab in browser_tabs once unblocked', async ctx => {
    const { browsers, backends } = trackCleanup(ctx);
    ctx.onTestFinished(() => busyTab.release());
    const endpoint = await launchWithBusyTab(browsers);
    const config = await resolveConfig({ browser: { cdpEndpoint: endpoint, cdpTimeout: 25_000 }, timeouts: { settle: 50 } });
    const backend = new BrowserServerBackend(config, contextFactory(config));
    backends.push(backend);
    await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });

    const firstList = await backend.callTool('browser_tabs', { action: 'list' });
    const firstText = firstList.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(firstList.isError, firstText).not.toBe(true);
    expect(firstText).toContain(`${origin}/healthy`);
    expect(firstText).not.toContain(`${origin}/busy`);

    const snapshot = await backend.callTool('browser_snapshot', {});
    const snapshotText = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(snapshot.isError, snapshotText).not.toBe(true);
    expect(snapshotText).toContain('Still here');

    busyTab.release();
    await expect.poll(async () => {
      const listed = await backend.callTool('browser_tabs', { action: 'list' });
      return listed.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    }, { timeout: 10_000, interval: 250 }).toContain(`${origin}/busy`);

    const finalList = await backend.callTool('browser_tabs', { action: 'list' });
    const finalText = finalList.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(finalText).toContain('Unblocked tab');
    expect(finalText).toContain(`${origin}/healthy`);
    expect((await listTabs(endpoint)).map(tab => tab.url)).toEqual([`${origin}/busy`, `${origin}/healthy`]);
  }, 35_000);
});
