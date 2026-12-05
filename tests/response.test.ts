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
import type { Context } from '../src/context.js';
import type { DeliveredSnapshot } from '../src/response.js';
import type { Tab, TabSnapshot } from '../src/tab.js';
import type { ImageContent, ResourceLink, TextContent } from '@modelcontextprotocol/server';

function expectTextContent(content: TextContent | ImageContent): TextContent {
  if (content.type !== 'text')
    throw new Error('Expected text content');
  return content;
}

function expectImageContent(content: TextContent | ImageContent): ImageContent {
  if (content.type !== 'image')
    throw new Error('Expected image content');
  return content;
}

function expectResourceLink(content: unknown): ResourceLink {
  expect((content as ResourceLink).type).toBe('resource_link');
  return content as ResourceLink;
}

describe('Response', () => {
  let mockContext: Context;
  let mockTab: Tab;

  beforeEach(() => {
    mockTab = {
      page: { url: () => 'https://example.com' },
      lastTitle: () => 'Example Page',
      isCurrentTab: () => true,
      captureSnapshot: vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        ariaSnapshot: 'button "Submit"',
        modalStates: [],
        consoleMessages: [],
        downloads: [],
      }),
      updateTitle: vi.fn().mockResolvedValue(undefined),
    } as any;

    mockContext = {
      currentTab: () => mockTab,
      currentTabOrDie: () => mockTab,
      tabs: () => [mockTab],
      takeDownloadErrors: vi.fn().mockReturnValue([]),
      config: {
        imageResponses: 'allow',
      },
    } as any;
  });

  it('keeps lifecycle notices, late download errors, links and evidence under each image response policy', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('only', 'allow', 'omit'), fc.array(fc.uint8Array({ minLength: 1 }), { maxLength: 5 }),
        fc.boolean(), fc.boolean(), async (mode, captures, notice, lateFailure) => {
          const response = new Response(mockContext, 'browser_take_screenshot', {});
          mockContext.config.imageResponses = mode;
          response.addResult('capture result');
          response.addFileResourceLink('/tmp/report.json');
          response.setStructuredContent({ count: captures.length });
          if (notice)
            response.addNotice('browser reopened');
          for (const capture of captures)
            response.addImage({ contentType: 'image/png', data: Buffer.from(capture) });
          vi.mocked(mockContext.takeDownloadErrors).mockReturnValueOnce([]);
          await response.finish();
          vi.mocked(mockContext.takeDownloadErrors).mockReturnValueOnce(lateFailure ? ['failed to download'] : []);
          const serialized = response.serialize();
          const text = serialized.content.filter(item => item.type === 'text').map(item => item.text).join('');
          expect(text.includes('capture result')).toBe(mode !== 'only' || !captures.length || lateFailure);
          expect(text.includes('browser reopened')).toBe(notice);
          expect(text.includes('failed to download')).toBe(lateFailure);
          expect(Boolean(serialized.isError)).toBe(lateFailure);
          expect(serialized.structuredContent).toEqual({ count: captures.length });
          expect(serialized.content.filter(item => item.type !== 'text').map(item => item.type)).toEqual([
            'resource_link', ...(mode === 'omit' ? [] : captures.map(() => 'image')),
          ]);
          expect(serialized.content.filter(item => item.type === 'image').map(item => item.data))
              .toEqual(mode === 'omit' ? [] : captures.map(capture => Buffer.from(capture).toString('base64')));
        }));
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
      const payload = Buffer.from(bytes).toString('base64');
      const uri = 'data:image/png;base64,' + payload;
      const tabs = Array.from({ length: size }, (_, i) => ({
        ...mockTab, lastTitle: () => uri, updateTitle: vi.fn(i % 2 ? async () => {} : async () => { throw new Error('busy'); }),
        captureSnapshot: vi.fn(async () => ({ title: uri, url: 'https://example.com/', modalStates: [], ariaSnapshot: '- img "' + uri + '" [ref=e1]', downloads: [], consoleMessages: [] })),
      }));
      const current = slot % size;
      const context = { ...mockContext, tabs: () => tabs, currentTab: () => tabs[current] } as unknown as Context;
      const response = new Response(context, 'browser_snapshot', {});
      response.setIncludeSnapshot();
      if (tabsRequested)
        response.setIncludeTabs();
      await response.finish();
      for (const [i, tab] of tabs.entries())
        expect(tab.updateTitle).toHaveBeenCalledTimes(tabsRequested && i !== current ? 1 : 0);
      const text = response.serialize().content[0];
      expect(text).toMatchObject({ type: 'text', text: expect.stringContaining('- img "data:image/png;base64,..." [ref=e1]') });
      expect(response.tabSnapshot()?.ariaSnapshot).toBe('- img "' + uri + '" [ref=e1]');
    }), { numRuns: 32 });
  });

  it('retrying artifact cleanup removes only failed paths and never drops unrelated resource links', async () => {
    const disposition = fc.constantFrom('delete', 'fail once', 'retain');
    await fc.assert(fc.asyncProperty(fc.array(disposition, { minLength: 1, maxLength: 16 }), async dispositions => {
      const result = new Response(mockContext, 'test', {});
      const files = dispositions.map((_, i) => 'file #' + i + '.txt');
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
        expect(result.resourceLinks().map(link => link.name)).toEqual(files.filter((_, i) => dispositions[i] !== 'delete'));
        remove.mockClear();
        await result.cleanupFilesOnError();
        expect(remove.mock.calls.map(([file]) => file)).toEqual(files.filter((_, i) => dispositions[i] === 'fail once'));
        expect(result.resourceLinks().map(link => link.name)).toEqual(files.filter((_, i) => dispositions[i] === 'retain'));
      } finally {
        remove.mockRestore();
      }
    }));
  });

  it('removes only successfully deleted resource links and can retry failed deletions', async () => {
    const response = new Response(mockContext, 'test', {});
    for (const file of ['removed.json', 'busy.json', 'unrelated.json'])
      response.addFileResourceLink(file);
    response.deleteFileOnError('removed.json');
    response.deleteFileOnError('busy.json');
    const remove = vi.spyOn(fs.promises, 'rm').mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('file busy')).mockResolvedValue(undefined);
    try {
      await expect(response.cleanupFilesOnError()).rejects.toThrow('file busy');
      expect(response.resourceLinks().map(link => link.name)).toEqual(['busy.json', 'unrelated.json']);
      await response.cleanupFilesOnError();
      expect(response.resourceLinks().map(link => link.name)).toEqual(['unrelated.json']);
      expect(remove.mock.calls.map(([file]) => file)).toEqual(['removed.json', 'busy.json', 'busy.json']);
    } finally {
      remove.mockRestore();
    }
  });

  it.each([undefined, 'relative', 'absolute'] as const)('renders completed downloads with policy %s without changing stored paths', async filePaths => {
    mockContext.config.filePaths = filePaths;
    const storedPaths = ['downloads/file #1.txt', path.resolve('downloads/file #2.txt')];
    const downloads = storedPaths.map(outputFile => ({
      outputFile, finished: true, download: { suggestedFilename: () => 'file.txt' },
    }));
    vi.mocked(mockTab.captureSnapshot).mockResolvedValue({
      url: 'https://example.com', title: 'Example', ariaSnapshot: '',
      modalStates: [], consoleMessages: [], downloads,
      // SAFETY: rendering only reads suggestedFilename from the download objects.
    } as TabSnapshot);
    const response = new Response(mockContext, 'test', {});
    response.setIncludeSnapshot();
    await response.finish();
    const text = expectTextContent(response.serialize().content[0]);
    for (const stored of storedPaths) {
      const rendered = filePaths === 'absolute' ? path.resolve(stored)
        : filePaths === 'relative' ? path.relative(process.cwd(), stored) : stored;
      expect(text.text.split('\n')).toContain(`- Downloaded file file.txt to ${rendered}`);
    }
    expect(downloads.map(entry => entry.outputFile)).toEqual(storedPaths);
  });

  it('marks a download failure arriving after finish as an error during serialization', async () => {
    const errors: string[] = [];
    vi.mocked(mockContext.takeDownloadErrors).mockImplementation(() => errors.splice(0));
    const response = new Response(mockContext, 'browser_click', {});
    await response.finish();
    errors.push('Failed to save download "report.txt": canceled');
    const result = response.serialize();
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Failed to save download "report.txt": canceled') });
    expect(errors).toEqual([]);
  });

  it('renders failed download history without claiming a saved artifact or ongoing download', async () => {
    mockTab.captureSnapshot = vi.fn().mockResolvedValue({
      url: 'https://fixture.local/', title: '', ariaSnapshot: '', modalStates: [], consoleMessages: [],
      downloads: [{ download: { suggestedFilename: () => 'report.txt' }, finished: false, outputFile: '/tmp/absent.txt', error: 'disk full' }],
    });
    const response = new Response(mockContext, 'browser_snapshot', {});
    response.setIncludeSnapshot();
    await response.finish();
    const text = expectTextContent(response.serialize().content[0]).text;
    expect(text).toContain('Failed to download report.txt: disk full');
    expect(text).not.toContain('Downloading file');
    expect(text).not.toContain('Downloaded file');
    expect(text).not.toContain('/tmp/absent.txt');
  });

  describe('constructor', () => {
    it('should create a response with tool name and args', () => {
      const response = new Response(mockContext, 'test_tool', { param: 'value' });
      expect(response.toolName).toBe('test_tool');
      expect(response.toolArgs).toEqual({ param: 'value' });
    });
  });

  describe('addResult', () => {
    it('should concatenate multiple results', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addResult('Result 1');
      response.addResult('Result 2');
      expect(response.result()).toBe('Result 1\nResult 2');
    });
  });

  describe('addError', () => {
    it('should add error text', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addError('Error occurred');
      expect(response.result()).toBe('Error occurred');
    });

    it('should mark response as error', () => {
      const response = new Response(mockContext, 'test_tool', {});
      expect(response.isError()).toBeUndefined();
      response.addError('Error occurred');
      expect(response.isError()).toBe(true);
    });
  });

  describe('addCode', () => {
    it('should concatenate multiple code snippets', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addCode('await page.click("button")');
      response.addCode('await page.type("input", "text")');
      expect(response.code()).toBe('await page.click("button")\nawait page.type("input", "text")');
    });
  });

  describe('addImage', () => {
    it('should add image to response', () => {
      const response = new Response(mockContext, 'test_tool', {});
      const imageBuffer = Buffer.from('test');
      response.addImage({ contentType: 'image/png', data: imageBuffer });
      expect(response.images()).toHaveLength(1);
      expect(response.images()[0]).toEqual({
        contentType: 'image/png',
        data: imageBuffer,
      });
    });

    it('should add multiple images', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addImage({ contentType: 'image/png', data: Buffer.from('img1') });
      response.addImage({ contentType: 'image/jpeg', data: Buffer.from('img2') });
      expect(response.images()).toHaveLength(2);
    });
  });

  describe('setIncludeSnapshot', () => {
    it('uses configured boxes unless the tool explicitly disables them', async () => {
      mockContext.config.snapshot = { boxes: true };
      const configured = new Response(mockContext, 'test_tool', {});
      configured.setIncludeSnapshot();
      await configured.finish();
      expect(mockTab.captureSnapshot).toHaveBeenLastCalledWith(true);

      const disabled = new Response(mockContext, 'test_tool', {});
      disabled.setIncludeSnapshot(undefined, false);
      await disabled.finish();
      expect(mockTab.captureSnapshot).toHaveBeenLastCalledWith(false);
    });

    it('renders non-2xx HTTP status in page state only', async () => {
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com/locked',
        title: 'Payment Required',
        mainDocumentStatus: { status: 402, statusText: 'Payment Required' },
        ariaSnapshot: 'text "Pay up"',
        modalStates: [],
        consoleMessages: [],
        downloads: [],
      });
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();

      await response.finish();

      expect(expectTextContent(response.serialize().content[0]).text).toContain('- HTTP status: 402 Payment Required');

      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        mainDocumentStatus: { status: 200, statusText: 'OK' },
        ariaSnapshot: 'button "Submit"',
        modalStates: [],
        consoleMessages: [],
        downloads: [],
      });
      const okResponse = new Response(mockContext, 'test_tool', {});
      okResponse.setIncludeSnapshot();
      await okResponse.finish();

      expect(expectTextContent(okResponse.serialize().content[0]).text).not.toContain('HTTP status');
    });
  });

  describe('setIncludeTabs', () => {
    it('should enable tabs listing', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeTabs();
      const serialized = response.serialize();
      expect(expectTextContent(serialized.content[0]).text).toContain('Open tabs');
    });

    it('should truncate data URL payloads in tab titles', () => {
      const payload = Buffer.from('<p>hello</p>').toString('base64');
      mockTab.lastTitle = () => `data:text/html;base64,${payload}`;
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeTabs();

      const serialized = response.serialize();
      const text = expectTextContent(serialized.content[0]).text;

      expect(text).toContain('[data:text/html;base64,...]');
      expect(text).not.toContain(payload);
    });
  });

  describe('finish', () => {
    it('should update the current tab title when no snapshot is requested', async () => {
      const response = new Response(mockContext, 'test_tool', {});
      await response.finish();
      expect(mockTab.updateTitle).toHaveBeenCalled();
    });

    it('should update all tab titles when rendering the tab list without a snapshot', async () => {
      const otherTab = {
        page: { url: () => 'https://other.example.com' },
        lastTitle: () => 'Other Page',
        isCurrentTab: () => false,
        updateTitle: vi.fn().mockResolvedValue(undefined),
      } as any;
      mockContext.tabs = () => [mockTab, otherTab];
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeTabs();

      await response.finish();

      expect(mockTab.updateTitle).toHaveBeenCalled();
      expect(otherTab.updateTitle).toHaveBeenCalled();
    });

    it('should not refresh the current tab title after capturing its snapshot', async () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();

      await response.finish();

      expect(mockTab.captureSnapshot).toHaveBeenCalled();
      expect(mockTab.updateTitle).not.toHaveBeenCalled();
    });

    it('should refresh non-current tab titles when rendering tabs after a snapshot', async () => {
      const otherTab = {
        page: { url: () => 'https://other.example.com' },
        lastTitle: () => 'Other Page',
        isCurrentTab: () => false,
        updateTitle: vi.fn().mockResolvedValue(undefined),
      } as any;
      mockContext.tabs = () => [mockTab, otherTab];
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      response.setIncludeTabs();

      await response.finish();

      expect(mockTab.captureSnapshot).toHaveBeenCalled();
      expect(mockTab.updateTitle).not.toHaveBeenCalled();
      expect(otherTab.updateTitle).toHaveBeenCalled();
    });

    it('does not fail the response when a tab title update fails', async () => {
      mockTab.updateTitle = vi.fn().mockRejectedValue(new Error('title unavailable'));
      const response = new Response(mockContext, 'test_tool', {});

      await expect(response.finish()).resolves.toBeUndefined();
      expect(mockTab.updateTitle).toHaveBeenCalled();
    });
  });

  describe('reportProgress', () => {
    it('should send progress notifications when request context includes a progress token', async () => {
      const sendNotification = vi.fn().mockResolvedValue(undefined);
      const response = new Response(mockContext, 'test_tool', {}, {
        _meta: { progressToken: 'progress-1' },
        sendNotification,
        signal: new AbortController().signal,
        requestId: 1,
      });

      await response.reportProgress({
        progress: 2,
        total: 5,
        message: 'Working',
      });

      expect(sendNotification).toHaveBeenCalledWith({
        method: 'notifications/progress',
        params: {
          progressToken: 'progress-1',
          progress: 2,
          total: 5,
          message: 'Working',
        },
      });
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
      }), { examples: [[0, 1, false], ['', 0, true]] });
    });

    it('should no-op when request context has no progress token', async () => {
      const sendNotification = vi.fn().mockResolvedValue(undefined);
      const response = new Response(mockContext, 'test_tool', {}, {
        _meta: {},
        sendNotification,
        signal: new AbortController().signal,
        requestId: 1,
      });

      await response.reportProgress({
        progress: 1,
        total: 1,
      });

      expect(sendNotification).not.toHaveBeenCalled();
    });

    it('should swallow notification send failures', async () => {
      const sendNotification = vi.fn().mockRejectedValue(new Error('transport failed'));
      const response = new Response(mockContext, 'test_tool', {}, {
        _meta: { progressToken: 'progress-1' },
        sendNotification,
        signal: new AbortController().signal,
        requestId: 1,
      });

      await expect(response.reportProgress({
        progress: 1,
        total: 2,
        message: 'Working',
      })).resolves.toBeUndefined();

      expect(sendNotification).toHaveBeenCalledWith({
        method: 'notifications/progress',
        params: {
          progressToken: 'progress-1',
          progress: 1,
          total: 2,
          message: 'Working',
        },
      });
    });
  });

  describe('serialize', () => {
    it('should serialize basic response', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addResult('Test result');
      const serialized = response.serialize();
      expect(serialized.content).toHaveLength(1);
      expect(expectTextContent(serialized.content[0]).text).toContain('Test result');
    });

    it('should include code section when code is added', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addCode('await page.click("button")');
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);
      expect(textContent.text).toContain('Ran Playwright code');
      expect(textContent.text).toContain('await page.click("button")');
    });

    it.each(['allow', 'auto', undefined] as const)('should include text and images in mode %s', mode => {
      mockContext.config.imageResponses = mode;
      const response = new Response(mockContext, 'test_tool', {});
      response.addImage({ contentType: 'image/png', data: Buffer.from('test') });
      const serialized = response.serialize();
      expect(serialized.content).toHaveLength(2);
      expect(serialized.content[0].type).toBe('text');
      const imageContent = expectImageContent(serialized.content[1]);
      expect(imageContent.mimeType).toBe('image/png');
    });

    it('should omit images when configured', () => {
      mockContext.config.imageResponses = 'omit';
      const response = new Response(mockContext, 'test_tool', {});
      response.addImage({ contentType: 'image/png', data: Buffer.from('test') });
      const serialized = response.serialize();
      expect(serialized.content).toHaveLength(1);
      expect(serialized.content[0].type).toBe('text');
    });

    it('returns all images without text in only mode', () => {
      mockContext.config.imageResponses = 'only';
      const response = new Response(mockContext, 'browser_take_screenshot', {});
      response.addResult('Screenshot saved');
      response.addCode('await page.screenshot()');
      response.addImage({ contentType: 'image/png', data: Buffer.from('first') });
      response.addImage({ contentType: 'image/webp', data: Buffer.from('second') });

      expect(response.serialize().content).toEqual([
        { type: 'image', mimeType: 'image/png', data: Buffer.from('first').toString('base64') },
        { type: 'image', mimeType: 'image/webp', data: Buffer.from('second').toString('base64') },
      ]);
    });

    it('keeps text when only mode has no images', () => {
      mockContext.config.imageResponses = 'only';
      const response = new Response(mockContext, 'browser_take_screenshot', { fullPage: true });
      response.addResult('Full-page screenshot saved');

      expect(response.serialize().content).toEqual([
        { type: 'text', text: expect.stringContaining('Full-page screenshot saved') },
      ]);
    });

    it.each(['allow', 'only', 'omit'] as const)('preserves browser lifecycle notices in %s mode', mode => {
      mockContext.config.imageResponses = mode;
      const response = new Response(mockContext, 'browser_take_screenshot', {});
      response.addNotice('Browser reopened; previous element references are invalid.');
      response.addResult('Screenshot saved');
      response.addImage({ contentType: 'image/png', data: Buffer.from('capture') });
      const content = response.serialize().content;
      expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Browser reopened') });
      expect(content.some(item => item.type === 'image')).toBe(mode !== 'omit');
      if (mode === 'only')
        expect(content[0]).toEqual({ type: 'text', text: 'Browser reopened; previous element references are invalid.' });
      expect(response.result()).toContain('Browser reopened');
    });

    it('keeps errors and images in only mode', () => {
      mockContext.config.imageResponses = 'only';
      const response = new Response(mockContext, 'test_tool', {});
      response.addImage({ contentType: 'image/png', data: Buffer.from('partial') });
      response.addError('Capture failed');

      expect(response.serialize()).toMatchObject({
        isError: true,
        content: [
          { type: 'text', text: expect.stringContaining('Capture failed') },
          { type: 'image', mimeType: 'image/png' },
        ],
      });
    });

    it('preserves structured findings and resource links in only mode', () => {
      mockContext.config.imageResponses = 'only';
      const response = new Response(mockContext, 'scan_page', {});
      const findings = { violations: [{ id: 'image-alt', impact: 'critical' }] };
      response.setStructuredContent(findings);
      response.addResult('One accessibility violation');
      response.addFileResourceLink('/tmp/report.json', { name: 'report', mimeType: 'application/json' });
      response.addImage({ contentType: 'image/png', data: Buffer.from('annotated') });

      expect(response.serialize()).toMatchObject({
        structuredContent: findings,
        content: [
          { type: 'resource_link', uri: 'file:///tmp/report.json', name: 'report', mimeType: 'application/json' },
          { type: 'image', mimeType: 'image/png' },
        ],
      });
    });

    it('should include error flag when error occurred', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addError('Error message');
      const serialized = response.serialize();
      expect(serialized.isError).toBe(true);
    });

    it('should include structured content when provided', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.setStructuredContent({
        kind: 'audit_site',
        totals: {
          scannedPages: 2,
        },
      });
      const serialized = response.serialize();
      expect(serialized.structuredContent).toEqual({
        kind: 'audit_site',
        totals: {
          scannedPages: 2,
        },
      });
    });

    it('should include resource links before image attachments', () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.addFileResourceLink('/tmp/report.json', {
        name: 'audit-site-report',
        title: 'Audit site JSON report',
        mimeType: 'application/json',
      });
      response.addImage({ contentType: 'image/png', data: Buffer.from('test') });

      const serialized = response.serialize();

      expect(serialized.content).toHaveLength(3);
      const resourceLink = expectResourceLink(serialized.content[1]);
      expect(resourceLink.uri).toBe('file:///tmp/report.json');
      expect(resourceLink.name).toBe('audit-site-report');
      expect(resourceLink.mimeType).toBe('application/json');
      const imageContent = expectImageContent(serialized.content[2] as ImageContent);
      expect(imageContent.mimeType).toBe('image/png');
    });

    it('should include snapshot when captured', async () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      await response.finish();
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);
      expect(textContent.text).toContain('Page state');
      expect(textContent.text).toContain('Example Page');
    });

    it('should compress rendered snapshot output when requested', async () => {
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        ariaSnapshot: repeatedListSnapshot(150),
        modalStates: [],
        consoleMessages: [],
        downloads: [],
      });

      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot(true);
      await response.finish();
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);

      expect(response.tabSnapshot()?.ariaSnapshot).toContain('Item 150');
      expect(textContent.text).toContain('Item 10');
      expect(textContent.text).not.toContain('Item 11');
      expect(textContent.text).not.toContain('Item 150');
      expect(textContent.text).toContain('playwright-compress:');
      expect(textContent.text).toContain('browser_evaluate()');
    });

    it('should leave rendered snapshot output uncompressed when disabled', async () => {
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        ariaSnapshot: repeatedListSnapshot(150),
        modalStates: [],
        consoleMessages: [],
        downloads: [],
      });

      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot(false);
      await response.finish();
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);

      expect(textContent.text).toContain('Item 150');
      expect(textContent.text).not.toContain('playwright-compress:');
    });

    it('should truncate data URL payloads in rendered snapshot output', async () => {
      const payload = Buffer.from('<p>hello</p>').toString('base64');
      const dataUrl = `data:text/html;base64,${payload}`;
      const embeddedUrl = `https://example.com/upload?src=${dataUrl}&id=123`;
      mockTab.page = { url: () => embeddedUrl } as any;
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: embeddedUrl,
        title: dataUrl,
        ariaSnapshot: `- link "Example" [ref=e1]:\n  - /url: ${dataUrl}`,
        modalStates: [],
        consoleMessages: [
          { type: 'log', text: 'Test message', toString: () => `[LOG] Test @ ${dataUrl}:1` }
        ],
        downloads: [],
      });

      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      await response.finish();
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);

      expect(textContent.text).toContain('data:text/html;base64,...');
      expect(textContent.text).toContain('- Page Title: data:text/html;base64,...');
      expect(textContent.text).toContain('https://example.com/upload?src=data:text/html;base64,...&id=123');
      expect(textContent.text).not.toContain(payload);
    });

    it('should truncate data URL payloads in modal snapshot output', async () => {
      const payload = Buffer.from('<p>hello</p>').toString('base64');
      const dataUrl = `data:text/html;base64,${payload}`;
      mockContext.modalStateTools = [{
        schema: { name: 'browser_handle_dialog' },
        clearsModalState: 'dialog',
      }] as any;
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        ariaSnapshot: '',
        modalStates: [{
          type: 'dialog',
          description: `Alert ${dataUrl}`,
          dialog: {} as any,
        }],
        consoleMessages: [],
        downloads: [],
      });

      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      await response.finish();
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);

      expect(textContent.text).toContain('Alert data:text/html;base64,...');
      expect(textContent.text).not.toContain(payload);
    });

    it('should include console messages in snapshot', async () => {
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        ariaSnapshot: '',
        modalStates: [],
        consoleMessages: [
          { type: 'log', text: 'Test message', toString: () => '[LOG] Test message' }
        ],
        downloads: [],
      });

      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      await response.finish();
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);
      expect(textContent.text).toContain('New console messages');
      expect(textContent.text).toContain('Test message');
    });

    it('says how many console messages since the last snapshot were omitted', async () => {
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        ariaSnapshot: '',
        modalStates: [],
        consoleMessages: [
          { type: 'log', text: 'Test message', toString: () => '[LOG] Test message' }
        ],
        omittedConsoleMessages: 5,
        downloads: [],
      });

      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      await response.finish();
      const textContent = expectTextContent(response.serialize().content[0]);
      expect(textContent.text).toContain('### New console messages\n- 5 earlier console messages omitted\n- [LOG] Test message');
    });

    it('should include downloads in snapshot', async () => {
      mockTab.captureSnapshot = vi.fn().mockResolvedValue({
        url: 'https://example.com',
        title: 'Example Page',
        ariaSnapshot: '',
        modalStates: [],
        consoleMessages: [],
        downloads: [{
          download: { suggestedFilename: () => 'file.pdf' } as any,
          finished: true,
          outputFile: '/tmp/file.pdf'
        }],
      });

      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      await response.finish();
      const serialized = response.serialize();
      const textContent = expectTextContent(serialized.content[0]);
      expect(textContent.text).toContain('Downloads');
      expect(textContent.text).toContain('file.pdf');
    });
  });

  describe('tabSnapshot', () => {
    it('should send progress notifications for a defined falsy progress token', async () => {
      const sendNotification = vi.fn().mockResolvedValue(undefined);
      const response = new Response(mockContext, 'test_tool', {}, {
        _meta: { progressToken: 0 },
        sendNotification,
        signal: new AbortController().signal,
        requestId: 1,
      });

      await response.reportProgress({ progress: 1, total: 2, message: 'Working' });

      expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({
        method: 'notifications/progress',
        params: expect.objectContaining({
          progressToken: 0,
          progress: 1,
          total: 2,
          message: 'Working',
        }),
      }));
    });

    it('should return undefined before finish', () => {
      const response = new Response(mockContext, 'test_tool', {});
      expect(response.tabSnapshot()).toBeUndefined();
    });

    it('should return snapshot after finish', async () => {
      const response = new Response(mockContext, 'test_tool', {});
      response.setIncludeSnapshot();
      await response.finish();
      expect(response.tabSnapshot()?.url).toBe('https://example.com');
    });
  });

  describe('resourceLinks', () => {
    it('should expose added file resource links', () => {
      const response = new Response(mockContext, 'test_tool', {});
      const link = response.addFileResourceLink('/tmp/keyboard-report.json', {
        title: 'Keyboard JSON report',
      });
      expect(link.uri).toBe('file:///tmp/keyboard-report.json');
      expect(response.resourceLinks()).toEqual([link]);
    });
  });
});

function repeatedListSnapshot(count: number): string {
  return Array.from({ length: count }, (_, index) => `- listitem: Item ${index + 1}`).join('\n');
}

describe('snapshot delivery', () => {
  const smallPage = (button: string) => [
    '- main [ref=e1]:',
    '  - heading "Shop" [level=1] [ref=e2]',
    `  - ${button}`,
    '  - list [ref=e4]:',
    ...Array.from({ length: 12 }, (_, index) => `    - listitem [ref=e${index + 5}]: Item ${index + 5}`),
  ].join('\n');
  const before = smallPage('button "Menu" [ref=e3]');
  const after = smallPage('button "Menu" [expanded] [ref=e3]');
  const largePage = (token: string) => [
    '- main [ref=e1]:',
    `  - link "Account" [ref=e2]:`,
    `    - /url: /account?token=${token}`,
    '  - list [ref=e3]:',
    ...Array.from({ length: 150 }, (_, index) => [
      `    - listitem [ref=i${index}]:`,
      `      - link "Product ${index}" [ref=l${index}] [cursor=pointer]:`,
      `        - /url: /products/${index}`,
    ]).flat(),
  ].join('\n');

  let outputDir: string;
  let page: { ariaSnapshot: string, pageGeneration: number };
  let tab: Tab;
  let context: Context;

  beforeEach(() => {
    outputDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'snapshot-delivery-'));
    page = { ariaSnapshot: before, pageGeneration: 1 };
    tab = {
      page: { url: () => 'https://shop.example/' },
      lastTitle: () => 'Shop',
      isCurrentTab: () => true,
      modalStates: () => [],
      captureSnapshot: vi.fn(async () => ({ url: 'https://shop.example/', title: 'Shop', ...page, modalStates: [], consoleMessages: [], downloads: [] })),
      updateTitle: vi.fn(),
    } as unknown as Tab;
    context = {
      currentTab: () => tab,
      tabs: () => [tab],
      takeDownloadErrors: () => [],
      outputFile: async (name: string) => path.join(outputDir, name),
      config: { imageResponses: 'allow', redactUrlParams: ['token'] },
    } as unknown as Context;
  });

  async function deliver(baselines: WeakMap<Tab, DeliveredSnapshot> | undefined, toolName = 'browser_click', options: { initialModalStates?: TabSnapshot['modalStates'], error?: boolean, signal?: AbortSignal, image?: boolean, complete?: boolean, compress?: boolean } = {}) {
    const requestContext = options.signal ? { signal: options.signal, requestId: 1, sendNotification: vi.fn() } : undefined;
    const response = new Response(context, toolName, {}, requestContext, options.initialModalStates);
    if (baselines)
      response.setSnapshotBaselines(baselines);
    response.setIncludeSnapshot(options.compress, undefined, options.complete);
    response.addCode('await page.click();');
    if (options.image)
      response.addImage({ contentType: 'image/png', data: Buffer.from('png') });
    await response.finish();
    if (options.error)
      response.addError('Error: failed');
    const serialized = response.serialize();
    const [text, ...links] = serialized.content;
    return { text: text?.type === 'text' ? text.text : '', links: links.filter(item => item.type === 'resource_link'), bytes: Buffer.byteLength(JSON.stringify(serialized.content)) };
  }

  it('sends only the changed nodes with their ancestors after an action, and says so when nothing changed', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    expect((await deliver(baselines, 'browser_navigate')).text).toContain('- Page Snapshot:\n```yaml\n' + before + '\n```');

    page.ariaSnapshot = after.replace('\n    - listitem [ref=e8]: Item 8', '');
    const { text } = await deliver(baselines);
    expect(text).toContain('### Ran Playwright code');
    expect(text).toContain('- Page URL: https://shop.example/');
    expect(text).toContain([
      '- Page Snapshot (incremental): only nodes that changed since the previous snapshot of this page, with their ancestors and the sibling right before each added node; an element shown with text lines is shown with all of them. browser_snapshot returns the full tree.',
      '```yaml',
      '- main [ref=e1]:',
      '  - button "Menu" [expanded] [ref=e3]',
      '  - list [ref=e4]:',
      '```',
      '- Removed since the previous snapshot:',
      '```yaml',
      '- listitem [ref=e8]: Item 8',
      '```',
    ].join('\n'));
    expect(text).not.toContain('listitem [ref=e5]');

    expect((await deliver(baselines)).text).toContain('- Page Snapshot (incremental): no changes since the previous snapshot of this page. browser_snapshot returns the full tree.');
  });

  it('sends the full tree for a new document, after a modal state, and when the tool asks for the complete view, which becomes the new baseline', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    await deliver(baselines, 'browser_navigate');
    page = { ariaSnapshot: after, pageGeneration: 2 };
    expect((await deliver(baselines)).text).toContain('- Page Snapshot:\n```yaml\n' + after + '\n```');

    page.ariaSnapshot = before;
    const dialog = [{ type: 'dialog', description: 'confirm', dialog: {} }] as TabSnapshot['modalStates'];
    expect((await deliver(baselines, 'browser_handle_dialog', { initialModalStates: dialog })).text).toContain('- Page Snapshot:\n```yaml\n' + before + '\n```');

    page.ariaSnapshot = after;
    expect((await deliver(baselines, 'browser_click', { complete: true })).text).toContain('- Page Snapshot:\n```yaml\n' + after + '\n```');
    expect((await deliver(baselines)).text).toContain('no changes since the previous snapshot');
  });

  it('advances the baseline when an error response carries the snapshot, but not when the response is cancelled or omits its text', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    await deliver(baselines, 'browser_navigate');
    page.ariaSnapshot = after;
    const failed = await deliver(baselines, 'browser_click', { error: true });
    expect(failed.text).toContain('Error: failed');
    expect(failed.text).toContain('  - button "Menu" [expanded] [ref=e3]');
    page.ariaSnapshot = before;
    const controller = new AbortController();
    controller.abort();
    await deliver(baselines, 'browser_click', { signal: controller.signal });
    context.config.imageResponses = 'only';
    expect((await deliver(baselines, 'browser_click', { image: true })).text).toBe('');
    context.config.imageResponses = 'allow';
    const { text } = await deliver(baselines);
    expect(text).toContain('- Page Snapshot (incremental)');
    expect(text).toContain('  - button "Menu" [ref=e3]');
  });

  it('sends the complete tree, elided, when the change list would be at least half its size', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    page.ariaSnapshot = largePage('secret');
    await deliver(baselines, 'browser_navigate');
    page.ariaSnapshot = largePage('secret').replaceAll('Product', 'Item');
    const { text } = await deliver(baselines);
    expect(text).not.toContain('(incremental)');
    expect(text).toContain('      - link "Item 9" [ref=l9] [cursor=pointer]:');
    expect(text).toContain('    # 140 more listitem elided (same structure as above); see the full snapshot file');
  });

  it('truncates data URLs in incremental and elided snapshots and in the saved complete tree', async () => {
    const payload = 'A'.repeat(120);
    const image = `  - img "data:image/png;base64,${payload}" [ref=e30]`;
    const truncated = '- img "data:image/png;base64,..." [ref=e30]';
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    await deliver(baselines, 'browser_navigate');
    page.ariaSnapshot = before.replace('  - list [ref=e4]:', `${image}\n  - list [ref=e4]:`);
    const added = await deliver(baselines);
    expect(added.text).toContain(`(incremental)`);
    expect(added.text).toContain(`  ${truncated}`);
    page.ariaSnapshot = before;
    const removed = await deliver(baselines);
    expect(removed.text).toContain(`- Removed since the previous snapshot:\n\`\`\`yaml\n${truncated}\n\`\`\``);

    page.ariaSnapshot = largePage('secret').replace('  - list [ref=e3]:', `${image}\n  - list [ref=e3]:`);
    const elided = await deliver(new WeakMap(), 'browser_navigate');
    expect(elided.text).toContain('more listitem elided');
    expect(elided.text).toContain(`  ${truncated}`);
    const saved = fs.readFileSync(new URL(elided.links[0].uri).pathname, 'utf8');
    expect(saved).toContain(`  ${truncated}`);
    for (const text of [added.text, removed.text, elided.text, saved])
      expect(text).not.toContain(payload);
  });

  it('restores the always-full output when snapshot.mode is full', async () => {
    const reference = await deliver(undefined, 'browser_navigate');
    context.config.snapshot = { mode: 'full' };
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    expect(await deliver(baselines, 'browser_navigate')).toEqual(reference);
    expect(await deliver(baselines)).toEqual(reference);

    page.ariaSnapshot = largePage('secret');
    const { text, links } = await deliver(baselines);
    expect(text).toContain('```yaml\n' + largePage('secret') + '\n```');
    expect(links).toEqual([]);
  });

  it('elides long sibling runs of a large implicit snapshot and saves the complete redacted tree', async () => {
    page.ariaSnapshot = largePage('secret');
    const { text, links } = await deliver(new WeakMap(), 'browser_navigate');

    expect(text).toContain('    - listitem [ref=i9]:');
    expect(text).not.toContain('[ref=i10]');
    expect(text).toContain('    # 140 more listitem elided (same structure as above); see the full snapshot file');
    const [link] = links as ResourceLink[];
    expect(link.type).toBe('resource_link');
    const file = new URL(link.uri).pathname;
    expect(text).toContain(`- Full snapshot (elided nodes included): ${file}`);
    expect(fs.readFileSync(file, 'utf8')).toBe(largePage('REDACTED'));

    const explicit = await deliver(new WeakMap(), 'browser_snapshot', { complete: true });
    expect(explicit.text).toContain('```yaml\n' + largePage('secret') + '\n```');
    expect(explicit.links).toEqual([]);

    Object.assign(context, { outputFile: async () => path.join(outputDir, 'missing', 'page.yml') });
    const unsaved = await deliver(new WeakMap(), 'browser_navigate');
    expect(unsaved.text).toContain('```yaml\n' + largePage('secret') + '\n```');
    expect(unsaved.links).toEqual([]);
  });

  it('diffs each overlapping response against the snapshot published right before it', async () => {
    const unchecked = smallPage('checkbox "Agree" [ref=e3]');
    const checked = smallPage('checkbox "Agree" [checked] [ref=e3]');
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    page.ariaSnapshot = unchecked;
    await deliver(baselines, 'browser_navigate');
    const finished = async (ariaSnapshot: string) => {
      page.ariaSnapshot = ariaSnapshot;
      const response = new Response(context, 'browser_click', {});
      response.setSnapshotBaselines(baselines);
      response.setIncludeSnapshot();
      response.addCode('await page.click();');
      await response.finish();
      return response;
    };
    const first = await finished(checked);
    const second = await finished(unchecked);
    const textOf = (response: Response) => (response.serialize().content[0] as { text: string }).text;
    expect(textOf(first)).toContain('  - checkbox "Agree" [checked] [ref=e3]');
    const secondText = textOf(second);
    expect(secondText).not.toContain('no changes');
    expect(secondText).toContain('  - checkbox "Agree" [ref=e3]');
    expect((await deliver(baselines)).text).toContain('no changes since the previous snapshot');
  });

  it('sends the complete tree when it is not larger than the incremental text', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    page.ariaSnapshot = '- button "OK" [ref=e2]';
    const full = await deliver(baselines, 'browser_navigate');
    const again = await deliver(baselines);
    expect(again.text).not.toContain('(incremental)');
    expect(again.text).toBe(full.text);
  });

  it('never diffs against a compressed snapshot whose collapsed nodes the client never received', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    page.ariaSnapshot = smallPage('button "Menu" [ref=e3]');
    await deliver(baselines, 'browser_snapshot', { complete: true, compress: true });
    page.ariaSnapshot = after;
    expect((await deliver(baselines)).text).toContain('(incremental)');

    const list = ['- list [ref=e0]:', ...Array.from({ length: 120 }, (_, index) => `  - listitem [ref=e${index + 1}]: Item ${index + 1}`)].join('\n');
    page.ariaSnapshot = list;
    const sample = await deliver(baselines, 'browser_snapshot', { complete: true, compress: true });
    expect(sample.text).not.toContain('[ref=e107]');
    expect(sample.links).toEqual([]);
    page.ariaSnapshot = list.replace('  - listitem [ref=e108]', '  - listitem [ref=e121]: New\n  - listitem [ref=e108]');
    const next = await deliver(baselines);
    expect(next.text).not.toContain('(incremental)');
    expect(next.text).toContain('- Page Snapshot:\n```yaml\n' + page.ariaSnapshot + '\n```');
    page.ariaSnapshot = list;
    expect((await deliver(baselines)).text).toContain('- Removed since the previous snapshot:\n```yaml\n- listitem [ref=e121]: New\n```');
  });

  it('chooses the incremental or elided form only when its UTF-8 bytes, notices and link included, are fewer than the full one', async () => {
    const paragraph = `- paragraph [ref=e20]: ${'x'.repeat(650)}`;
    page.ariaSnapshot = `- button "${'猫'.repeat(230)}" [ref=e1]\n${paragraph}`;
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    await deliver(baselines, 'browser_navigate');
    page.ariaSnapshot = paragraph;
    const removal = await deliver(baselines);
    expect(removal.text).not.toContain('(incremental)');
    expect(removal.text).toContain('- Page Snapshot:\n```yaml\n' + paragraph + '\n```');

    page.ariaSnapshot = [`- paragraph [ref=e90]: ${'x'.repeat(8100)}`, ...Array.from({ length: 12 }, (_, index) => `- button "X" [ref=e${index + 1}]`)].join('\n');
    const small = await deliver(new WeakMap(), 'browser_navigate');
    expect(small.text).not.toContain('elided');
    expect(small.text).toContain('- Page Snapshot:\n```yaml\n' + page.ariaSnapshot + '\n```');
    expect(small.links).toEqual([]);

    page.ariaSnapshot = largePage('secret');
    const elided = await deliver(new WeakMap(), 'browser_navigate');
    expect(elided.text).toContain('more listitem elided');
    expect(elided.bytes).toBeLessThan((await deliver(new WeakMap(), 'browser_snapshot', { complete: true })).bytes);
  });

  it('reports every failed capture as unavailable and keeps diffing the next capture against the last delivered tree', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    await deliver(baselines, 'browser_navigate');
    const unavailable = '# Page snapshot unavailable: Timed out after 1000ms while capturing page accessibility snapshot.';
    page.ariaSnapshot = unavailable;
    for (let call = 0; call < 2; call++) {
      const { text } = await deliver(baselines, 'browser_press_key');
      expect(text).not.toContain('(incremental)');
      expect(text).toContain('- Page Snapshot:\n```yaml\n' + unavailable + '\n```');
    }
    page.ariaSnapshot = after;
    const { text } = await deliver(baselines, 'browser_press_key');
    expect(text).toContain('- Page Snapshot (incremental)');
    expect(text).toContain('  - button "Menu" [expanded] [ref=e3]');
  });

  it('chooses between the full and incremental forms by their size after URL redaction', async () => {
    const withButton = (button: string) => ['- generic [ref=e1]:', '  - link "Item" [ref=e2] [cursor=pointer]:', `    - /url: /shop?token=${'a'.repeat(1000)}`, `  - ${button}`].join('\n');
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    page.ariaSnapshot = withButton('button "Buy" [ref=e3]');
    await deliver(baselines, 'browser_navigate');
    page.ariaSnapshot = withButton('button "Buy" [active] [ref=e3]');
    const { text } = await deliver(baselines, 'browser_press_key');
    expect(text).not.toContain('(incremental)');
    expect(text).toContain('- Page Snapshot:\n```yaml\n' + page.ariaSnapshot + '\n```');
  });

  it('reports no changes for an identical tree whose elements carry no refs', async () => {
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    page.ariaSnapshot = ['- main:', ...Array.from({ length: 80 }, (_, index) => `  - heading "Heading ${index}" [level=2]`)].join('\n');
    await deliver(baselines, 'browser_navigate');
    expect((await deliver(baselines, 'browser_press_key')).text).toContain('no changes since the previous snapshot');
  });

  it('never diffs one recipient against a snapshot only another recipient received', async () => {
    const first = new WeakMap<Tab, DeliveredSnapshot>();
    const second = new WeakMap<Tab, DeliveredSnapshot>();
    await deliver(first, 'browser_navigate');
    page.ariaSnapshot = after;
    expect((await deliver(second)).text).toContain('- Page Snapshot:\n```yaml\n' + after + '\n```');
    expect((await deliver(first)).text).toContain('  - button "Menu" [expanded] [ref=e3]');

    page.ariaSnapshot = after.replace('Item 8', 'Item 8 sold out');
    const { text } = await deliver(second);
    expect(text).toContain('    - listitem [ref=e8]: Item 8 sold out');
    expect(text).not.toContain('button "Menu"');
  });
});
