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

import fc from 'fast-check';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/client';
import { BrowserServerBackend } from '@/browserServerBackend';
import { contextFactory } from '@/browser/browserContextFactory';
import { resolveCLIConfig, resolveConfig } from '@/config';
import { wrapInProcess } from '@/mcp/server';

let nextDarkReload: ((proceed: () => void) => void) | undefined;
let nextEvaluateRelease: ((release: () => void) => void) | undefined;
const resizeWaiters: (() => void)[] = [];
const darkWaiters: (() => void)[] = [];
// The image without alt text is only rendered at narrow widths, so a variant
// scanned at the wrong viewport changes the finding.
const server = http.createServer((request, response) => {
  if (request.url === '/resized') {
    for (const wake of resizeWaiters.splice(0))
      wake();
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.url === '/dark-applied') {
    for (const wake of darkWaiters.splice(0))
      wake();
    response.writeHead(204);
    response.end();
    return;
  }
  if (request.url === '/wait-evaluate-release') {
    const release = () => {
      response.writeHead(204);
      response.end();
    };
    const held = nextEvaluateRelease;
    nextEvaluateRelease = undefined;
    if (held)
      held(release);
    else
      release();
    return;
  }
  // The page alerts the first time anything in its own world reads a media
  // query, which the scan's capture of the original state is the first to do.
  if (request.url === '/alert-on-read') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><html lang="en"><title>Alert on read</title><main><h1>Alert on read</h1></main>
      <script>const original = window.matchMedia; let alerted = false;
      window.matchMedia = function (query) { if (!alerted) { alerted = true; alert('media read'); } return original.call(window, query); };</script></html>`);
    return;
  }
  // The image without alt text is only rendered in dark mode, so a dark
  // variant scanned in light mode loses the finding.
  if (request.url === '/dark-mode') {
    const respond = () => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<!doctype html><html lang="en"><title>Dark</title>
        <style>img { display: none } @media (prefers-color-scheme: dark) { img { display: block } }</style>
        <main><h1>Dark</h1><img src="/missing.png" width="10" height="10"></main>
        <script>matchMedia('(prefers-color-scheme: dark)').addEventListener('change', event => { if (event.matches) fetch('/dark-applied'); });</script></html>`);
    };
    const held = nextDarkReload;
    nextDarkReload = undefined;
    if (held)
      held(respond);
    else
      respond();
    return;
  }
  if (request.url === '/checkout') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><html lang="en"><title>Checkout</title><main><button></button></main>
      <script>if (innerWidth < 500) {
        history.replaceState(null, '', '/mobile-help');
        document.querySelector('main').textContent = 'Please use desktop checkout.';
      } else if (innerWidth < 850) {
        document.querySelector('button').textContent = 'Pay';
      }</script></html>`);
    return;
  }
  if (request.url === '/dialog') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><html lang="en"><title>Dialog</title><main><h1>Dialog</h1></main>
      <script>addEventListener('resize', () => { if (innerWidth < 500) alert('narrow layout'); });</script></html>`);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<!doctype html><html lang="en"><title>Matrix</title>
    <style>img { display: none } @media (max-width: 500px) { img { display: block } }</style>
    <main><h1>Matrix</h1><img src="/missing.png" width="10" height="10"></main>
    <script>addEventListener('resize', () => { if (innerWidth < 500) fetch('/resized'); });</script></html>`);
});
let client: Client;
let directory: string;
let origin: string;

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
}

// One server, two connections: each gets its own MCP context, but both attach
// to the browser's existing context and so share its pages.
async function withSharedBrowser(run: (connect: (name: string) => Promise<Client>) => Promise<void>): Promise<void> {
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const browser = await chromium.launch({ args: [`--remote-debugging-port=${port}`] });
  const config = await resolveConfig({ browser: { cdpEndpoint: `http://127.0.0.1:${port}`, cdpTimeout: 5000 }, timeouts: { settle: 0 }, outputDir: directory });
  const factory = contextFactory(config);
  const clients: Client[] = [];
  try {
    await run(async name => {
      const each = new Client({ name, version: '1' });
      clients.push(each);
      await each.connect(await wrapInProcess(new BrowserServerBackend(config, factory)));
      return each;
    });
  } finally {
    for (const each of clients)
      await each.close();
    await browser.close();
  }
}

function findings(report: { variants: { name: string, nodeCountByRuleId: Record<string, number> }[] }) {
  return report.variants.map(variant => [variant.name, variant.nodeCountByRuleId]);
}

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP fixture server');
  origin = `http://127.0.0.1:${address.port}`;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-page-matrix-admission-'));
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, timeoutSettle: 0, outputDir: directory, viewportSize: '1280,720' });
  client = new Client({ name: 'scan-page-matrix-admission-test', version: '1' });
  await client.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  const navigated = await client.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/` } });
  expect(navigated.isError, text(navigated)).not.toBe(true);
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

it('rejects an overlapping matrix scan so neither call measures or restores the other\'s variant', async () => {
  const mobileApplied = new Promise<void>(resolve => resizeWaiters.push(resolve));
  const first = client.callTool({ name: 'scan_page_matrix', arguments: {
    reportFile: 'first.json', waitAfterApplyMs: 300, withRules: ['image-alt'],
    variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 375, height: 812 } }],
  } });
  await mobileApplied;

  // Started while the first call holds the mobile viewport: admitted, it would
  // capture 375px as the original, switch the first call's mobile scan to
  // 1280px, and restore 375px after the first call finished.
  const overlapping = await client.callTool({ name: 'scan_page_matrix', arguments: {
    reportFile: 'overlapping.json', waitAfterApplyMs: 300, withRules: ['image-alt'],
    variants: [{ name: 'desktop', viewport: { width: 1280, height: 720 } }],
  } });
  expect(overlapping.isError).toBe(true);
  expect(text(overlapping)).toContain('is busy');

  const firstResult = await first;
  expect(firstResult.isError, text(firstResult)).not.toBe(true);
  const report = JSON.parse(await fs.readFile(path.join(directory, 'first.json'), 'utf8'));
  expect(report.variants.map((variant: { name: string, nodeCountByRuleId: Record<string, number> }) => [variant.name, variant.nodeCountByRuleId])).toEqual([
    ['baseline', {}],
    ['mobile', { 'image-alt': 1 }],
  ]);

  const viewport = await client.callTool({ name: 'browser_evaluate', arguments: { function: '() => `${innerWidth}x${innerHeight}`' } });
  expect(text(viewport)).toContain('1280x720');
});

it('reports a dialog opened by a variant and restores the original state once it is answered', async () => {
  const navigated = await client.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/dialog` } });
  expect(navigated.isError, text(navigated)).not.toBe(true);
  const state = '() => `${innerWidth}x${innerHeight} zoom=${document.documentElement.style.zoom || "none"} dark=${matchMedia("(prefers-color-scheme: dark)").matches}`';
  expect(text(await client.callTool({ name: 'browser_evaluate', arguments: { function: state } }))).toContain('1280x720 zoom=none dark=false');

  // The alert pauses the page, so every later page command waits on it; the
  // scan must not hold the context until something answers the dialog.
  const scan = await client.callTool({ name: 'scan_page_matrix', arguments: {
    reportFile: 'dialog.json', waitAfterApplyMs: 1000, withRules: ['image-alt'],
    variants: [{ name: 'baseline' }, { name: 'narrow', viewport: { width: 375, height: 812 }, media: { colorScheme: 'dark' }, zoomPercent: 150 }],
  } }, { timeout: 15_000 });
  expect(scan.isError).toBe(true);
  expect(text(scan)).toContain('opened a dialog during variant "narrow"');
  expect(text(scan)).toContain('narrow layout');
  await expect(fs.access(path.join(directory, 'dialog.json'))).rejects.toThrow();

  // The restore is still pending, so a page change now would be overwritten by it.
  const resize = await client.callTool({ name: 'browser_resize', arguments: { width: 900, height: 600 } }, { timeout: 15_000 });
  expect(resize.isError).toBe(true);
  expect(text(resize)).toContain('busy because "scan_page_matrix" requires exclusive access');

  const answered = await client.callTool({ name: 'browser_handle_dialog', arguments: { accept: true } }, { timeout: 15_000 });
  expect(answered.isError, text(answered)).not.toBe(true);
  await expect.poll(async () => text(await client.callTool({ name: 'browser_evaluate', arguments: { function: state } })), { timeout: 5000, interval: 100 }).toContain('1280x720 zoom=none dark=false');

  // The page claim is released after the restore, so the page can be scanned again.
  const again = await client.callTool({ name: 'scan_page_matrix', arguments: {
    reportFile: 'after-dialog.json', withRules: ['image-alt'], variants: [{ name: 'baseline' }],
  } });
  expect(again.isError, text(again)).not.toBe(true);

  // Once restored, page changes are admitted and survive.
  const resized = await client.callTool({ name: 'browser_resize', arguments: { width: 900, height: 600 } });
  expect(resized.isError, text(resized)).not.toBe(true);
  await expect.poll(async () => text(await client.callTool({ name: 'browser_evaluate', arguments: { function: state } })), { timeout: 5000, interval: 100 }).toContain('900x600 zoom=none dark=false');
  await client.callTool({ name: 'browser_resize', arguments: { width: 1280, height: 720 } });
});

it('property: another client sharing the page cannot change it while a matrix scan is active', async () => {
  await withSharedBrowser(async connect => {
    const first = await connect('matrix-client-a');
    const second = await connect('matrix-client-b');
    const navigated = await first.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/dark-mode` } });
    expect(navigated.isError, text(navigated)).not.toBe(true);
    const attached = await second.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
    expect(text(attached)).toContain(`${origin}/dark-mode`);

    const held = Promise.withResolvers<() => void>();
    nextDarkReload = held.resolve;
    const firstScan = first.callTool({ name: 'scan_page_matrix', arguments: {
      reportFile: 'shared-first.json', waitAfterApplyMs: 0, withRules: ['image-alt'], reloadBetweenVariants: true,
      variants: [{ name: 'dark', media: { colorScheme: 'dark' } }],
    } });
    // Hold the variant's reload, not a wall-clock timer, while the other client tries different calls.
    const reloadOrResult = await Promise.race([held.promise, firstScan]).finally(() => { nextDarkReload = undefined; });
    expect(typeof reloadOrResult, 'scan_page_matrix returned before its variant reload').toBe('function');
    const resume = reloadOrResult as () => void;
    try {
      const competitors = [
        { name: 'browser_emulate_media', arguments: { colorScheme: 'light' } },
        { name: 'browser_resize', arguments: { width: 700, height: 500 } },
        { name: 'browser_navigate', arguments: { url: origin + '/checkout' } },
        { name: 'scan_page_matrix', arguments: { reportFile: 'shared-second.json', variants: [{ name: 'zoom-200', zoomPercent: 200 }] } },
      ];
      await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: competitors.length - 1 }), { minLength: 1, maxLength: 4 }),
          async order => {
            for (const i of order) {
              const result = await second.callTool(competitors[i]);
              expect(result.isError).toBe(true);
              expect(text(result)).toContain('busy because "scan_page_matrix"');
            }
          }), { numRuns: 8, examples: [[[0, 3]], [[2, 1]]] });
    } finally {
      resume();
      await firstScan;
    }

    const firstResult = await firstScan;
    expect(firstResult.isError, text(firstResult)).not.toBe(true);
    const report = JSON.parse(await fs.readFile(path.join(directory, 'shared-first.json'), 'utf8'));
    expect(report.variants.map((variant: { name: string, nodeCountByRuleId: Record<string, number> }) => [variant.name, variant.nodeCountByRuleId])).toEqual([
      ['dark', { 'image-alt': 1 }],
    ]);

    // The claim ends with the scan, so the other client's page changes are admitted again.
    const dark = '() => `dark=${matchMedia("(prefers-color-scheme: dark)").matches}`';
    expect(text(await second.callTool({ name: 'browser_evaluate', arguments: { function: dark } }))).toContain('dark=false');
    const emulated = await second.callTool({ name: 'browser_emulate_media', arguments: { colorScheme: 'dark' } });
    expect(emulated.isError, text(emulated)).not.toBe(true);
    expect(text(await second.callTool({ name: 'browser_evaluate', arguments: { function: dark } }))).toContain('dark=true');
  });
});

it('refuses a matrix scan while another client\'s call is still running on the shared page', async () => {
  await withSharedBrowser(async connect => {
    const first = await connect('matrix-client-a');
    const second = await connect('matrix-client-b');
    const navigated = await first.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/dark-mode` } });
    expect(navigated.isError, text(navigated)).not.toBe(true);
    await second.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });

    // Running while the scan applies dark mode, this hides the image the dark
    // variant should report; unanswered it waits until the test releases it.
    const held = Promise.withResolvers<() => void>();
    nextEvaluateRelease = held.resolve;
    const waiting = second.callTool({ name: 'browser_evaluate', arguments: { function: `() => new Promise(resolve => {
      const query = matchMedia('(prefers-color-scheme: dark)');
      const finish = outcome => { query.removeEventListener('change', onChange); resolve(outcome); };
      const onChange = () => { if (query.matches) { document.querySelector('img').style.display = 'none'; finish('hid'); } };
      query.addEventListener('change', onChange);
      fetch('/wait-evaluate-release').then(() => finish('gave up'));
    })` } });
    const releaseOrResult = await Promise.race([held.promise, waiting]).finally(() => { nextEvaluateRelease = undefined; });
    if (typeof releaseOrResult !== 'function')
      void held.promise.then(lateRelease => lateRelease());
    expect(typeof releaseOrResult, 'browser_evaluate returned before its release request arrived').toBe('function');
    const release = releaseOrResult as () => void;

    try {
      const overlapping = await first.callTool({ name: 'scan_page_matrix', arguments: {
        reportFile: 'shared-overlapping.json', waitAfterApplyMs: 200, withRules: ['image-alt'],
        variants: [{ name: 'dark', media: { colorScheme: 'dark' } }],
      } });
      expect(overlapping.isError, text(overlapping)).toBe(true);
      expect(text(overlapping)).toContain('busy because "browser_evaluate", started by another client sharing this browser, is still running on this page');
      await expect(fs.access(path.join(directory, 'shared-overlapping.json'))).rejects.toThrow();
    } finally {
      release();
    }
    expect(text(await waiting)).toContain('gave up');

    // Once the other call finished, the same scan reports the dark-only image.
    const control = await first.callTool({ name: 'scan_page_matrix', arguments: {
      reportFile: 'shared-control.json', waitAfterApplyMs: 0, withRules: ['image-alt'],
      variants: [{ name: 'dark', media: { colorScheme: 'dark' } }],
    } });
    expect(control.isError, text(control)).not.toBe(true);
    expect(findings(JSON.parse(await fs.readFile(path.join(directory, 'shared-control.json'), 'utf8')))).toEqual([['dark', { 'image-alt': 1 }]]);
  });
});

it('checks the claim on the page a cold client\'s first navigation and an indexed tab close would use', async () => {
  await withSharedBrowser(async connect => {
    const first = await connect('matrix-client-a');
    const navigated = await first.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/dark-mode` } });
    expect(navigated.isError, text(navigated)).not.toBe(true);
    const scanDark = (reportFile: string) => first.callTool({ name: 'scan_page_matrix', arguments: {
      reportFile, waitAfterApplyMs: 300, withRules: ['image-alt'],
      variants: [{ name: 'dark', media: { colorScheme: 'dark' } }],
    } });

    // The second client has no tab when its first call is admitted; the page
    // its navigation would replace is the one under the scan.
    let darkApplied = new Promise<void>(resolve => darkWaiters.push(resolve));
    let scan = scanDark('cold-first.json');
    await darkApplied;
    const second = await connect('matrix-client-b');
    const replaced = await second.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/` } });
    expect(replaced.isError, text(replaced)).toBe(true);
    expect(text(replaced)).toContain('busy because "scan_page_matrix"');
    let result = await scan;
    expect(result.isError, text(result)).not.toBe(true);
    let report = JSON.parse(await fs.readFile(path.join(directory, 'cold-first.json'), 'utf8'));
    expect(report.metadata.url).toBe(`${origin}/dark-mode`);
    expect(findings(report)).toEqual([['dark', { 'image-alt': 1 }]]);

    // From its own new tab the second client names the scanned tab by index.
    const opened = await second.callTool({ name: 'browser_tabs', arguments: { action: 'new' } });
    expect(opened.isError, text(opened)).not.toBe(true);
    // A background page renders no media query changes, so bring it forward.
    const selected = await first.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: 0 } });
    expect(selected.isError, text(selected)).not.toBe(true);
    darkApplied = new Promise<void>(resolve => darkWaiters.push(resolve));
    scan = scanDark('indexed-close.json');
    await darkApplied;
    const closed = await second.callTool({ name: 'browser_tabs', arguments: { action: 'close', index: 0 } });
    expect(closed.isError, text(closed)).toBe(true);
    expect(text(closed)).toContain('busy because "scan_page_matrix"');
    result = await scan;
    expect(result.isError, text(result)).not.toBe(true);
    report = JSON.parse(await fs.readFile(path.join(directory, 'indexed-close.json'), 'utf8'));
    expect(findings(report)).toEqual([['dark', { 'image-alt': 1 }]]);

    // Its own tab is not claimed, so it stays usable throughout.
    const own = await second.callTool({ name: 'browser_tabs', arguments: { action: 'close', index: 1 } });
    expect(own.isError, text(own)).not.toBe(true);
  });
});

it('lets browser_close tear down a restore left waiting on a dialog when browser_handle_dialog is blocked', async () => {
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, timeoutSettle: 0, outputDir: directory, viewportSize: '1280,720', blockedTools: ['browser_handle_dialog'] });
  const blocked = new Client({ name: 'scan-page-matrix-blocked-dialog-test', version: '1' });
  await blocked.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  try {
    const navigated = await blocked.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/dialog` } });
    expect(navigated.isError, text(navigated)).not.toBe(true);

    const scan = await blocked.callTool({ name: 'scan_page_matrix', arguments: {
      reportFile: 'blocked-dialog.json', waitAfterApplyMs: 1000, withRules: ['image-alt'],
      variants: [{ name: 'baseline' }, { name: 'narrow', viewport: { width: 375, height: 812 } }],
    } }, { timeout: 15_000 });
    expect(scan.isError).toBe(true);
    expect(text(scan)).toContain('opened a dialog during variant "narrow"');
    // The guidance must not send the client to a tool this server rejects.
    expect(text(scan)).toContain('would be handled by the "browser_handle_dialog" tool, but this server blocks it (blockedTools)');
    expect(text(scan)).not.toMatch(/answer it with browser_handle_dialog|can be handled by/);

    // Ordinary page changes still wait for the restore, but teardown cancels it.
    const resize = await blocked.callTool({ name: 'browser_resize', arguments: { width: 900, height: 600 } }, { timeout: 15_000 });
    expect(text(resize)).toContain('busy because "scan_page_matrix" requires exclusive access');
    const closed = await blocked.callTool({ name: 'browser_close', arguments: {} }, { timeout: 15_000 });
    expect(closed.isError, text(closed)).not.toBe(true);

    const reopened = await blocked.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/` } });
    expect(reopened.isError, text(reopened)).not.toBe(true);
    const state = '() => `${innerWidth}x${innerHeight} zoom=${document.documentElement.style.zoom || "none"}`';
    expect(text(await blocked.callTool({ name: 'browser_evaluate', arguments: { function: state } }))).toContain('1280x720 zoom=none');
  } finally {
    await blocked.callTool({ name: 'browser_close', arguments: {} }).catch(() => {});
    await blocked.close();
  }
});

it('reports a dialog opened while the original state is read, leaving nothing for browser_close to wait on', async () => {
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, timeoutSettle: 0, outputDir: directory, viewportSize: '1280,720', blockedTools: ['browser_handle_dialog'] });
  const blocked = new Client({ name: 'scan-page-matrix-capture-dialog-test', version: '1' });
  await blocked.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  try {
    const navigated = await blocked.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/alert-on-read` } });
    expect(navigated.isError, text(navigated)).not.toBe(true);

    const scan = await blocked.callTool({ name: 'scan_page_matrix', arguments: {
      reportFile: 'capture-dialog.json', withRules: ['image-alt'],
      variants: [{ name: 'baseline' }, { name: 'dark', media: { colorScheme: 'dark' } }],
    } }, { timeout: 15_000 });
    expect(scan.isError).toBe(true);
    expect(text(scan)).toContain('opened a dialog while the matrix scan was reading its original viewport, media and zoom');
    expect(text(scan)).toContain('media read');
    expect(text(scan)).not.toContain('attempt to restore');
    await expect(fs.access(path.join(directory, 'capture-dialog.json'))).rejects.toThrow();

    const closed = await blocked.callTool({ name: 'browser_close', arguments: {} }, { timeout: 15_000 });
    expect(closed.isError, text(closed)).not.toBe(true);
  } finally {
    await blocked.callTool({ name: 'browser_close', arguments: {} }).catch(() => {});
    await blocked.close();
  }
});

it('lets browser_session_close close a session whose restore waits on a dialog nothing can answer', async () => {
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, timeoutSettle: 0, outputDir: directory, viewportSize: '1280,720', blockedTools: ['browser_handle_dialog', 'browser_close'] });
  const blocked = new Client({ name: 'scan-page-matrix-session-close-test', version: '1' });
  await blocked.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  try {
    const opened = await blocked.callTool({ name: 'browser_session_open', arguments: {} });
    expect(opened.isError, text(opened)).not.toBe(true);
    const browserSessionId = (opened.structuredContent as { browserSessionId: string }).browserSessionId;
    const navigated = await blocked.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/dialog`, browserSessionId } });
    expect(navigated.isError, text(navigated)).not.toBe(true);

    const scan = await blocked.callTool({ name: 'scan_page_matrix', arguments: {
      browserSessionId, reportFile: 'session-dialog.json', waitAfterApplyMs: 1000, withRules: ['image-alt'],
      variants: [{ name: 'baseline' }, { name: 'narrow', viewport: { width: 375, height: 812 } }],
    } }, { timeout: 15_000 });
    expect(scan.isError).toBe(true);
    expect(text(scan)).toContain('opened a dialog during variant "narrow"');

    // Only the background restore remains, and closing the session cancels it.
    const closed = await blocked.callTool({ name: 'browser_session_close', arguments: { browserSessionId } }, { timeout: 15_000 });
    expect(closed.isError, text(closed)).not.toBe(true);
    const after = await blocked.callTool({ name: 'browser_tabs', arguments: { action: 'list', browserSessionId } });
    expect(text(after)).toContain('Unknown browserSessionId');
  } finally {
    await blocked.close();
  }
});

it('does not report resolved violations when the mobile layout navigates to a different URL', async () => {
  const checkout = `${origin}/checkout`;
  const mobileHelp = `${origin}/mobile-help`;
  const nav = await client.callTool({ name: 'browser_navigate', arguments: { url: checkout } });
  expect(nav.isError, text(nav)).not.toBe(true);
  const scan = await client.callTool({ name: 'scan_page_matrix', arguments: {
    reportFile: 'checkout.json', withRules: ['button-name'], reloadBetweenVariants: true, waitAfterApplyMs: 0,
    variants: [
      { name: 'desktop' }, { name: 'tablet', viewport: { width: 768, height: 720 } }, { name: 'mobile', viewport: { width: 375, height: 812 } },
    ],
  } });
  expect(scan.isError, text(scan)).not.toBe(true);
  const report = JSON.parse(await fs.readFile(path.join(directory, 'checkout.json'), 'utf8'));
  expect(findings(report)).toEqual([['desktop', { 'button-name': 1 }], ['tablet', {}], ['mobile', {}]]);
  expect(report.variants[2].diffFromBaseline).toBeNull();
  expect(report.variants[2].targetChangesFromBaseline).toBeNull();
  expect(report.metadata.url).toBe(checkout);
  expect(report.variants.map((variant: { differentPageUrl: string | null }) => variant.differentPageUrl)).toEqual([null, null, mobileHelp]);
  expect(scan.structuredContent).toMatchObject({ page: { url: checkout }, variants: [
    { differentPageUrl: null, resolvedViolationIds: [] },
    { differentPageUrl: null, resolvedViolationIds: ['button-name'] },
    { differentPageUrl: mobileHelp, newViolationIds: null, resolvedViolationIds: null, changedRuleIds: null, changedTargetRuleIds: null },
  ] });
  expect(text(scan)).toContain('n/a (page URL differs from baseline)');
});
