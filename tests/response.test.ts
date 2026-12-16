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
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Response } from '../src/response.js';
import { Context } from '../src/browser/context.js';
import type { Tab, TabSnapshot } from '../src/browser/tab.js';
import type { Download } from 'playwright-core';
import { textOf } from './helpers/fixtures.js';

const repeatedListSnapshot = (count: number) =>
  Array.from({ length: count }, (_, index) => `- listitem: Item ${index + 1}`).join('\n');

describe('Response', () => {
  let mockContext: Context;
  let mockTab: Tab;

  const baseSnapshot = (overrides: Partial<TabSnapshot> = {}): TabSnapshot => ({
    url: 'https://example.com',
    title: 'Example Page',
    ariaSnapshot: 'button "Submit"',
    modalStates: [],
    consoleMessages: [],
    downloads: [],
    ...overrides,
  });

  async function renderSnapshot(overrides: Partial<TabSnapshot> = {}, options?: { compress?: boolean; boxes?: boolean; result?: string }) {
    vi.mocked(mockTab.captureSnapshot).mockResolvedValue(baseSnapshot(overrides));
    const response = new Response(mockContext, 'test_tool', {});
    if (options?.result)
      response.addResult(options.result);
    response.setIncludeSnapshot(options?.compress, options?.boxes);
    await response.finish();
    return { response, text: textOf(response.serialize()) };
  }

  beforeEach(() => {
    mockTab = {
      page: { url: () => 'https://example.com' },
      lastTitle: () => 'Example Page',
      isCurrentTab: () => true,
      modalStates: () => [],
      captureSnapshot: vi.fn().mockResolvedValue(baseSnapshot()),
      updateTitle: vi.fn().mockResolvedValue(undefined),
    } as any;

    mockContext = {
      currentTab: () => mockTab,
      currentTabOrDie: () => mockTab,
      _tabs: [mockTab],
      modalStateTools: [],
      tabListing: Context.prototype.tabListing,
      updateTabTitles: Context.prototype.updateTabTitles,
      takeDownloadErrors: vi.fn().mockReturnValue([]),
      config: { imageResponses: 'allow' },
    } as any;
  });

  it('keeps lifecycle notices, late download errors, links and evidence under each image response policy', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('only', 'allow', 'auto', 'omit', undefined), fc.array(fc.uint8Array({ minLength: 1 }), { maxLength: 5 }),
        fc.boolean(), fc.boolean(), fc.boolean(), async (mode, captures, notice, lateFailure, withResult) => {
          const response = new Response(mockContext, 'browser_take_screenshot', {});
          mockContext.config.imageResponses = mode;
          if (withResult) {
            response.addResult('capture result', { count: captures.length });
            response.addCode('await page.screenshot()');
          }
          response.addFileResourceLink('/tmp/report.json');
          if (notice)
            response.addNotice('browser reopened');
          const contentTypes = captures.map((_, index) => index % 2 === 0 ? 'image/png' : 'image/webp');
          for (const [index, capture] of captures.entries())
            response.addImage({ contentType: contentTypes[index], data: Buffer.from(capture) });
          vi.mocked(mockContext.takeDownloadErrors).mockReturnValueOnce([]);
          await response.finish();
          vi.mocked(mockContext.takeDownloadErrors).mockReturnValueOnce(lateFailure ? ['failed to download'] : []);
          const serialized = response.serialize();
          const text = textOf(serialized);
          const expectText = mode !== 'only' || !captures.length || notice || lateFailure;
          expect(text.includes('capture result')).toBe(withResult && (mode !== 'only' || !captures.length || lateFailure));
          expect(text.includes('browser reopened')).toBe(notice);
          expect(response.result().includes('browser reopened')).toBe(notice);
          if (mode === 'only' && captures.length && notice && !lateFailure)
            expect(serialized.content[0]).toEqual({ type: 'text', text: 'browser reopened' });
          expect(text.includes('failed to download')).toBe(lateFailure);
          expect(Boolean(serialized.isError)).toBe(lateFailure);
          expect(serialized.structuredContent).toEqual(withResult ? { count: captures.length } : undefined);
          expect(serialized.content.map(item => item.type)).toEqual([
            ...(expectText ? ['text'] : []),
            'resource_link',
            ...(mode === 'omit' ? [] : captures.map(() => 'image')),
          ]);
          expect(serialized.content.filter(item => item.type === 'image').map(item => ({ mimeType: item.mimeType, data: item.data })))
              .toEqual(mode === 'omit' ? [] : captures.map((capture, index) => ({
                mimeType: contentTypes[index],
                data: Buffer.from(capture).toString('base64'),
              })));
        }), {
      examples: [
        ['only', [new Uint8Array([1]), new Uint8Array([2])], false, false, true],
        ['only', [], false, false, true],
        ['only', [new Uint8Array([1])], true, false, true],
        ['only', [new Uint8Array([1])], false, true, true],
        ['allow', [new Uint8Array([1])], true, false, true],
        ['auto', [new Uint8Array([1])], false, false, true],
        [undefined, [new Uint8Array([1])], false, false, true],
        ['omit', [new Uint8Array([1])], true, false, true],
        ['omit', [new Uint8Array([1])], false, false, false],
      ],
    });
  });

  it('adds filechooser setup only to the action that opened it, not intervening waits or uploads', async () => {
    const opened = { type: 'fileChooser', description: 'upload', fileChooser: {} } as TabSnapshot['modalStates'][number];
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('wait', 'open', 'upload'), { minLength: 1 }), async actions => {
      let current: TabSnapshot['modalStates'] = [];
      mockTab.modalStates = () => current;
      for (const action of actions) {
        const response = new Response(mockContext, action, {}, undefined, current);
        const wasOpen = current.length > 0;
        if (action === 'open' && !wasOpen)
          current = [opened];
        if (action === 'upload')
          current = [];
        response.addCode(action === 'open' ? 'await page.click();' : action === 'wait' ? 'await page.wait();' : 'await fileChooser.setFiles([]);');
        await response.finish();
        expect(response.code().includes("page.waitForEvent('filechooser')")).toBe(action === 'open' && !wasOpen);
      }
    }), { examples: [[['open', 'wait', 'upload', 'open', 'upload']]] });
  });

  it('refreshes only titles not already captured and preserves the raw snapshot used by the session log', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.nat(7), fc.boolean(), fc.uint8Array({ minLength: 3 }), async (size, slot, tabsRequested, bytes) => {
      const uri = 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
      const tabs = Array.from({ length: size }, (_, i) => ({
        ...mockTab, lastTitle: () => uri, updateTitle: vi.fn(i % 2 ? async () => {} : async () => { throw new Error('busy'); }),
        captureSnapshot: vi.fn(async () => baseSnapshot({ title: uri, url: 'https://example.com/', ariaSnapshot: `- img "${uri}" [ref=e1]` })),
      }));
      const current = slot % size;
      const context = { ...mockContext, _tabs: tabs, currentTab: () => tabs[current] } as unknown as Context;
      const response = new Response(context, 'browser_snapshot', {});
      response.setIncludeSnapshot();
      if (tabsRequested)
        response.setIncludeTabs();
      await response.finish();
      for (const [i, tab] of tabs.entries())
        expect(tab.updateTitle).toHaveBeenCalledTimes(tabsRequested && i !== current ? 1 : 0);
      expect(response.serialize().content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('- img "data:image/png;base64,..." [ref=e1]') });
      expect(response.tabSnapshot()?.ariaSnapshot).toBe(`- img "${uri}" [ref=e1]`);
    }), {
      numRuns: 32,
      examples: [
        [2, 1, true, new Uint8Array([1, 2, 3])],
        [2, 0, false, new Uint8Array([1, 2, 3])],
      ],
    });
  });

  it('retrying artifact cleanup removes only failed paths and never drops unrelated resource links', async () => {
    const disposition = fc.constantFrom('delete', 'fail once', 'retain');
    await fc.assert(fc.asyncProperty(fc.array(disposition, { minLength: 1, maxLength: 16 }), async dispositions => {
      const result = new Response(mockContext, 'test', {});
      const files = dispositions.map((_, i) => `file #${i}.txt`);
      for (const [i, file] of files.entries()) {
        result.addFileResourceLink(file);
        if (dispositions[i] !== 'retain')
          result.deleteFileOnError(file);
      }
      const failed = new Set(files.filter((_, i) => dispositions[i] === 'fail once'));
      const remove = vi.spyOn(fs.promises, 'rm').mockImplementation(async file => {
        if (failed.delete(String(file)))
          throw new Error('busy');
      });
      try {
        const cleanup = result.cleanupFilesOnError();
        if (dispositions.includes('fail once'))
          await expect(cleanup).rejects.toThrow('busy');
        else
          await cleanup;
        expect(remove.mock.calls.map(([file]) => file)).toEqual(files.filter((_, i) => dispositions[i] !== 'retain'));
        expect(result.resourceLinks().map(link => link.name)).toEqual(files.filter((_, i) => dispositions[i] !== 'delete'));
        remove.mockClear();
        await result.cleanupFilesOnError();
        expect(remove.mock.calls.map(([file]) => file)).toEqual(files.filter((_, i) => dispositions[i] === 'fail once'));
        expect(result.resourceLinks().map(link => link.name)).toEqual(files.filter((_, i) => dispositions[i] === 'retain'));
      } finally {
        remove.mockRestore();
      }
    }), { examples: [[['delete', 'fail once', 'retain']]] });
  });

  it('preserves falsy progress tokens, skips absent tokens and tolerates transport failures', async () => {
    await fc.assert(fc.asyncProperty(fc.oneof(fc.string(), fc.integer(), fc.constant(undefined)), fc.nat(80), fc.boolean(), async (progressToken, progress, fails) => {
      const sendNotification = vi.fn(async () => {
        if (fails)
          throw new Error('disconnected');
      });
      const update = { progress, total: progress + 1, message: 'work' };
      const result = new Response(mockContext, 'test', {}, {
        _meta: { progressToken }, sendNotification, requestId: 1, signal: new AbortController().signal,
      });
      await result.reportProgress(update);
      expect(sendNotification.mock.calls).toEqual(progressToken === undefined ? [] : [[{ method: 'notifications/progress', params: { progressToken, ...update } }]]);
    }), { examples: [[0, 1, false], ['', 0, true], [undefined, 1, false], ['progress-1', 2, false]] });
  });

  it.each([undefined, 'relative', 'absolute'] as const)('renders completed downloads with policy %s without changing stored paths', async filePaths => {
    mockContext.config.filePaths = filePaths;
    const storedPaths = ['downloads/file #1.txt', path.resolve('downloads/file #2.txt')];
    const downloads = storedPaths.map(outputFile => ({
      outputFile, finished: true,
      // SAFETY: rendering only reads suggestedFilename from the download objects.
      download: { suggestedFilename: () => 'file.txt' } as Download,
    }));
    const { text } = await renderSnapshot({ title: 'Example', ariaSnapshot: '', downloads });
    for (const stored of storedPaths) {
      const rendered = filePaths === 'absolute' ? path.resolve(stored)
        : filePaths === 'relative' ? path.relative(process.cwd(), stored) : stored;
      expect(text.split('\n')).toContain(`- Downloaded file file.txt to ${rendered}`);
    }
    expect(downloads.map(entry => entry.outputFile)).toEqual(storedPaths);
  });

  it('renders failed download history without claiming a saved artifact or ongoing download', async () => {
    const { text } = await renderSnapshot({
      url: 'https://fixture.local/', title: '', ariaSnapshot: '',
      downloads: [{ download: { suggestedFilename: () => 'report.txt' } as Download, finished: false, outputFile: '/tmp/absent.txt', error: 'disk full' }],
    });
    expect(text).toContain('Failed to download report.txt: disk full');
    expect(text).not.toContain('Downloading file');
    expect(text).not.toContain('Downloaded file');
    expect(text).not.toContain('/tmp/absent.txt');
  });

  it('accumulates results, errors, code, resource links and images in expected order', () => {
    const response = new Response(mockContext, 'test_tool', {});
    expect(response.isError()).toBeUndefined();
    expect(response.tabSnapshot()).toBeUndefined();
    response.addResult('Result 1');
    response.addResult('Result 2');
    expect(response.result()).toBe('Result 1\nResult 2');

    response.addCode('await page.click("button")');
    response.addCode('await page.type("input", "text")');
    expect(response.code()).toBe('await page.click("button")\nawait page.type("input", "text")');

    response.addFileResourceLink('/tmp/report.json', {
      name: 'audit-site-report',
      title: 'Audit site JSON report',
      mimeType: 'application/json',
    });
    response.addImage({ contentType: 'image/png', data: Buffer.from('test') });
    const serialized = response.serialize();
    expect(serialized.content).toHaveLength(3);
    expect(textOf(serialized)).toContain('Ran Playwright code');
    expect(textOf(serialized)).toContain('await page.click("button")');
    expect(serialized.content[1]).toMatchObject({ type: 'resource_link', uri: 'file:///tmp/report.json', name: 'audit-site-report', mimeType: 'application/json' });
    expect(serialized.content[2]).toMatchObject({ type: 'image', mimeType: 'image/png' });

    const errorResponse = new Response(mockContext, 'test_tool', {});
    errorResponse.addError('Error occurred');
    expect(errorResponse.result()).toBe('Error occurred');
    expect(errorResponse.isError()).toBe(true);
  });

  it('updates current tab title or all tab titles on finish without a snapshot', async () => {
    const otherTab = {
      page: { url: () => 'https://other.example.com' },
      lastTitle: () => 'Other Page',
      isCurrentTab: () => false,
      updateTitle: vi.fn().mockResolvedValue(undefined),
    } as any;
    Object.assign(mockContext, { _tabs: [mockTab, otherTab] });

    await new Response(mockContext, 'test_tool', {}).finish();
    expect(mockTab.updateTitle).toHaveBeenCalledTimes(1);
    expect(otherTab.updateTitle).not.toHaveBeenCalled();

    const withTabs = new Response(mockContext, 'test_tool', {});
    withTabs.setIncludeTabs();
    await withTabs.finish();
    expect(mockTab.updateTitle).toHaveBeenCalledTimes(2);
    expect(otherTab.updateTitle).toHaveBeenCalledTimes(1);
  });

  it('renders snapshots with exact formatting, box config, HTTP status, compression and console messages', async () => {
    mockContext.config.snapshot = { boxes: true };
    const { text: formatted } = await renderSnapshot({}, { result: 'Ready' });
    expect(mockTab.captureSnapshot).toHaveBeenLastCalledWith(true);
    expect(formatted).toBe([
      '### Result', 'Ready', '',
      '### Page state', '- Page URL: https://example.com', '- Page Title: Example Page',
      '- Page Snapshot:', '```yaml', 'button "Submit"', '```', '',
    ].join('\n'));

    await renderSnapshot({}, { boxes: false });
    expect(mockTab.captureSnapshot).toHaveBeenLastCalledWith(false);

    // Non-2xx HTTP status appears in page state; 200 does not.
    const { text: non2xx } = await renderSnapshot({ url: 'https://example.com/locked', title: 'Payment Required', mainDocumentStatus: { status: 402, statusText: 'Payment Required' } });
    expect(non2xx).toContain('- HTTP status: 402 Payment Required');
    const { text: ok } = await renderSnapshot({ mainDocumentStatus: { status: 200, statusText: 'OK' } });
    expect(ok).not.toContain('HTTP status');

    // Snapshot compression on vs off preserves raw tabSnapshot().
    const large = repeatedListSnapshot(150);
    const { response: compressedResp, text: compressed } = await renderSnapshot({ ariaSnapshot: large }, { compress: true });
    expect(compressedResp.tabSnapshot()?.ariaSnapshot).toContain('Item 150');
    expect(compressed).toContain('Item 10');
    expect(compressed).not.toContain('Item 11');
    expect(compressed).not.toContain('Item 150');
    expect(compressed).toContain('playwright-compress:');
    expect(compressed).toContain('browser_evaluate()');

    const { text: uncompressed } = await renderSnapshot({ ariaSnapshot: large }, { compress: false });
    expect(uncompressed).toContain('Item 150');
    expect(uncompressed).not.toContain('playwright-compress:');

    // Console messages and omitted count.
    const msg = { type: 'log' as const, text: 'Test message', toString: () => '[LOG] Test message' };
    const { text: withLogs } = await renderSnapshot({ ariaSnapshot: '', consoleMessages: [msg] });
    expect(withLogs).toContain('New console messages');
    expect(withLogs).toContain('Test message');
    const { text: withOmitted } = await renderSnapshot({ ariaSnapshot: '', consoleMessages: [msg], omittedConsoleMessages: 5 });
    expect(withOmitted).toContain('### New console messages\n- 5 earlier console messages omitted\n- [LOG] Test message');

    // Downloads omitted count.
    const download = { download: { suggestedFilename: () => 'report.txt' } as Download, finished: true, outputFile: '/tmp/report.txt' };
    const { text: oneOmittedDownload } = await renderSnapshot({ ariaSnapshot: '', downloads: [download], omittedDownloads: 1 });
    expect(oneOmittedDownload).toContain('### Downloads\n- 1 earlier download omitted\n- Downloaded file report.txt');
    const { text: noOmittedDownloads } = await renderSnapshot({ ariaSnapshot: '', downloads: [download], omittedDownloads: 0 });
    expect(noOmittedDownloads).not.toContain('omitted');
  });

  it('truncates data URL payloads in tab titles, snapshots and modals', async () => {
    const payload = Buffer.from('<p>hello</p>').toString('base64');
    const dataUrl = `data:text/html;base64,${payload}`;

    mockTab.lastTitle = () => dataUrl;
    const tabsResp = new Response(mockContext, 'test_tool', {});
    tabsResp.setIncludeTabs();
    const tabsText = textOf(tabsResp.serialize());
    expect(tabsText).toContain('### Open tabs');
    expect(tabsText).toContain('[data:text/html;base64,...]');
    expect(tabsText).not.toContain(payload);

    const embeddedUrl = `https://example.com/upload?src=${dataUrl}&id=123`;
    mockTab.page.url = () => embeddedUrl;
    const { text: snapText } = await renderSnapshot({
      url: embeddedUrl,
      title: dataUrl,
      ariaSnapshot: `- link "Example" [ref=e1]:\n  - /url: ${dataUrl}`,
      consoleMessages: [{ type: 'log', text: 'Test message', toString: () => `[LOG] Test @ ${dataUrl}:1` } as any],
    });
    expect(snapText).toContain('- Page Title: data:text/html;base64,...');
    expect(snapText).toContain('https://example.com/upload?src=data:text/html;base64,...&id=123');
    expect(snapText).not.toContain(payload);

    mockContext.modalStateTools.push({ schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' } as any);
    const { text: modalText } = await renderSnapshot({
      ariaSnapshot: '',
      modalStates: [{ type: 'dialog', description: `Alert ${dataUrl}`, dialog: {} as any }],
    });
    expect(modalText).toContain('Alert data:text/html;base64,...');
    expect(modalText).not.toContain(payload);
  });
});
