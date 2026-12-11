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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Route } from 'playwright-core';
import { BrowserServerBackend } from '../../../src/browserServerBackend.js';
import { resolveConfig } from '../../../src/config.js';
import { Tab } from '../../../src/browser/tab.js';

describe('navigation interrupted by a load-time dialog', () => {
  let browser: Browser;
  let browserContext: BrowserContext;
  let backend: BrowserServerBackend;
  let config: Awaited<ReturnType<typeof resolveConfig>>;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, chromiumSandbox: false });
  });

  beforeEach(async () => {
    config = await resolveConfig({
      browser: { browserName: 'chromium', isolated: true },
      timeouts: { navigationTimeout: 15000, defaultTimeout: 5000, settle: 0 },
    });
    backend = new BrowserServerBackend(config, {
      createContext: async () => {
        browserContext = await browser.newContext();
        const heldRequest = Promise.withResolvers<Route>();
        let firstDelayedNavigation = true;
        await browserContext.route('http://fixture.local/**', async route => {
          const type = new URL(route.request().url()).pathname.slice(1);
          // 'outgoing' keeps a request open and alerts once it is answered, which
          // happens only when 'delayed' is requested: its dialog opens while the
          // crawl is already navigating away, before 'delayed' commits.
          if (type === 'hold') {
            heldRequest.resolve(route);
            return;
          }
          if (type === 'delayed' && firstDelayedNavigation) {
            firstDelayedNavigation = false;
            await (await heldRequest.promise).fulfill({ body: '' });
            // Keep this navigation pending until the outgoing dialog retires
            // its tab. The retry in a fresh tab receives the destination.
            return;
          }
          // 'late' opens its dialog once the document is parsed and interactive, so
          // the navigation itself succeeds and only the work after it is frozen.
          const script = type === 'late'
            ? '<script>addEventListener("load", () => alert("After load"));</script>'
            : type === 'outgoing'
              // Drops the session cookie just before its dialog, as a sign-out timer would.
              ? '<script>fetch("/hold").then(() => { document.cookie = "sid=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT"; alert("From the previous page"); });</script>'
              : type === 'outgoing-pushstate'
                // A same-document navigation first, which Playwright also reports as framenavigated.
                ? '<script>fetch("/hold").then(() => { history.pushState(null, "", location.pathname + "#moved"); alert("From the previous page"); });</script>'
                : type === 'beforeunload'
                  // Asks to confirm leaving once the user has interacted with the page.
                  ? '<script>addEventListener("beforeunload", e => { e.preventDefault(); e.returnValue = ""; });</script>'
                  : ['alert', 'confirm', 'prompt'].includes(type)
                    ? `<script>window.dialogResult = ${type}('During load');</script>`
                    : '';
          return route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html lang="en"><head><title>Load dialog</title></head><body>${script}<button>Loaded</button></body></html>`,
          });
        });
        return { browserContext, close: () => browserContext.close() };
      },
    });
    await backend.initialize({ notifyToolListChanged: vi.fn().mockResolvedValue(undefined) }, { name: 'vitest', version: 'load-dialog' });
  });

  afterEach(async () => {
    backend?.serverClosed();
    await browserContext?.close();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    { type: 'alert', accept: true, promptText: undefined, value: undefined },
    { type: 'confirm', accept: false, promptText: undefined, value: false },
    { type: 'prompt', accept: true, promptText: 'Provided', value: 'Provided' },
  ])('returns the $type before timeout and allows handling it', async ({ type, accept, promptText, value }) => {
    const navigation = backend.callTool('browser_navigate', { url: `http://fixture.local/${type}` });
    let navigationReturned = false;
    void navigation.then(() => { navigationReturned = true; });
    // Well below the navigation timeout: the unfixed implementation leaves
    // this tool waiting until its 15-second goto timeout expires.
    await vi.waitFor(() => expect(navigationReturned).toBe(true), { timeout: 5000 });
    const navigationResult = await navigation;
    expect(navigationResult.isError).not.toBe(true);
    expect(navigationResult.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(`"${type}" dialog with message "During load"`) });
    expect(navigationResult.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('await page.goto(') });

    const blocked = await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('browser_handle_dialog') });
    expect(browserContext.pages()[0].url()).toBe(`http://fixture.local/${type}`);

    const handled = await backend.callTool('browser_handle_dialog', { accept, promptText });
    expect(handled.isError).not.toBe(true);
    expect(handled.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('button "Loaded"') });
    expect(await browserContext.pages()[0].evaluate('window.dialogResult')).toBe(value);

    const next = await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
    expect(next.isError).not.toBe(true);
    expect(next.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('button "Loaded"') });
    expect(next.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('await page.goto(') });
  });

  it.each([
    { type: 'textbox', html: '<input aria-label="First" oninput="alert(\'Form prompt\')">', value: 'filled', role: 'textbox' },
    { type: 'checkbox', html: '<input type="checkbox" aria-label="First" onchange="alert(\'Form prompt\')">', value: 'true', role: 'checkbox' },
    { type: 'combobox', html: '<select aria-label="First" onchange="alert(\'Form prompt\')"><option>Old</option><option>New</option></select>', value: 'New', role: 'combobox' },
  ])('stops a form at a native dialog from $type without filling later fields', async ({ type, html, value, role }) => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`${html}<input aria-label="Later">`);
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const firstRef = text.match(new RegExp(`${role} "First" \\[ref=([^\\]]+)\\]`))![1];
    const laterRef = text.match(/textbox "Later" \[ref=([^\]]+)\]/)![1];
    const result = await backend.callTool('browser_fill_form', { fields: [
      { name: 'First', type, ref: firstRef, value },
      { name: 'Later', type: 'textbox', ref: laterRef, value: 'must wait' },
    ] });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('browser_handle_dialog') });
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('1 remaining field') });
    const handled = await backend.callTool('browser_handle_dialog', { accept: true });
    expect(handled.isError).not.toBe(true);
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('');
    await page.getByLabel('Later').fill('ready');
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('ready');
  });

  it('reports a dialog opened by browser_type and does not submit after it is answered', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`<form onsubmit="event.preventDefault(); window.submitted = true">
      <input aria-label="Query" oninput="prompt('New value')" onkeydown="window.keys = (window.keys ?? '') + event.key"></form>`);
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const ref = text.match(/textbox "Query" \[ref=([^\]]+)\]/)![1];

    const result = await backend.callTool('browser_type', { element: 'Query', ref, text: 'Interrupted', submit: true });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"prompt" dialog with message "New value"') });
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining(`.press('Enter')`) });

    const handled = await backend.callTool('browser_handle_dialog', { accept: true });
    expect(handled.isError).not.toBe(true);
    await expect(page.getByLabel('Query').inputValue()).resolves.toBe('Interrupted');
    expect(await page.evaluate('window.keys')).toBeUndefined();
    expect(await page.evaluate('window.submitted')).toBeUndefined();
  });

  it('reports a dialog opened by browser_type without submit', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`<input aria-label="Query" oninput="alert('Typed')">`);
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const ref = text.match(/textbox "Query" \[ref=([^\]]+)\]/)![1];

    const result = await backend.callTool('browser_type', { element: 'Query', ref, text: 'value' });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"alert" dialog with message "Typed"') });
  });

  it('returns a dialog opened by browser_drag with the replay code', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`<div role="button" aria-label="Source" style="width: 100px; height: 100px" onmousedown="alert('Dragging')">Source</div>
      <div role="button" aria-label="Target" style="width: 100px; height: 100px">Target</div>`);
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const startRef = text.match(/button "Source" \[ref=([^\]]+)\]/)![1];
    const endRef = text.match(/button "Target" \[ref=([^\]]+)\]/)![1];

    // The unfixed tool resolved its replay locators after the drag, which the open dialog blocks indefinitely.
    const drag = backend.callTool('browser_drag', { startElement: 'Source', startRef, endElement: 'Target', endRef });
    let dragReturned = false;
    void drag.then(() => { dragReturned = true; });
    await vi.waitFor(() => expect(dragReturned).toBe(true), { timeout: 5000 });
    const result = await drag;
    expect(result.isError).not.toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(`await page.getByRole('button', { name: 'Source' }).dragTo(page.getByRole('button', { name: 'Target' }));`) });
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"alert" dialog with message "Dragging"') });
    expect((await backend.callTool('browser_handle_dialog', { accept: true })).isError).not.toBe(true);
  });

  it('stops a form at a file chooser without filling later fields after cancellation', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`<input type="checkbox" aria-label="First" onchange="document.querySelector('input[type=file]').click()">
      <input type="file" hidden><input aria-label="Later"><input aria-label="Last">`);
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const firstRef = text.match(/checkbox "First" \[ref=([^\]]+)\]/)![1];
    const laterRef = text.match(/textbox "Later" \[ref=([^\]]+)\]/)![1];
    const lastRef = text.match(/textbox "Last" \[ref=([^\]]+)\]/)![1];
    const chooserOpened = page.waitForEvent('filechooser');
    const result = await backend.callTool('browser_fill_form', { fields: [
      { name: 'First', type: 'checkbox', ref: firstRef, value: 'true' },
      { name: 'Later', type: 'textbox', ref: laterRef, value: 'must wait' },
      { name: 'Last', type: 'textbox', ref: lastRef, value: 'must also wait' },
    ] });
    await chooserOpened;
    expect(result.isError).not.toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('browser_file_upload') });
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('2 remaining field(s) were not filled') });
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('');
    await expect(page.getByLabel('Last').inputValue()).resolves.toBe('');

    const handled = await backend.callTool('browser_file_upload', { paths: [] });
    expect(handled.isError).not.toBe(true);
    const after = await backend.callTool('browser_snapshot', {});
    expect(after.isError).not.toBe(true);
    expect(after.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('browser_file_upload') });
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('');
    await expect(page.getByLabel('Last').inputValue()).resolves.toBe('');
    await page.getByLabel('Later').fill('ready');
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('ready');
  });

  it('handles a dialog that opens while a file chooser is already open', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`<input type="file" aria-label="Upload" onclick="setTimeout(() => alert('Alert'), 100)">`);
    await page.evaluate(() => { document.title = 'Title'; });
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const ref = text.match(/button "Upload"[^\n]*\[ref=([^\]]+)\]/)![1];

    const clicked = await backend.callTool('browser_click', { element: 'Upload', ref });
    expect(clicked.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('browser_file_upload') });
    await vi.waitFor(async () => {
      const pending = await backend.callTool('browser_wait_for', { time: 0.001 });
      expect(pending.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"alert" dialog with message "Alert"') });
    });

    // An open dialog blocks the page, so it has to be answered before the file chooser.
    const uploadFirst = await backend.callTool('browser_file_upload', { paths: [] });
    expect(uploadFirst.isError).toBe(true);
    expect(uploadFirst.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('browser_handle_dialog') });

    const handled = await backend.callTool('browser_handle_dialog', { accept: true });
    expect(handled.isError).not.toBe(true);
    const handledText = handled.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(handledText).toContain('browser_file_upload');
    expect(handledText).not.toContain('"alert" dialog');

    expect((await backend.callTool('browser_file_upload', { paths: [] })).isError).not.toBe(true);
    // The page answers only once the dialog is closed.
    const evaluated = await backend.callTool('browser_evaluate', { function: '() => document.title' });
    expect(evaluated.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"Title"') });
  });

  it('navigates with browser_navigate while a file chooser is open', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`<input type="file" aria-label="Upload">`);
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const ref = text.match(/button "Upload"[^\n]*\[ref=([^\]]+)\]/)![1];
    const clicked = await backend.callTool('browser_click', { element: 'Upload', ref });
    expect(clicked.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('browser_file_upload') });

    const navigated = await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
    expect(navigated.isError).not.toBe(true);
    const navigatedText = navigated.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(navigatedText).toContain('await page.goto(');
    expect(navigatedText).toContain('- Page URL: http://fixture.local/after');
    expect(navigatedText).not.toContain('File chooser');
  });

  it('drops a file chooser when the page navigates away', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(`<input type="file" aria-label="Upload" onclick="setTimeout(() => location.href = 'http://fixture.local/after', 300)">`);
    const snapshot = await backend.callTool('browser_snapshot', {});
    const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    const ref = text.match(/button "Upload"[^\n]*\[ref=([^\]]+)\]/)![1];
    const clicked = await backend.callTool('browser_click', { element: 'Upload', ref });
    expect(clicked.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('browser_file_upload') });

    await vi.waitFor(async () => {
      const current = await backend.callTool('browser_snapshot', {});
      expect(current.isError).not.toBe(true);
      const currentText = current.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
      expect(currentText).toContain('- Page URL: http://fixture.local/after');
      expect(currentText).not.toContain('File chooser');
    });
    expect((await backend.callTool('browser_navigate', { url: 'http://fixture.local/form' })).isError).not.toBe(true);
  });

  it('names the blocked handler when a dialog appears and browser_handle_dialog is blocked', async () => {
    const blockedConfig = await resolveConfig({
      browser: { browserName: 'chromium', isolated: true },
      timeouts: { navigationTimeout: 15000, defaultTimeout: 5000, settle: 0 },
      blockedTools: ['browser_handle_dialog'],
    });
    let blockedContext: BrowserContext | undefined;
    const blockedBackend = new BrowserServerBackend(blockedConfig, {
      createContext: async () => {
        blockedContext = await browser.newContext();
        await blockedContext.route('http://fixture.local/**', route => route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html lang="en"><head><title>Load dialog</title></head><body><script>alert("During load");</script></body></html>',
        }));
        return { browserContext: blockedContext, close: () => blockedContext!.close() };
      },
    });
    await blockedBackend.initialize({ notifyToolListChanged: vi.fn().mockResolvedValue(undefined) }, { name: 'vitest', version: 'blocked-dialog' });
    try {
      const guidance = 'would be handled by the "browser_handle_dialog" tool, but this server blocks it (blockedTools)';
      const navigation = await blockedBackend.callTool('browser_navigate', { url: 'http://fixture.local/alert' });
      expect(navigation.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(guidance) });
      expect(navigation.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('undefined') });
      // Ordinary tools stay refused while the modal is open and repeat the same explanation.
      const refused = await blockedBackend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
      expect(refused.isError).toBe(true);
      expect(refused.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(guidance) });
      await expect(blockedBackend.callTool('browser_handle_dialog', { accept: true })).rejects.toThrow(/not found/);
    } finally {
      blockedBackend.serverClosed();
      await blockedContext?.close();
    }
  });

  it('delivers a navigation timeout that lands while the dialog is open, without server stack frames', async () => {
    config.timeouts.navigationTimeout = 500;
    const navigate = Tab.prototype.navigate;
    let tab: Tab | undefined;
    const interception = vi.spyOn(Tab.prototype, 'navigate').mockImplementation(function(this: Tab, ...args) {
      tab = this;
      return navigate.apply(this, args);
    });
    try {
      const navigation = await backend.callTool('browser_navigate', { url: 'http://fixture.local/alert' });
      expect(navigation.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"alert" dialog with message "During load"') });
    } finally {
      interception.mockRestore();
    }
    // The goto timeout expires while nobody has answered the dialog.
    await vi.waitFor(() => expect(tab!.consoleMessages().map(message => message.text)).toContainEqual(expect.stringContaining('Navigation failed after dialog interruption')), { timeout: 5000 });

    const handled = await backend.callTool('browser_handle_dialog', { accept: true });
    expect(handled.isError).not.toBe(true);
    expect(handled.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Navigation failed after dialog interruption: page.goto: Timeout 500ms exceeded') });
    const messages = await backend.callTool('browser_console_messages', {});
    const text = (messages.content[0] as { text: string }).text;
    expect(text).toContain('Error: Navigation failed after dialog interruption: page.goto: Timeout 500ms exceeded');
    expect(text).not.toMatch(/\n\s+at /);
  });

  it('reports a dialog-blocked crawl page as soon as its dialog opens, without evaluating the document', async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), 'mcp-crawl-dialog-'));
    config.outputDir = outputDir;
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
    const audit = backend.callTool('audit_site', {
      startUrl: 'http://fixture.local/alert',
      strategy: 'provided',
      urls: ['http://fixture.local/alert'],
      maxPages: 1,
      waitAfterNavigationMs: 0,
    });
    let auditReturned = false;
    void audit.then(() => { auditReturned = true; });
    try {
      // Far below the 15-second navigation timeout the page would otherwise wait out.
      await vi.waitFor(() => expect(auditReturned).toBe(true), { timeout: 5000 });
      const result = await audit;
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 0, erroredPages: 1 } });
      const files = await readdir(outputDir);
      expect(files).toHaveLength(1);
      const report = JSON.parse(await readFile(path.join(outputDir, files[0]), 'utf8'));
      expect(report.pages[0]).toMatchObject({
        status: 'error',
        error: expect.stringContaining('The page opened a dialog that the crawl does not answer, so it was not audited: "alert" dialog with message "During load"'),
      });
    } finally {
      await browserContext.close();
      await audit;
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  it.each([300])('reports a one-shot load dialog on a terminal HTTP %i page without retrying it', async status => {
    const outputDir = await mkdtemp(path.join(tmpdir(), 'mcp-crawl-dialog-'));
    config.outputDir = outputDir;
    try {
      await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
      let requests = 0;
      await browserContext.route('http://fixture.local/terminal', route => route.fulfill({
        status,
        contentType: 'text/html',
        // No Location: the browser commits this response instead of following a redirect.
        // On an incorrect retry the dialog is gone, making the audit look successful.
        body: `<!doctype html><html lang="en"><head><title>Terminal response</title></head><body>${++requests === 1 ? '<script>alert("Terminal response");</script>' : ''}<button>Loaded</button></body></html>`,
      }));
      const urls = ['first', 'terminal', 'second'].map(name => `http://fixture.local/${name}`);
      // One tab, so 'second' follows the dialog in the tab that froze.
      const result = await backend.callTool('audit_site', {
        startUrl: urls[0], strategy: 'provided', urls, maxPages: 3, waitAfterNavigationMs: 0, concurrency: 1,
      });

      expect(requests).toBe(1);
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 2, erroredPages: 1 } });
      const files = await readdir(outputDir);
      expect(files).toHaveLength(1);
      const report = JSON.parse(await readFile(path.join(outputDir, files[0]), 'utf8'));
      expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
        [urls[0], 'scanned'], [urls[1], 'error'], [urls[2], 'scanned'],
      ]);
      expect(report.pages[1].error).toContain('"alert" dialog with message "Terminal response"');
      expect(report.crawlTabRestarts).toEqual([{ url: urls[2] }]);
      expect(browserContext.pages()).toHaveLength(1);
      expect(browserContext.pages()[0].url()).toBe('http://fixture.local/after');
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  it('reports a one-shot load dialog opened by the first page of a just-opened crawl tab without retrying it', async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), 'mcp-crawl-dialog-'));
    config.outputDir = outputDir;
    try {
      await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
      let requests = 0;
      await browserContext.route('http://fixture.local/terminal', route => route.fulfill({
        status: 300,
        contentType: 'text/html',
        // On an incorrect retry the dialog is gone, making the audit look successful.
        body: `<!doctype html><html lang="en"><head><title>Terminal response</title></head><body>${++requests === 1 ? '<script>alert("Terminal response");</script>' : ''}<button>Loaded</button></body></html>`,
      }));
      const urls = ['first', 'terminal', 'second'].map(name => `http://fixture.local/${name}`);
      // Each page gets a worker of its own, so 'terminal' loads in a tab opened for it.
      const result = await backend.callTool('audit_site', {
        startUrl: urls[0], strategy: 'provided', urls, maxPages: 3, waitAfterNavigationMs: 0, concurrency: 3,
      });

      expect(requests).toBe(1);
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 2, erroredPages: 1 } });
      const files = await readdir(outputDir);
      const report = JSON.parse(await readFile(path.join(outputDir, files[0]), 'utf8'));
      expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
        [urls[0], 'scanned'], [urls[1], 'error'], [urls[2], 'scanned'],
      ]);
      expect(report.pages[1].error).toContain('"alert" dialog with message "Terminal response"');
      expect(browserContext.pages()).toHaveLength(1);
      expect(browserContext.pages()[0].url()).toBe('http://fixture.local/after');
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  it('does not let a dialog a crawled page opens fail the pages after it', async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), 'mcp-crawl-dialog-'));
    config.outputDir = outputDir;
    // Short enough that an unfixed crawl finishes and fails on its results, not on the clock.
    config.timeouts.navigationTimeout = 1000;
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
    const urls = ['alert', 'first', 'confirm', 'prompt', 'second'].map(name => `http://fixture.local/${name}`);
    // One tab, so every page after a dialog is the one that has to move on.
    const audit = backend.callTool('audit_site', {
      startUrl: urls[0], strategy: 'provided', urls, maxPages: 5, waitAfterNavigationMs: 0, concurrency: 1,
    });
    let auditReturned = false;
    void audit.then(() => { auditReturned = true; });
    try {
      // Without the fix every page after the first dialog waits out the navigation timeout and fails.
      await vi.waitFor(() => expect(auditReturned).toBe(true), { timeout: 15000 });
      const result = await audit;
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 2, erroredPages: 3 } });
      const files = await readdir(outputDir);
      expect(files).toHaveLength(1);
      const report = JSON.parse(await readFile(path.join(outputDir, files[0]), 'utf8'));
      expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
        [urls[0], 'error'], [urls[1], 'scanned'], [urls[2], 'error'], [urls[3], 'error'], [urls[4], 'scanned'],
      ]);
      // Each page after a dialog ran in a fresh tab, without the old tab's sessionStorage, and the report says so.
      expect(report.crawlTabRestarts).toEqual([{ url: urls[1] }, { url: urls[3] }, { url: urls[4] }]);
      expect(result.structuredContent).toMatchObject({ crawlTabRestarts: report.crawlTabRestarts });
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(`the crawl continued in a fresh tab from ${urls[1]}`) });
      // Only the pages that opened a dialog carry a note about it, and it names their own dialog.
      expect(report.pages[0].error).toContain('"alert" dialog with message "During load"');
      expect(report.pages[2].error).toContain('"confirm" dialog with message "During load"');
      expect(report.pages[3].error).toContain('"prompt" dialog with message "During load"');
      expect(report.pages[1].error).toBeNull();
      expect(report.pages[4].error).toBeNull();
      // Every crawl tab, including the ones a dialog froze, is gone; the tab the tool was called from is untouched.
      expect(browserContext.pages()).toHaveLength(1);
      const snapshot = await backend.callTool('browser_snapshot', {});
      expect(snapshot.isError).not.toBe(true);
      expect(snapshot.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('http://fixture.local/after') });
    } finally {
      await browserContext.close();
      await audit;
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  async function prepareCrawl() {
    const outputDir = await mkdtemp(path.join(tmpdir(), 'mcp-crawl-dialog-'));
    config.outputDir = outputDir;
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/after' });
    return outputDir;
  }

  // One tab, so each page is navigated to from the page before it.
  async function checkCrawl(outputDir: string, urls: string[], timeout: number, check: (result: Awaited<ReturnType<BrowserServerBackend['callTool']>>) => Promise<void>) {
    const audit = backend.callTool('audit_site', {
      startUrl: urls[0], strategy: 'provided', urls, maxPages: 3, waitAfterNavigationMs: 0, concurrency: 1,
    });
    let auditReturned = false;
    void audit.then(() => { auditReturned = true; });
    try {
      await vi.waitFor(() => expect(auditReturned).toBe(true), { timeout });
      await check(await audit);
    } finally {
      await browserContext.close();
      await audit;
      await rm(outputDir, { recursive: true, force: true });
    }
  }

  it('does not hang the crawl on a dialog that opens after the navigation succeeded', async () => {
    const outputDir = await prepareCrawl();
    const urls = ['first', 'late', 'second'].map(name => `http://fixture.local/${name}`);
    await checkCrawl(outputDir, urls, 8000, async result => {
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 2, erroredPages: 1 } });
      const files = await readdir(outputDir);
      const report = JSON.parse(await readFile(path.join(outputDir, files[0]), 'utf8'));
      expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
        [urls[0], 'scanned'], [urls[1], 'error'], [urls[2], 'scanned'],
      ]);
      expect(report.pages[1].error).toContain('"alert" dialog with message "After load"');
      expect(browserContext.pages()).toHaveLength(1);
    });
  });

  it('does not take a same-document navigation by the previous page for the next page committing', async () => {
    const outputDir = await prepareCrawl();
    const urls = ['outgoing-pushstate', 'delayed', 'second'].map(name => `http://fixture.local/${name}`);
    await checkCrawl(outputDir, urls, 10000, async result => {
      // Without telling the two apart, the pushState counts as 'delayed' committing and it fails.
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 3, erroredPages: 0 } });
      expect(browserContext.pages()).toHaveLength(1);
    });
  });

  it('audits a page again when the previous page raised its dialog during the navigation to it', async () => {
    const outputDir = await prepareCrawl();
    const urls = ['outgoing', 'delayed', 'second'].map(name => `http://fixture.local/${name}`);
    await browserContext.addCookies([{ name: 'sid', value: 'signed-in', url: 'http://fixture.local/' }]);
    await checkCrawl(outputDir, urls, 10000, async result => {
      // Without the retry, 'delayed' is reported as failed for the previous page's dialog.
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 3, erroredPages: 0 } });
      const files = await readdir(outputDir);
      const report = JSON.parse(await readFile(path.join(outputDir, files[0]), 'utf8'));
      expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
        [urls[0], 'scanned'], [urls[1], 'scanned'], [urls[2], 'scanned'],
      ]);
      // The cookie went while the outgoing page was still the one running.
      expect(report.sessionLosses).toEqual([{ url: urls[0], cookies: ['sid'] }]);
      expect(browserContext.pages()).toHaveLength(1);
    });
  });

  it('keeps the back-navigation replay code when the dialog is closed outside MCP before the response', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/first' });
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/beforeunload' });
    const page = browserContext.pages()[0];
    await page.click('button');
    const dialogOpened = page.waitForEvent('dialog');
    const goBack = Tab.prototype.goBackReturningOnDialog;
    const interception = vi.spyOn(Tab.prototype, 'goBackReturningOnDialog').mockImplementation(async function(this: Tab, options) {
      const states = await goBack.call(this, options);
      expect(states).toHaveLength(1);
      await (await dialogOpened).accept();
      await vi.waitFor(() => expect(this.modalStates()).toEqual([]));
      await vi.waitFor(() => expect(page.url()).toBe('http://fixture.local/first'));
      return states;
    });

    try {
      const result = await backend.callTool('browser_navigate_back', {});
      expect(result.isError).not.toBe(true);
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('await page.goBack();') });
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('"beforeunload" dialog') });
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('http://fixture.local/first') });
    } finally {
      interception.mockRestore();
    }
  });

  it('returns a beforeunload dialog raised by browser_navigate_back and allows handling it', async () => {
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/first' });
    await backend.callTool('browser_navigate', { url: 'http://fixture.local/beforeunload' });
    const page = browserContext.pages()[0];
    // Chromium only raises beforeunload after a user gesture on the page.
    await page.click('button');

    const back = backend.callTool('browser_navigate_back', {});
    let backReturned = false;
    void back.then(() => { backReturned = true; });
    // Well below the 15-second navigation timeout the unfixed tool waits out.
    await vi.waitFor(() => expect(backReturned).toBe(true), { timeout: 5000 });
    const backResult = await back;
    expect(backResult.isError).not.toBe(true);
    expect(backResult.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"beforeunload" dialog') });
    expect(backResult.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('await page.goBack(') });

    const handled = await backend.callTool('browser_handle_dialog', { accept: true });
    expect(handled.isError).not.toBe(true);
    await vi.waitFor(() => expect(page.url()).toBe('http://fixture.local/first'));
  });
  it('replays repeated native file chooser uploads and cancellation from emitted code', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'mcp-upload-replay-'));
    const fixture = path.join(directory, 'fixture.txt');
    const html = `<input aria-label="Trigger" oninput="document.querySelector('input[type=file]').click()"><input type="file" aria-label="Upload">`;
    let replayContext: BrowserContext | undefined;
    try {
      await writeFile(fixture, 'upload fixture');
      await backend.callTool('browser_navigate', { url: 'http://fixture.local/upload' });
      const page = browserContext.pages()[0];
      await page.setContent(html);
      const snippets: string[] = [];
      for (const [index, paths] of [[fixture], [], [fixture]].entries()) {
        const snapshot = await backend.callTool('browser_snapshot', {});
        const text = snapshot.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
        const ref = text.match(/button "Upload"[^\n]*\[ref=([^\]]+)\]/)![1];
        const captureSnapshot = Tab.prototype.captureSnapshot;
        const capture = vi.spyOn(Tab.prototype, 'captureSnapshot').mockImplementation(async function(this: Tab, boxes) {
          return { ...await captureSnapshot.call(this, boxes), modalStates: [] };
        });
        const waitForCompletion = Tab.prototype.waitForCompletion;
        const completion = vi.spyOn(Tab.prototype, 'waitForCompletion').mockImplementation(async function(this: Tab, callback) {
          const chooserOpened = this.page.waitForEvent('filechooser');
          await Promise.all([waitForCompletion.call(this, callback), chooserOpened]);
        });
        let clicked;
        try {
          clicked = index > 0
            ? await backend.callTool('browser_click', { element: 'Upload', ref })
            : await backend.callTool('browser_type', { element: 'Trigger', ref: text.match(/textbox "Trigger"[^\n]*\[ref=([^\]]+)\]/)![1], text: 'open' });
        } finally {
          completion.mockRestore();
          capture.mockRestore();
        }
        expect(clicked.isError).not.toBe(true);
        const pending = await backend.callTool('browser_snapshot', {});
        expect(pending.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('fileChooserPromise') });
        const waited = await backend.callTool('browser_wait_for', { time: 0.001 });
        expect(waited.isError).not.toBe(true);
        const uploaded = await backend.callTool('browser_file_upload', { paths });
        expect(uploaded.isError).not.toBe(true);
        for (const result of [clicked, waited, uploaded]) {
          const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
          snippets.push(text.match(/```js\n([\s\S]*?)```/)![1]);
        }
        snippets.push('await recordSelection();');
        expect(await page.getByLabel('Upload').evaluate((element: HTMLInputElement) => Array.from(element.files ?? [], file => file.name))).toEqual(paths.length ? ['fixture.txt'] : []);
      }
      replayContext = await browser.newContext();
      const replayPage = await replayContext.newPage();
      await replayPage.setContent(html);
      replayPage.setDefaultTimeout(3000);
      const selections: string[][] = [];
      await new Function('page', 'recordSelection', `return (async () => { ${snippets.join('\n')} })();`)(replayPage, async () => {
        selections.push(await replayPage.getByLabel('Upload').evaluate((element: HTMLInputElement) => Array.from(element.files ?? [], file => file.name)));
      });
      expect(selections).toEqual([['fixture.txt'], [], ['fixture.txt']]);
      expect(await replayPage.getByLabel('Upload').evaluate((element: HTMLInputElement) => Array.from(element.files ?? [], file => file.name))).toEqual(['fixture.txt']);
    } finally {
      await replayContext?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
