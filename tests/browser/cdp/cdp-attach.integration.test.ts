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

import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { BrowserServerBackend } from '@/browserServerBackend';
import { contextFactory } from '@/browser/browserContextFactory';
import { resolveConfig, type FullConfig } from '@/config';
import { forwarder, freePort } from '@tests/browser/cdp/fixtures';
import { makeTempDir, textOf } from '@tests/helpers/fixtures';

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
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

async function launchDisposableBrowser(localBrowsers: Browser[]) {
  const port = await freePort();
  localBrowsers.push(await chromium.launch({ args: [`--remote-debugging-port=${port}`] }));
  const endpoint = `http://127.0.0.1:${port}`;
  const setup = await chromium.connectOverCDP(endpoint);
  return { port, endpoint, setup };
}

/** A disposable browser with one healthy tab and one whose renderer crashed. */
async function launchWithCrashedTab(localBrowsers: Browser[]) {
  const { endpoint, port, setup } = await launchDisposableBrowser(localBrowsers);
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

async function startBackend(config: FullConfig, localBackends: BrowserServerBackend[], factory = contextFactory(config), options?: { ephemeralDefaultContext?: boolean }) {
  const backend = new BrowserServerBackend(config, factory, undefined, options);
  localBackends.push(backend);
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
  return backend;
}

async function listTabsThroughMcp(config: FullConfig, localBackends: BrowserServerBackend[]) {
  const backend = await startBackend(config, localBackends);
  const result = await backend.callTool('browser_tabs', { action: 'list' });
  const text = textOf(result);
  return { result, text };
}

const transferLimit = 'Cannot transfer files larger than 50Mb';
it.for([
  { mode: 'attach', local: undefined, restricted: false, error: transferLimit },
  { mode: 'attach', local: true, restricted: false, error: undefined },
  { mode: 'launch', local: false, restricted: false, error: transferLimit },
  { mode: 'launch', local: true, restricted: false, error: undefined },
  { mode: 'attach', local: true, restricted: true, error: 'Restricted uploads exceed the 50 MiB total limit' },
])('uploads over 50 MiB via CDP $mode (local: $local, restricted: $restricted)', async ({ mode, local, restricted, error }, ctx) => {
  if (restricted && process.platform !== 'darwin' && process.platform !== 'linux')
    ctx.skip('Restricted uploads require macOS or Linux');
  const directory = await makeTempDir('mcp-cdp-upload-');
  const file = path.join(directory, 'large.bin');
  const size = 50 * 1024 * 1024 + 1;
  await fs.writeFile(file, 'CDP');
  await fs.truncate(file, size);

  const { browsers, backends } = trackCleanup(ctx);
  const { endpoint, port, setup } = await launchDisposableBrowser(browsers);
  browsers.push(setup);
  const page = await setup.contexts()[0].newPage();
  await page.setContent('<input type="file" aria-label="Upload">');
  const connection = mode === 'attach' ? { cdpEndpoint: endpoint } : {
    cdpLaunch: { command: process.execPath, args: ['-e', forwarder, '{port}', String(port)] },
  };
  const config = await resolveConfig({
    browser: { ...connection, cdpIsLocal: local, allowedUploadDirs: restricted ? [directory] : undefined },
    timeouts: { settle: 0 },
  });
  const backend = await startBackend(config, backends);
  const snapshot = textOf(await backend.callTool('browser_snapshot', {}));
  const ref = snapshot.match(/"Upload" \[ref=([^\]]+)\]/)?.[1];
  expect(ref, snapshot).toBeDefined();
  const click = await backend.callTool('browser_click', { element: 'Upload', ref });
  expect(textOf(click)).toContain('browser_file_upload');
  const result = await backend.callTool('browser_file_upload', { paths: [file] });
  if (error) {
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(error);
    expect(await page.$eval('input', input => input.files?.length)).toBe(0);
    return;
  }
  expect(result.isError, textOf(result)).not.toBe(true);
  expect(await page.$eval('input', async input => {
    const selected = input.files?.[0];
    return selected && { name: selected.name, size: selected.size, prefix: await selected.slice(0, 3).text() };
  })).toEqual({ name: 'large.bin', size, prefix: 'CDP' });
});

it.concurrent('requires an explicit index to close a tab from a fresh CDP backend', async ctx => {
  const { browsers, backends } = trackCleanup(ctx);
  const { endpoint, setup } = await launchDisposableBrowser(browsers);
  try {
    const context = setup.contexts()[0];
    await (await context.newPage()).goto(`${origin}/first`);
    await (await context.newPage()).goto(`${origin}/second`);
  } finally {
    await setup.close();
  }
  const config = await resolveConfig({ browser: { cdpEndpoint: endpoint }, timeouts: { settle: 0 } });
  const factory = contextFactory(config);
  const freshBackend = () => startBackend(config, backends, factory, { ephemeralDefaultContext: true });
  const before = await listTabs(endpoint);
  expect(before.map(tab => tab.url)).toEqual([`${origin}/first`, `${origin}/second`]);
  const selecting = await freshBackend();
  const selected = await selecting.callTool('browser_tabs', { action: 'select', index: 1 });
  expect(selected.isError).not.toBe(true);
  const selectedText = textOf(selected);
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

it.concurrent('runs page tools on an existing tab, each from a fresh CDP backend', async ctx => {
  const { browsers, backends } = trackCleanup(ctx);
  const { endpoint, setup } = await launchDisposableBrowser(browsers);
  try {
    await (await setup.contexts()[0].newPage()).goto(`${origin}/healthy`);
  } finally {
    await setup.close();
  }
  const config = await resolveConfig({ browser: { cdpEndpoint: endpoint }, timeouts: { settle: 0 } });
  for (const [name, args, expected] of [
    ['browser_wait_for', { text: 'Still here' }, 'Waited for Still here'],
    ['browser_evaluate', { function: '() => document.title' }, 'Healthy tab'],
    ['scan_page', {}, `URL: ${origin}/healthy`],
  ] as const) {
    const backend = await startBackend(config, backends);
    const result = await backend.callTool(name, args);
    const text = textOf(result);
    expect(result.isError, `${name}: ${text}`).not.toBe(true);
    expect(text).toContain(expected);
  }
});

describe.concurrent('CDP attach with a tab without a renderer (#244)', () => {
  it('attaches via --cdp-endpoint without touching the user\'s tabs', async ctx => {
    const { browsers, backends } = trackCleanup(ctx);
    const { endpoint, tabs } = await launchWithCrashedTab(browsers);
    const config = await resolveConfig({ browser: { cdpEndpoint: endpoint, cdpTimeout: 2000 }, timeouts: { settle: 50 } });
    const { result, text } = await listTabsThroughMcp(config, backends);
    expect(result.isError, text).not.toBe(true);
    expect(text).toContain(`${origin}/healthy`);
    expect(text).not.toContain(`${origin}/doomed`);
    expect(await listTabs(endpoint)).toEqual(tabs);
  });

  it('attaches via --cdp-launch without touching the user\'s tabs', async ctx => {
    const { browsers, backends } = trackCleanup(ctx);
    const { endpoint, port, tabs } = await launchWithCrashedTab(browsers);
    // The "launched application" forwards its CDP port to the prepared
    // browser, so the tab has crashed before the launch path's first attach.
    const config = await resolveConfig({
      browser: {
        cdpLaunch: { command: process.execPath, args: ['-e', forwarder, '{port}', String(port)], startupTimeoutMs: 3000 },
        cdpTimeout: 1000,
      },
      timeouts: { settle: 50 },
    });
    const { result, text } = await listTabsThroughMcp(config, backends);
    expect(result.isError, text).not.toBe(true);
    expect(text).toContain(`${origin}/healthy`);
    expect(text).not.toContain(`${origin}/doomed`);
    expect(await listTabs(endpoint)).toEqual(tabs);
  });
});

/** A disposable browser with one healthy tab and one whose renderer is busy. */
async function launchWithBusyTab(localBrowsers: Browser[]) {
  busyTab.spinning = Promise.withResolvers<void>();
  const { endpoint, setup } = await launchDisposableBrowser(localBrowsers);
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
    const backend = await startBackend(config, backends);

    const firstList = await backend.callTool('browser_tabs', { action: 'list' });
    const firstText = textOf(firstList);
    expect(firstList.isError, firstText).not.toBe(true);
    expect(firstText).toContain(`${origin}/healthy`);
    expect(firstText).not.toContain(`${origin}/busy`);

    const snapshot = await backend.callTool('browser_snapshot', {});
    const snapshotText = textOf(snapshot);
    expect(snapshot.isError, snapshotText).not.toBe(true);
    expect(snapshotText).toContain('Still here');

    busyTab.release();
    await expect.poll(async () => {
      const listed = await backend.callTool('browser_tabs', { action: 'list' });
      return textOf(listed);
    }, { timeout: 10_000, interval: 250 }).toContain(`${origin}/busy`);

    const finalList = await backend.callTool('browser_tabs', { action: 'list' });
    const finalText = textOf(finalList);
    expect(finalText).toContain('Unblocked tab');
    expect(finalText).toContain(`${origin}/healthy`);
    expect((await listTabs(endpoint)).map(tab => tab.url)).toEqual([`${origin}/busy`, `${origin}/healthy`]);
  }, 35_000);
});
