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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserContext, Route } from 'playwright-core';
import { makeTempDir, textOf, useChromiumBrowser } from '@tests/helpers/fixtures';
import { settlesWithin } from '@tests/helpers/settlesWithin';
import { BrowserServerBackend } from '@/browserServerBackend';
import { resolveConfig } from '@/config';
import { Tab } from '@/browser/tab';

const SCRIPTS: Record<string, string> = {
  'slow-image': '<img src="/hold" alt="Still loading">',
  'late': '<script>addEventListener("load", () => alert("After load"));</script>',
  'outgoing': '<script>fetch("/hold").then(() => { document.cookie = "sid=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT"; alert("From the previous page"); });</script>',
  'outgoing-pushstate': '<script>fetch("/hold").then(() => { history.pushState(null, "", location.pathname + "#moved"); alert("From the previous page"); });</script>',
  'beforeunload': '<script>addEventListener("beforeunload", e => { e.preventDefault(); e.returnValue = ""; });</script>',
  'alert': `<script>window.dialogResult = alert('During load');</script>`,
  'confirm': `<script>window.dialogResult = confirm('During load');</script>`,
  'prompt': `<script>window.dialogResult = prompt('During load');</script>`,
};

describe('navigation interrupted by a load-time dialog', () => {
  const browser = useChromiumBrowser();
  let browserContext: BrowserContext;
  let backend: BrowserServerBackend;
  let config: Awaited<ReturnType<typeof resolveConfig>>;

  beforeEach(async () => {
    config = await resolveConfig({
      browser: { browserName: 'chromium', isolated: true },
      allowedTools: ['browser_mouse_drag_xy'],
      timeouts: { navigationTimeout: 15000, defaultTimeout: 5000, settle: 0 },
    });
    backend = new BrowserServerBackend(config, {
      createContext: async () => {
        browserContext = await browser.get().newContext();
        const heldRequest = Promise.withResolvers<Route>();
        let firstDelayed = true;
        await browserContext.route('http://fixture.local/**', async route => {
          const type = new URL(route.request().url()).pathname.slice(1);
          if (type === 'hold') {
            heldRequest.resolve(route);
            return;
          }
          if (type === 'delayed' && firstDelayed) {
            firstDelayed = false;
            await (await heldRequest.promise).fulfill({ body: '' });
            return;
          }
          return route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html lang="en"><head><title>Load dialog</title></head><body>${SCRIPTS[type] ?? ''}<button>Loaded</button></body></html>`,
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

  async function call(name: string, args: Record<string, unknown> = {}, target = backend) {
    const raw = await target.callTool(name, args);
    return { isError: raw.isError === true, text: textOf(raw) };
  }

  async function callOk(name: string, args: Record<string, unknown> = {}) {
    const result = await call(name, args);
    expect(result.isError, result.text).toBe(false);
    return result;
  }

  async function openForm(html: string, patterns: RegExp[]) {
    await callOk('browser_navigate', { url: 'http://fixture.local/form' });
    const page = browserContext.pages()[0];
    await page.setContent(html);
    const { text } = await callOk('browser_snapshot');
    return { page, refs: patterns.map(pattern => text.match(pattern)![1]) };
  }

  async function readReport(outputDir: string) {
    const files = await readdir(outputDir);
    expect(files).toHaveLength(1);
    return JSON.parse(await readFile(path.join(outputDir, files[0]), 'utf8'));
  }

  async function runCrawl(
    urls: string[],
    options: { concurrency?: number; timeout?: number; beforeAudit?: () => Promise<void> } = {},
    check: (result: Awaited<ReturnType<BrowserServerBackend['callTool']>>, report: any) => Promise<void> | void,
  ) {
    const outputDir = await makeTempDir('mcp-crawl-dialog-');
    config.outputDir = outputDir;
    await callOk('browser_navigate', { url: 'http://fixture.local/after' });
    await options.beforeAudit?.();
    const auditArgs: Record<string, unknown> = {
      startUrl: urls[0], strategy: 'provided', urls, maxPages: urls.length, waitAfterNavigationMs: 0,
    };
    if (options.concurrency !== undefined)
      auditArgs.concurrency = options.concurrency;
    const audit = backend.callTool('audit_site', auditArgs);
    try {
      const result = await settlesWithin(options.timeout ?? 10000, audit);
      await check(result, await readReport(outputDir));
    } finally {
      await browserContext.close();
      await audit;
    }
  }

  it('returns a snapshot at DOMContentLoaded while an image is still pending', async () => {
    const result = await callOk('browser_navigate', { url: 'http://fixture.local/slow-image', waitUntil: 'domcontentloaded' });
    expect(result.text).toContain('button "Loaded"');
    expect(await browserContext.pages()[0].evaluate(() => document.readyState)).toBe('interactive');
  });

  it.each([
    { type: 'confirm', accept: false, promptText: undefined, value: false },
    { type: 'prompt', accept: true, promptText: 'Provided', value: 'Provided' },
  ])('returns the $type before timeout and allows handling it', async ({ type, accept, promptText, value }) => {
    const nav = await settlesWithin(5000, call('browser_navigate', { url: `http://fixture.local/${type}` }));
    expect(nav.isError).toBe(false);
    expect(nav.text).toContain(`"${type}" dialog with message "During load"`);
    expect(nav.text).not.toContain('await page.goto(');

    const blocked = await call('browser_navigate', { url: 'http://fixture.local/after' });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain('browser_handle_dialog');
    expect(browserContext.pages()[0].url()).toBe(`http://fixture.local/${type}`);

    const handled = await callOk('browser_handle_dialog', { accept, promptText });
    expect(handled.text).toContain('button "Loaded"');
    expect(await browserContext.pages()[0].evaluate('window.dialogResult')).toBe(value);

    const next = await callOk('browser_navigate', { url: 'http://fixture.local/after' });
    expect(next.text).toContain('button "Loaded"');
    expect(next.text).toContain('await page.goto(');
  });

  it.each([
    { type: 'textbox', html: '<input aria-label="First" oninput="alert(\'Form prompt\')">', value: 'filled' },
    { type: 'combobox', html: '<select aria-label="First" onchange="alert(\'Form prompt\')"><option>Old</option><option>New</option></select>', value: 'New' },
  ])('stops a form at a native dialog from $type without filling later fields', async ({ type, html, value }) => {
    const { page, refs: [firstRef, laterRef] } = await openForm(`${html}<input aria-label="Later">`, [
      new RegExp(`${type} "First" \\[ref=([^\\]]+)\\]`),
      /textbox "Later" \[ref=([^\]]+)\]/,
    ]);
    const result = await callOk('browser_fill_form', { fields: [
      { name: 'First', type, ref: firstRef, value },
      { name: 'Later', type: 'textbox', ref: laterRef, value: 'must wait' },
    ] });
    expect(result.text).toContain('browser_handle_dialog');
    expect(result.text).toContain('1 remaining field');
    await callOk('browser_handle_dialog', { accept: true });
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('');
    await page.getByLabel('Later').fill('ready');
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('ready');
  });

  it('does not ask to retry fields when the last field opens the dialog', async () => {
    const { page, refs: [ref] } = await openForm(`<input aria-label="Only" oninput="alert('Form prompt')">`, [/textbox "Only" \[ref=([^\]]+)\]/]);
    const result = await callOk('browser_fill_form', { fields: [{ name: 'Only', type: 'textbox', ref, value: 'filled' }] });
    expect(result.text).toContain('"alert" dialog with message "Form prompt"');
    expect(result.text).not.toContain('remaining field');
    await callOk('browser_handle_dialog', { accept: true });
    await expect(page.getByLabel('Only').inputValue()).resolves.toBe('filled');
  });

  it.each([
    {
      name: 'with submit without submitting after answer',
      html: `<form onsubmit="event.preventDefault(); window.submitted = true"><input aria-label="Query" oninput="prompt('New value')" onkeydown="window.keys = (window.keys ?? '') + event.key"></form>`,
      params: { text: 'Interrupted', submit: true },
      dialog: '"prompt" dialog with message "New value"',
    },
    {
      name: 'without submit',
      html: `<input aria-label="Query" oninput="alert('Typed')">`,
      params: { text: 'value' },
      dialog: '"alert" dialog with message "Typed"',
    },
  ])('reports a dialog opened by browser_type $name', async ({ html, params, dialog }) => {
    const { page, refs: [ref] } = await openForm(html, [/textbox "Query" \[ref=([^\]]+)\]/]);
    const result = await callOk('browser_type', { element: 'Query', ref, ...params });
    expect(result.text).toContain(dialog);
    if (params.submit) {
      expect(result.text).not.toContain(`.press('Enter')`);
      await callOk('browser_handle_dialog', { accept: true });
      await expect(page.getByLabel('Query').inputValue()).resolves.toBe('Interrupted');
      expect(await page.evaluate('window.keys')).toBeUndefined();
      expect(await page.evaluate('window.submitted')).toBeUndefined();
    }
  });

  it('returns a dialog opened by browser_drag with the replay code', async () => {
    const { refs: [startRef, endRef] } = await openForm(
        `<div role="button" aria-label="Source" style="width: 100px; height: 100px" onmousedown="alert('Dragging')">Source</div>
         <div role="button" aria-label="Target" style="width: 100px; height: 100px">Target</div>`,
        [/button "Source" \[ref=([^\]]+)\]/, /button "Target" \[ref=([^\]]+)\]/],
    );
    const result = await settlesWithin(5000, call('browser_drag', { startElement: 'Source', startRef, endElement: 'Target', endRef }));
    expect(result.isError).toBe(false);
    expect(result.text).toContain(`await page.getByRole('button', { name: 'Source' }).dragTo(page.getByRole('button', { name: 'Target' }));`);
    expect(result.text).toContain('"alert" dialog with message "Dragging"');
    await callOk('browser_handle_dialog', { accept: true });
  });

  it.each([
    { name: 'completes without a dialog', dialogOn: undefined, events: ['mousemove 50,50 0', 'mousedown 50,50 1', 'mousemove 300,300 1', 'mouseup 300,300 0'] },
    { name: 'reports every step after a dialog on the drag move', dialogOn: 'mousemove-pressed', events: ['mousemove 50,50 0', 'mousedown 50,50 1', 'mousemove 300,300 1', 'mouseup 300,300 0'] },
    { name: 'releases the button in place after a dialog on press', dialogOn: 'mousedown', events: ['mousemove 50,50 0', 'mousedown 50,50 1', 'mouseup 50,50 0'] },
    { name: 'does not press after a dialog on the first move', dialogOn: 'mousemove', events: ['mousemove 50,50 0'] },
  ])('browser_mouse_drag_xy $name', async ({ dialogOn, events }) => {
    const { page } = await openForm('<button>Canvas</button>', []);
    await page.evaluate(dialogType => {
      const recorded: string[] = [];
      for (const type of ['mousemove', 'mousedown', 'mouseup'] as const) {
        document.addEventListener(type, event => {
          recorded.push(`${type} ${event.clientX},${event.clientY} ${event.buttons}`);
          if (dialogType === (type === 'mousemove' && event.buttons ? 'mousemove-pressed' : type))
            alert('Dragging');
        });
      }
      Object.assign(window, { recorded });
    }, dialogOn);
    const result = await callOk('browser_mouse_drag_xy', { element: 'Canvas', startX: 50, startY: 50, endX: 300, endY: 300 });
    expect(result.text.includes('"alert" dialog with message "Dragging"')).toBe(dialogOn !== undefined);
    if (dialogOn)
      await callOk('browser_handle_dialog', { accept: true });
    await vi.waitFor(async () => expect(await page.evaluate('window.recorded.length')).toBeGreaterThanOrEqual(events.length));
    await callOk('browser_snapshot');
    expect(await page.evaluate('window.recorded')).toEqual(events);
    const reachedEnd = events.some(event => event.startsWith('mousemove 300,300'));
    expect(result.text.includes('await page.mouse.move(300, 300);')).toBe(reachedEnd);
    expect(result.text.includes('Drag stopped because a modal opened')).toBe(!reachedEnd);
    expect(result.text.includes('await page.mouse.up();')).toBe(events.some(event => event.startsWith('mouseup')));
  });

  it('stops a form at a file chooser without filling later fields after cancellation', async () => {
    const { page, refs: [firstRef, laterRef, lastRef] } = await openForm(
        `<input type="checkbox" aria-label="First" onchange="document.querySelector('input[type=file]').click()">
         <input type="file" hidden><input aria-label="Later"><input aria-label="Last">`,
        [/checkbox "First" \[ref=([^\]]+)\]/, /textbox "Later" \[ref=([^\]]+)\]/, /textbox "Last" \[ref=([^\]]+)\]/],
    );
    const chooserOpened = page.waitForEvent('filechooser');
    const result = await callOk('browser_fill_form', { fields: [
      { name: 'First', type: 'checkbox', ref: firstRef, value: 'true' },
      { name: 'Later', type: 'textbox', ref: laterRef, value: 'must wait' },
      { name: 'Last', type: 'textbox', ref: lastRef, value: 'must also wait' },
    ] });
    await chooserOpened;
    expect(result.text).toContain('browser_file_upload');
    expect(result.text).toContain('2 remaining field(s) were not filled');
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('');
    await expect(page.getByLabel('Last').inputValue()).resolves.toBe('');

    await callOk('browser_file_upload', { paths: [] });
    expect((await callOk('browser_snapshot')).text).not.toContain('browser_file_upload');
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('');
    await expect(page.getByLabel('Last').inputValue()).resolves.toBe('');
    await page.getByLabel('Later').fill('ready');
    await expect(page.getByLabel('Later').inputValue()).resolves.toBe('ready');
  });

  it('handles a dialog that opens while a file chooser is already open', async () => {
    const { page, refs: [ref] } = await openForm(
        `<input type="file" aria-label="Upload" onclick="setTimeout(() => alert('Alert'), 100)">`,
        [/button "Upload"[^\n]*\[ref=([^\]]+)\]/],
    );
    await page.evaluate(() => { document.title = 'Title'; });
    expect((await callOk('browser_click', { element: 'Upload', ref })).text).toContain('browser_file_upload');
    await vi.waitFor(async () => {
      expect((await call('browser_wait_for', { time: 0.001 })).text).toContain('"alert" dialog with message "Alert"');
    });

    const uploadFirst = await call('browser_file_upload', { paths: [] });
    expect(uploadFirst.isError).toBe(true);
    expect(uploadFirst.text).toContain('browser_handle_dialog');

    const handled = await callOk('browser_handle_dialog', { accept: true });
    expect(handled.text).toContain('browser_file_upload');
    expect(handled.text).not.toContain('"alert" dialog');

    await callOk('browser_file_upload', { paths: [] });
    expect((await callOk('browser_evaluate', { function: '() => document.title' })).text).toContain('"Title"');
  });

  it('navigates with browser_navigate or drops a file chooser when the page navigates away', async () => {
    const direct = await openForm(`<input type="file" aria-label="Upload">`, [/button "Upload"[^\n]*\[ref=([^\]]+)\]/]);
    expect((await callOk('browser_click', { element: 'Upload', ref: direct.refs[0] })).text).toContain('browser_file_upload');
    const navigated = await callOk('browser_navigate', { url: 'http://fixture.local/after' });
    expect(navigated.text).toContain('await page.goto(');
    expect(navigated.text).toContain('- Page URL: http://fixture.local/after');
    expect(navigated.text).not.toContain('File chooser');

    const selfNav = await openForm(
        `<input type="file" aria-label="Upload" onclick="setTimeout(() => location.href = 'http://fixture.local/after', 300)">`,
        [/button "Upload"[^\n]*\[ref=([^\]]+)\]/],
    );
    expect((await callOk('browser_click', { element: 'Upload', ref: selfNav.refs[0] })).text).toContain('browser_file_upload');
    await vi.waitFor(async () => {
      const current = await callOk('browser_snapshot');
      expect(current.text).toContain('- Page URL: http://fixture.local/after');
      expect(current.text).not.toContain('File chooser');
    });
    await callOk('browser_navigate', { url: 'http://fixture.local/form' });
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
        blockedContext = await browser.get().newContext();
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
      const nav = await call('browser_navigate', { url: 'http://fixture.local/alert' }, blockedBackend);
      expect(nav.text).toContain(guidance);
      expect(nav.text).not.toContain('undefined');
      const refused = await call('browser_navigate', { url: 'http://fixture.local/after' }, blockedBackend);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(guidance);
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
      expect((await call('browser_navigate', { url: 'http://fixture.local/alert' })).text).toContain('"alert" dialog with message "During load"');
    } finally {
      interception.mockRestore();
    }
    await vi.waitFor(() => expect(tab!.consoleMessages().map(m => m.text)).toContainEqual(expect.stringContaining('Navigation failed after dialog interruption')), { timeout: 5000 });
    // Playwright names the call from the stack trace; Bun's frames omit the class, so it reads "goto" there.
    expect((await callOk('browser_handle_dialog', { accept: true })).text).toMatch(/Navigation failed after dialog interruption: (page\.)?goto: Timeout 500ms exceeded/);
    const consoleText = (await callOk('browser_console_messages')).text;
    expect(consoleText).toMatch(/Error: Navigation failed after dialog interruption: (page\.)?goto: Timeout 500ms exceeded/);
    expect(consoleText).not.toMatch(/\n\s+at /);
  });

  it('reports a dialog-blocked crawl page as soon as its dialog opens, without evaluating the document', async () => {
    await runCrawl(['http://fixture.local/alert'], { timeout: 5000 }, (result, report) => {
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 0, erroredPages: 1 } });
      expect(report.pages[0]).toMatchObject({
        status: 'error',
        error: expect.stringContaining('The page opened a dialog that the crawl does not answer, so it was not audited: "alert" dialog with message "During load"'),
      });
    });
  });

  it.each([1, 3])('reports a one-shot load dialog on a terminal HTTP 300 page without retrying it (concurrency %i)', async concurrency => {
    let requests = 0;
    const urls = ['first', 'terminal', 'second'].map(name => `http://fixture.local/${name}`);
    await runCrawl(urls, {
      concurrency,
      beforeAudit: async () => {
        await browserContext.route('http://fixture.local/terminal', route => route.fulfill({
          status: 300,
          contentType: 'text/html',
          body: `<!doctype html><html lang="en"><head><title>Terminal response</title></head><body>${++requests === 1 ? '<script>alert("Terminal response");</script>' : ''}<button>Loaded</button></body></html>`,
        }));
      },
    }, (result, report) => {
      expect(requests).toBe(1);
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 2, erroredPages: 1 } });
      expect(report.pages.map((p: { url: string; status: string }) => [p.url, p.status])).toEqual([
        [urls[0], 'scanned'], [urls[1], 'error'], [urls[2], 'scanned'],
      ]);
      expect(report.pages[1].error).toContain('"alert" dialog with message "Terminal response"');
      if (concurrency === 1)
        expect(report.crawlTabRestarts).toEqual([{ url: urls[2] }]);
      expect(browserContext.pages()).toHaveLength(1);
      expect(browserContext.pages()[0].url()).toBe('http://fixture.local/after');
    });
  });

  it('does not let a dialog a crawled page opens fail the pages after it', async () => {
    config.timeouts.navigationTimeout = 1000;
    const urls = ['alert', 'first', 'confirm', 'prompt', 'second'].map(name => `http://fixture.local/${name}`);
    await runCrawl(urls, { concurrency: 1, timeout: 15000 }, async (result, report) => {
      expect(result.structuredContent).toMatchObject({ totals: { scannedPages: 2, erroredPages: 3 } });
      expect(report.pages.map((p: { url: string; status: string }) => [p.url, p.status])).toEqual([
        [urls[0], 'error'], [urls[1], 'scanned'], [urls[2], 'error'], [urls[3], 'error'], [urls[4], 'scanned'],
      ]);
      expect(report.crawlTabRestarts).toEqual([{ url: urls[1] }, { url: urls[3] }, { url: urls[4] }]);
      expect(result.structuredContent).toMatchObject({ crawlTabRestarts: report.crawlTabRestarts });
      expect(textOf(result)).toContain(`the crawl continued in a fresh tab from ${urls[1]}`);
      expect(report.pages[0].error).toContain('"alert" dialog with message "During load"');
      expect(report.pages[2].error).toContain('"confirm" dialog with message "During load"');
      expect(report.pages[3].error).toContain('"prompt" dialog with message "During load"');
      expect(report.pages[1].error).toBeNull();
      expect(report.pages[4].error).toBeNull();
      expect(browserContext.pages()).toHaveLength(1);
      expect((await callOk('browser_snapshot')).text).toContain('http://fixture.local/after');
    });
  });

  it.each([
    {
      name: 'a dialog that opens after navigation succeeded',
      pages: ['first', 'late', 'second'],
      totals: { scannedPages: 2, erroredPages: 1 },
      check: (report: any, urls: string[]) => {
        expect(report.pages.map((p: { url: string; status: string }) => [p.url, p.status])).toEqual([
          [urls[0], 'scanned'], [urls[1], 'error'], [urls[2], 'scanned'],
        ]);
        expect(report.pages[1].error).toContain('"alert" dialog with message "After load"');
      },
    },
    {
      name: 'a same-document pushState navigation by the previous page',
      pages: ['outgoing-pushstate', 'delayed', 'second'],
      totals: { scannedPages: 3, erroredPages: 0 },
    },
    {
      name: 'a previous-page dialog during navigation, retrying and attributing session loss',
      pages: ['outgoing', 'delayed', 'second'],
      totals: { scannedPages: 3, erroredPages: 0 },
      addCookie: true,
      check: (report: any, urls: string[]) => {
        expect(report.pages.map((p: { url: string; status: string }) => [p.url, p.status])).toEqual(urls.map(url => [url, 'scanned']));
        expect(report.sessionLosses).toEqual([{ url: urls[0], cookies: ['sid'] }]);
      },
    },
  ])('handles crawl edge case: $name', async ({ pages, totals, addCookie, check }) => {
    const urls = pages.map(name => `http://fixture.local/${name}`);
    await runCrawl(urls, {
      concurrency: 1,
      beforeAudit: addCookie ? () => browserContext.addCookies([{ name: 'sid', value: 'signed-in', url: 'http://fixture.local/' }]) : undefined,
    }, (result, report) => {
      expect(result.structuredContent).toMatchObject({ totals });
      check?.(report, urls);
      expect(browserContext.pages()).toHaveLength(1);
    });
  });

  it('handles beforeunload dialogs on browser_navigate_back both via MCP and out-of-band acceptance', async () => {
    await callOk('browser_navigate', { url: 'http://fixture.local/first' });
    await callOk('browser_navigate', { url: 'http://fixture.local/beforeunload' });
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
      const outOfBand = await callOk('browser_navigate_back');
      expect(outOfBand.text).toContain('await page.goBack();');
      expect(outOfBand.text).not.toContain('"beforeunload" dialog');
      expect(outOfBand.text).toContain('http://fixture.local/first');
    } finally {
      interception.mockRestore();
    }

    await callOk('browser_navigate', { url: 'http://fixture.local/beforeunload' });
    await page.click('button');
    const back = await settlesWithin(5000, call('browser_navigate_back'));
    expect(back.isError).toBe(false);
    expect(back.text).toContain('"beforeunload" dialog');
    expect(back.text).not.toContain('await page.goBack(');
    await callOk('browser_handle_dialog', { accept: true });
    await vi.waitFor(() => expect(page.url()).toBe('http://fixture.local/first'));
  });

  it('replays repeated native file chooser uploads and cancellation from emitted code', async () => {
    const directory = await makeTempDir('mcp-upload-replay-');
    const fixture = path.join(directory, 'fixture.txt');
    const html = `<input aria-label="Trigger" oninput="document.querySelector('input[type=file]').click()"><input type="file" aria-label="Upload">`;
    await writeFile(fixture, 'upload fixture');
    const { page } = await openForm(html, []);
    const snippets: string[] = [];
    for (const [index, paths] of [[fixture], [], [fixture]].entries()) {
      const text = (await callOk('browser_snapshot')).text;
      const ref = text.match(/button "Upload"[^\n]*\[ref=([^\]]+)\]/)![1];
      const captureSnapshot = Tab.prototype.captureSnapshot;
      const capture = vi.spyOn(Tab.prototype, 'captureSnapshot').mockImplementation(async function(this: Tab, boxes) {
        return { ...await captureSnapshot.call(this, boxes), modalStates: [] };
      });
      const waitForCompletion = Tab.prototype.waitForCompletion;
      const completion = vi.spyOn(Tab.prototype, 'waitForCompletion').mockImplementation(async function(this: Tab, callback) {
        await Promise.all([waitForCompletion.call(this, callback), this.page.waitForEvent('filechooser')]);
      });
      let clicked;
      try {
        clicked = index > 0
          ? await callOk('browser_click', { element: 'Upload', ref })
          : await callOk('browser_type', { element: 'Trigger', ref: text.match(/textbox "Trigger"[^\n]*\[ref=([^\]]+)\]/)![1], text: 'open' });
      } finally {
        completion.mockRestore();
        capture.mockRestore();
      }
      expect((await callOk('browser_snapshot')).text).not.toContain('fileChooserPromise');
      const waited = await callOk('browser_wait_for', { time: 0.001 });
      const uploaded = await callOk('browser_file_upload', { paths });
      for (const result of [clicked, waited, uploaded])
        snippets.push(result.text.match(/```js\n([\s\S]*?)```/)![1]);
      snippets.push('await recordSelection();');
      expect(await page.getByLabel('Upload').evaluate((el: HTMLInputElement) => Array.from(el.files ?? [], f => f.name))).toEqual(paths.length ? ['fixture.txt'] : []);
    }
    const replayPage = await browser.newPage();
    await replayPage.setContent(html);
    replayPage.setDefaultTimeout(3000);
    const selections: string[][] = [];
    await new Function('page', 'recordSelection', `return (async () => { ${snippets.join('\n')} })();`)(replayPage, async () => {
      selections.push(await replayPage.getByLabel('Upload').evaluate((el: HTMLInputElement) => Array.from(el.files ?? [], f => f.name)));
    });
    expect(selections).toEqual([['fixture.txt'], [], ['fixture.txt']]);
  });
});
