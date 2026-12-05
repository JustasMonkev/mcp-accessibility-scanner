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
import path from 'node:path';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { Tab, renderModalStates } from '../src/tab.js';
import type { Context } from '../src/context.js';
import { EventEmitter } from 'events';
import navigateTools from '../src/tools/navigate.js';
import { Response } from '../src/response.js';
import snapshotTools from '../src/tools/snapshot.js';
import type { DeliveredSnapshot } from '../src/response.js';

describe('Tab', () => {
  let mockContext: Context;
  let mockPage: any;
  let onPageClose: any;
  let locatorSnapshot: string | undefined;

  beforeEach(() => {
    mockPage = new EventEmitter();
    const emit = mockPage.emit.bind(mockPage);
    mockPage.emit = (event: string, ...args: any[]) => {
      if (event === 'request') {
        args[0].timing ??= () => ({ responseEnd: -1 });
        args[0].failure ??= () => null;
      }
      return emit(event, ...args);
    };
    mockPage.url = vi.fn().mockReturnValue('https://example.com');
    mockPage.title = vi.fn().mockResolvedValue('Example Page');
    mockPage.mainFrame = vi.fn().mockReturnValue('main-frame');
    mockPage.isClosed = vi.fn().mockReturnValue(false);
    mockPage.waitForTimeout = vi.fn().mockResolvedValue(undefined);
    mockPage._wrapApiCall = vi.fn(async (callback: () => Promise<unknown>) => await callback());
    mockPage.setDefaultNavigationTimeout = vi.fn();
    mockPage.setDefaultTimeout = vi.fn();
    mockPage.goBack = vi.fn().mockResolvedValue(null);
    mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1]');
    locatorSnapshot = 'button "Submit" [ref=1]';
    mockPage.locator = vi.fn().mockReturnValue({
      describe: vi.fn().mockReturnValue({}),
      ariaSnapshot: vi.fn(async () => {
        if (locatorSnapshot === undefined)
          throw new Error('Element not found');
        return locatorSnapshot;
      }),
    });

    mockContext = {
      config: {
        timeouts: {
          navigationTimeout: 30000,
          defaultTimeout: 6000,
        },
      },
      currentTab: vi.fn(),
      outputFile: vi.fn().mockResolvedValue('/tmp/download'),
      trackPendingDownload: vi.fn(),
      tools: [],
      modalStateTools: [],
    } as any;

    onPageClose = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('constructor', () => {
    it('should create a tab with page and context', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      expect(tab.context).toBe(mockContext);
      expect(tab.page).toBe(mockPage);
    });

    it('should set default timeouts', () => {
      new Tab(mockContext, mockPage, onPageClose);
      expect(mockPage.setDefaultNavigationTimeout).toHaveBeenCalledWith(30000);
      expect(mockPage.setDefaultTimeout).toHaveBeenCalledWith(6000);
    });

    it('falls back to the documented timeout defaults when config timeouts are omitted', () => {
      const contextWithoutTimeouts = { ...mockContext, config: { timeouts: {} } } as any;
      new Tab(contextWithoutTimeouts, mockPage, onPageClose);
      expect(mockPage.setDefaultNavigationTimeout).toHaveBeenCalledWith(60000);
      expect(mockPage.setDefaultTimeout).toHaveBeenCalledWith(5000);
    });

    it('shares live page timeouts across wrappers without overwriting them on attach', () => {
      const first = new Tab(mockContext, mockPage, onPageClose);
      first.setDefaultTimeout(65000);
      mockPage.setDefaultNavigationTimeout.mockClear();
      mockPage.setDefaultTimeout.mockClear();

      const otherContext = new Proxy(mockContext, {});
      const second = new Tab(otherContext, mockPage, onPageClose);
      expect(mockPage.setDefaultNavigationTimeout).not.toHaveBeenCalled();
      expect(mockPage.setDefaultTimeout).not.toHaveBeenCalled();
      expect(second.operationTimeout()).toBe(65000);

      second.setDefaultTimeout(0);
      expect(first.operationTimeout()).toBe(5000);
      expect(second.operationTimeout()).toBe(5000);

      first.setDefaultTimeout(45000);
      expect(first.operationTimeout()).toBe(45000);
      expect(second.operationTimeout()).toBe(45000);
    });

    it('reports one-based console source lines', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.emit('console', {
        type: () => 'log',
        text: () => 'Test message',
        location: () => ({ url: 'test.js', lineNumber: 0 }),
      });
      expect(tab.consoleMessages()[0].toString()).toBe('[LOG] Test message @ test.js:1');
    });

    it('should listen to page error events', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const error = new Error('Test error');
      mockPage.emit('pageerror', error);
      expect(tab.consoleMessages()).toHaveLength(1);
    });
  });

  describe('modalStates', () => {
    it('should return empty array initially', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      expect(tab.modalStates()).toEqual([]);
    });

    it('should add modal state', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const modalState = {
        type: 'dialog' as const,
        description: 'Test dialog',
        dialog: {} as any,
      };
      tab.setModalState(modalState);
      expect(tab.modalStates()).toContain(modalState);
    });

    it('should clear modal state', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const modalState = {
        type: 'dialog' as const,
        description: 'Test dialog',
        dialog: {} as any,
      };
      tab.setModalState(modalState);
      tab.clearModalState(modalState);
      expect(tab.modalStates()).toEqual([]);
    });
  });

  describe('out-of-band dialog close', () => {
    const makeDialog = (message = 'Hello') => ({
      type: () => 'alert',
      message: () => message,
    }) as any;

    it('sets a dialog modal state when a dialog opens', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.emit('dialog', makeDialog());
      expect(tab.modalStates()).toHaveLength(1);
      expect(tab.modalStates()[0].type).toBe('dialog');
    });

    it('clears the dialog modal state when the dialog closes out of band', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const dialog = makeDialog();
      mockPage.emit('dialog', dialog);
      expect(tab.modalStates()).toHaveLength(1);

      mockPage.emit('dialogclosed', dialog);
      expect(tab.modalStates()).toEqual([]);
    });

    it('unblocks snapshots after the dialog closes out of band', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const dialog = makeDialog();
      mockPage.emit('dialog', dialog);

      const blocked = await tab.captureSnapshot();
      expect(blocked.ariaSnapshot).toBe('');
      expect(blocked.modalStates).toHaveLength(1);

      mockPage.emit('dialogclosed', dialog);

      const unblocked = await tab.captureSnapshot();
      expect(unblocked.ariaSnapshot).toBe('button "Submit" [ref=1]');
      expect(unblocked.modalStates).toEqual([]);
    });

    it('only clears the state of the dialog that actually closed', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const first = makeDialog('first');
      const second = makeDialog('second');
      mockPage.emit('dialog', first);
      mockPage.emit('dialog', second);
      expect(tab.modalStates()).toHaveLength(2);

      mockPage.emit('dialogclosed', first);
      expect(tab.modalStates()).toHaveLength(1);
      expect(tab.modalStates()[0].description).toContain('second');
    });

    it('ignores a close event for a dialog it never tracked', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const tracked = makeDialog();
      mockPage.emit('dialog', tracked);

      mockPage.emit('dialogclosed', makeDialog('untracked'));
      expect(tab.modalStates()).toHaveLength(1);
    });

    it('leaves non-dialog modal states alone', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.emit('filechooser', {});
      const dialog = makeDialog();
      mockPage.emit('dialog', dialog);

      mockPage.emit('dialogclosed', dialog);
      expect(tab.modalStates()).toHaveLength(1);
      expect(tab.modalStates()[0].type).toBe('fileChooser');
    });

    it('is a no-op when no modal states exist', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      expect(() => mockPage.emit('dialogclosed', makeDialog())).not.toThrow();
      expect(tab.modalStates()).toEqual([]);
    });

    it('stops listening after dispose', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const dialog = makeDialog();
      mockPage.emit('dialog', dialog);
      expect(mockPage.listenerCount('dialogclosed')).toBe(1);

      tab.dispose();
      expect(mockPage.listenerCount('dialogclosed')).toBe(0);

      mockPage.emit('dialogclosed', dialog);
      expect(tab.modalStates()).toHaveLength(1);
    });
  });

  describe('isCurrentTab', () => {
    it('should return true when tab is current', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockContext.currentTab = vi.fn().mockReturnValue(tab);
      expect(tab.isCurrentTab()).toBe(true);
    });

    it('should return false when tab is not current', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const otherTab = {} as any;
      mockContext.currentTab = vi.fn().mockReturnValue(otherTab);
      expect(tab.isCurrentTab()).toBe(false);
    });
  });

  describe('updateTitle', () => {
    it('stops waiting when the page title never resolves', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      mockPage.title = vi.fn().mockReturnValue(new Promise(() => {}));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const updatePromise = tab.updateTitle();
      await vi.advanceTimersByTimeAsync(25);

      await expect(updatePromise).resolves.toBeUndefined();
      expect(tab.lastTitle()).toBe('about:blank');
    });

    it('caps unresponsive title refreshes at five seconds', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 30_000;
      mockPage.title = vi.fn().mockReturnValue(new Promise(() => {}));
      const tab = new Tab(mockContext, mockPage, onPageClose);
      let finished = false;

      const updatePromise = tab.updateTitle().then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(finished).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toBe(true);
      await updatePromise;
      expect(tab.lastTitle()).toBe('about:blank');
    });

    it('uses the runtime default timeout when it changes after tab creation', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      mockPage.title = vi.fn().mockReturnValue(new Promise(() => {}));
      const tab = new Tab(mockContext, mockPage, onPageClose);
      let finished = false;

      tab.setDefaultTimeout(75);
      const updatePromise = tab.updateTitle().then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(25);

      expect(finished).toBe(false);

      await vi.advanceTimersByTimeAsync(50);
      await updatePromise;

      expect(finished).toBe(true);
      expect(tab.operationTimeout()).toBe(75);
      expect(mockPage.setDefaultTimeout).toHaveBeenLastCalledWith(75);
    });
  });

  describe('goBackReturningOnDialog', () => {
    it('returns a dialog without waiting for the navigation and attaches its late errors only to the original document', async () => {
      await fc.assert(fc.asyncProperty(fc.string(), fc.boolean(), fc.array(fc.boolean(), { maxLength: 8 }), async (message, back, navigations) => {
        const pending = Promise.withResolvers<null>();
        mockPage.goBack = vi.fn(() => pending.promise);
        mockPage.goto = vi.fn(() => pending.promise);
        const tab = new Tab(mockContext, mockPage, onPageClose);
        try {
          const running = back ? tab.goBackReturningOnDialog({ waitUntil: 'commit' }) : tab.navigate('https://example.com/', { returnOnDialog: true });
          const dialog = { type: () => back ? 'beforeunload' : 'alert', message: () => message };
          mockPage.emit('dialog', dialog);
          await running;
          expect(tab.modalStates()).toEqual([expect.objectContaining({ type: 'dialog', dialog })]);
          mockPage.emit('dialogclosed', { ...dialog });
          expect(tab.modalStates()).toHaveLength(1);
          mockPage.emit('dialogclosed', dialog);
          for (const main of navigations)
            mockPage.emit('framenavigated', { parentFrame: () => main ? null : {} });
          pending.reject(new Error('navigation interrupted'));
          await new Promise(resolve => setImmediate(resolve));
          expect(tab.modalStates()).toEqual([]);
          const errors = tab.consoleMessages().map(m => m.text);
          expect(errors).toEqual(navigations.includes(true) ? [] : [expect.stringContaining('navigation interrupted')]);
          expect(tab.listenerCount('modalState')).toBe(0);
        } finally {
          pending.resolve(null);
          tab.dispose();
        }
      }), { numRuns: 32 });
    });

    it.each(['unchanged', 'subframe', 'main frame'])('handles a delayed failure after a dialog with %s navigation', async frame => {
      const pending = Promise.withResolvers<null>();
      mockPage.goBack.mockReturnValue(pending.promise);
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const navigation = tab.goBackReturningOnDialog({ waitUntil: 'commit' });
      const dialog = { type: () => 'beforeunload', message: () => '' };
      mockPage.emit('dialog', dialog);

      expect(await navigation).toEqual([expect.objectContaining({ type: 'dialog', dialog })]);
      mockPage.emit('dialogclosed', dialog);
      if (frame !== 'unchanged')
        mockPage.emit('framenavigated', { parentFrame: () => frame === 'subframe' ? {} : null });
      pending.reject(new Error('page.goBack: Target page has been closed'));
      await new Promise(resolve => setImmediate(resolve));

      if (frame === 'main frame') {
        expect(tab.consoleMessages()).toEqual([]);
      } else {
        expect(tab.consoleMessages()).toHaveLength(1);
        expect(tab.consoleMessages()[0].toString()).toBe('Error: Navigation failed after dialog interruption: page.goBack: Target page has been closed');
      }
      expect(tab.listenerCount('modalState')).toBe(0);
    });

    it('propagates a navigation failure before any dialog opens', async () => {
      mockPage.goBack.mockRejectedValue(new Error('page.goBack: net::ERR_FAILED'));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      await expect(tab.goBackReturningOnDialog()).rejects.toThrow('page.goBack: net::ERR_FAILED');
      expect(tab.consoleMessages()).toEqual([]);
      expect(tab.listenerCount('modalState')).toBe(0);
    });

    it.each([false, true])('keeps replay code consistent with a dialog closed out of band: %s', async closed => {
      const pending = Promise.withResolvers<null>();
      mockPage.goBack.mockReturnValue(pending.promise);
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockContext.currentTabOrDie = () => tab;
      const response = new Response(mockContext, 'browser_navigate_back', {});
      const backTool = navigateTools.find(tool => tool.schema.name === 'browser_navigate_back')!;
      const dialog = { type: () => 'beforeunload', message: () => '' };
      const goBack = tab.goBackReturningOnDialog.bind(tab);
      vi.spyOn(tab, 'goBackReturningOnDialog').mockImplementation(async options => {
        const states = await goBack(options);
        if (closed)
          mockPage.emit('dialogclosed', dialog);
        return states;
      });

      try {
        const navigation = backTool.handle(mockContext, {}, response);
        mockPage.emit('dialog', dialog);
        await navigation;

        expect(response.code()).toBe(closed ? 'await page.goBack();' : '');
        expect((await tab.captureSnapshot()).modalStates).toHaveLength(closed ? 0 : 1);
      } finally {
        pending.resolve(null);
        tab.dispose();
      }
    });
  });

  describe('navigate', () => {
    it('rejects an existing modal without clearing collected artifacts or navigating', async () => {
      mockPage.goto = vi.fn();
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.emit('pageerror', new Error('Previous page error'));
      mockPage.emit('dialog', { type: () => 'alert', message: () => 'Already open' });

      await expect(tab.navigate('https://example.com/other', { returnOnDialog: true })).rejects.toThrow('Cannot navigate while a modal state is present');
      expect(mockPage.goto).not.toHaveBeenCalled();
      expect(tab.consoleMessages()[0].text).toBe('Previous page error');
      expect(tab.modalStates()).toHaveLength(1);
    });

    it.each(['alert', 'confirm', 'prompt'])('returns an unresolved load-time %s without handling it', async type => {
      let finishNavigation!: () => void;
      mockPage.goto = vi.fn().mockReturnValue(new Promise<void>(resolve => { finishNavigation = resolve; }));
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const dialog = { type: () => type, message: () => 'During load', accept: vi.fn(), dismiss: vi.fn() };
      let returned = false;
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true }).then(() => { returned = true; });

      try {
        mockPage.emit('dialog', dialog);
        await vi.waitFor(() => expect(returned).toBe(true));
        expect(tab.modalStates()).toEqual([expect.objectContaining({ type: 'dialog', dialog })]);
        expect(dialog.accept).not.toHaveBeenCalled();
        expect(dialog.dismiss).not.toHaveBeenCalled();
        expect(mockPage.listenerCount('download')).toBe(2);
        expect(tab.listenerCount('modalState')).toBe(0);
      } finally {
        finishNavigation();
        await navigation;
      }
      await vi.waitFor(() => expect(mockPage.listenerCount('download')).toBe(1));
    });

    it('also returns a dialog opened while waiting for the load event', async () => {
      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      let finishLoad!: () => void;
      mockPage.waitForLoadState = vi.fn(() => {
        mockPage.emit('dialog', { type: () => 'alert', message: () => 'After DOMContentLoaded' });
        return new Promise<void>(resolve => { finishLoad = resolve; });
      });
      const tab = new Tab(mockContext, mockPage, onPageClose);
      let returned = false;
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true }).then(() => { returned = true; });

      try {
        await vi.waitFor(() => expect(returned).toBe(true));
        expect(tab.modalStates()).toHaveLength(1);
        expect(mockPage.listenerCount('download')).toBe(1);
        expect(tab.listenerCount('modalState')).toBe(0);
      } finally {
        finishLoad();
        await navigation;
      }
    });

    it('observes a navigation rejection after returning a dialog', async () => {
      let failNavigation!: (error: Error) => void;
      mockPage.goto = vi.fn().mockReturnValue(new Promise((_, reject) => { failNavigation = reject; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true });
      mockPage.emit('dialog', { type: () => 'alert', message: () => 'Still open' });

      await navigation;
      failNavigation(new Error('page.goto: Target page has been closed'));
      await new Promise(resolve => setImmediate(resolve));
      expect(tab.consoleMessages()[0].text).toContain('Navigation failed after dialog interruption: page.goto: Target page has been closed');
      // browser_console_messages prints toString(): no stack into this server's own files.
      expect(tab.consoleMessages()[0].toString()).toBe(`Error: ${tab.consoleMessages()[0].text}`);
      expect(tab.listenerCount('modalState')).toBe(0);
      expect(mockPage.listenerCount('download')).toBe(1);
    });

    it('does not attribute a late navigation error to a newer document', async () => {
      let failNavigation!: (error: Error) => void;
      mockPage.goto = vi.fn().mockReturnValue(new Promise((_, reject) => { failNavigation = reject; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true });
      mockPage.emit('dialog', { type: () => 'alert', message: () => 'Still open' });

      await navigation;
      mockPage.emit('framenavigated', { parentFrame: () => null });
      failNavigation(new Error('old navigation aborted'));
      await new Promise(resolve => setImmediate(resolve));
      expect(tab.consoleMessages()).toEqual([]);
      expect(mockPage.listenerCount('download')).toBe(1);
    });

    it('keeps download handling active after returning a dialog', async () => {
      vi.useFakeTimers();
      let failNavigation!: (error: Error) => void;
      mockPage.goto = vi.fn().mockReturnValue(new Promise((_, reject) => { failNavigation = reject; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true });
      mockPage.emit('dialog', { type: () => 'confirm', message: () => 'Download?' });
      await navigation;
      tab.clearModalState(tab.modalStates()[0]);

      failNavigation(new Error('Download is starting'));
      await vi.advanceTimersByTimeAsync(0);
      const download = { suggestedFilename: () => 'report.txt', saveAs: vi.fn().mockResolvedValue(undefined) };
      mockPage.emit('download', download);
      await vi.advanceTimersByTimeAsync(6000);
      expect(download.saveAs).toHaveBeenCalledWith('/tmp/download');
      expect(tab.consoleMessages()).toEqual([]);
      expect(mockPage.listenerCount('download')).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not wait for a download after an unrelated aborted navigation', async () => {
      mockPage.goto = vi.fn().mockRejectedValue(new Error('page.goto: net::ERR_ABORTED'));
      mockPage.waitForEvent = vi.fn().mockReturnValue(new Promise(() => {}));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      await expect(tab.navigate('chrome://crash', { returnOnDialog: true })).rejects.toThrow('net::ERR_ABORTED');
      expect(tab.listenerCount('modalState')).toBe(0);
      expect(mockPage.listenerCount('download')).toBe(1);
    });

    it('distinguishes a real download from navigation failure and removes temporary download listeners on every outcome', async () => {
      vi.useFakeTimers();
      await fc.assert(fc.asyncProperty(fc.constantFrom('document', 'download', 'abort', 'missing'), fc.nat(25), async (kind, delay) => {
        const tab = new Tab(mockContext, mockPage, onPageClose);
        tab.setDefaultTimeout(50);
        const download = { suggestedFilename: () => 'f.txt', saveAs: vi.fn(async () => {}) };
        mockPage.goto = vi.fn(async () => {
          if (kind === 'document')
            return;
          if (kind === 'download')
            setTimeout(() => mockPage.emit('download', download), delay);
          throw new Error(kind === 'abort' ? 'net::ERR_ABORTED' : 'Download is starting');
        });
        mockPage.waitForLoadState = vi.fn(async () => {});
        try {
          const outcome = tab.navigate('https://example.com/path').catch((error: Error) => error.message);
          await vi.advanceTimersByTimeAsync(550 + delay);
          expect(await outcome).toBe(({ document: 'document', download: 'download', abort: 'net::ERR_ABORTED', missing: 'Download is starting' })[kind]);
          expect(download.saveAs).toHaveBeenCalledTimes(kind === 'download' ? 1 : 0);
          expect(mockPage.waitForLoadState).toHaveBeenCalledTimes(kind === 'document' ? 1 : 0);
          expect(mockPage.listenerCount('download')).toBe(1);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          tab.dispose();
        }
      }), { numRuns: 16 });
    });

    it('waits for an explicitly reported download', async () => {
      const download = {
        suggestedFilename: vi.fn().mockReturnValue('download.txt'),
        saveAs: vi.fn().mockResolvedValue(undefined),
      };
      mockPage.goto = vi.fn(async () => {
        mockPage.emit('download', download);
        throw new Error('Download is starting');
      });
      const tab = new Tab(mockContext, mockPage, onPageClose);

      await expect(tab.navigate('https://example.com/download', { returnOnDialog: true })).resolves.toBeUndefined();
      expect(download.saveAs).toHaveBeenCalledWith('/tmp/download');
      expect(mockPage.listenerCount('download')).toBe(1);
    });

    it('rethrows when an explicitly reported download never arrives', async () => {
      vi.useFakeTimers();
      mockPage.goto = vi.fn().mockRejectedValue(new Error('Download is starting'));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const result = expect(tab.navigate('https://example.com/download', { returnOnDialog: true })).rejects.toThrow('Download is starting');
      await vi.advanceTimersByTimeAsync(6000);
      await result;
      expect(mockPage.listenerCount('download')).toBe(1);
    });
  });

  describe('downloads', () => {
    function makeDownload(suggested: string) {
      return {
        suggestedFilename: vi.fn().mockReturnValue(suggested),
        saveAs: vi.fn().mockResolvedValue(undefined),
      };
    }

    beforeEach(() => {
      // Echo the requested file name back as the full path, like the real
      // outputFile() does, so the assertions can see what would be written.
      (mockContext.outputFile as any).mockImplementation(async (name: string) => `/tmp/out/${name}`);
    });

    it('tracks every concurrent save through completion with distinct byte-bounded names and honest failure state', async () => {
      const suggested = fc.tuple(fc.constantFrom('report', '€', '𐀀'), fc.integer({ min: 1, max: 280 }), fc.constantFrom('', '.pdf', '.txt  ', '.'));
      await fc.assert(fc.asyncProperty(suggested, fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }), async ([base, repeats, extension], failures) => {
        const tab = new Tab(mockContext, mockPage, onPageClose);
        vi.mocked(mockContext.trackPendingDownload).mockClear();
        const filename = base.repeat(repeats) + extension;
        const downloads = failures.map(fail => {
          const download = makeDownload(filename);
          if (fail)
            download.saveAs.mockRejectedValue(new Error('disk full'));
          mockPage.emit('download', download);
          return download;
        });
        try {
          const saves = vi.mocked(mockContext.trackPendingDownload).mock.calls.map(([promise]) => promise);
          const results = await Promise.allSettled(saves);
          expect(results.map(r => r.status)).toEqual(failures.map(f => f ? 'rejected' : 'fulfilled'));
          const names = downloads.map(d => path.basename(d.saveAs.mock.calls[0][0]));
          expect(new Set(names).size).toBe(names.length);
          for (const name of names) {
            expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
            expect(name).not.toMatch(/[. ]$/);
            expect(name.endsWith(extension.trimEnd().replace(/^\.$/, ''))).toBe(true);
            expect(name.isWellFormed()).toBe(true);
          }
          const snapshot = await tab.captureSnapshot();
          expect(snapshot.downloads.map(d => [d.finished, d.error])).toEqual(failures.map(f => [!f, f ? 'disk full' : undefined]));
        } finally {
          tab.dispose();
        }
      }), { numRuns: 32 });
    });

    it('retains a failed save without advertising it as pending or completed', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const download = makeDownload('report.txt');
      download.saveAs.mockRejectedValue(new Error('disk full'));
      mockPage.emit('download', download);
      const tracked = vi.mocked(mockContext.trackPendingDownload).mock.calls[0][0];
      await expect(tracked).rejects.toThrow('disk full');
      const snapshot = await tab.captureSnapshot();
      expect(snapshot.downloads).toEqual([expect.objectContaining({ finished: false, error: 'disk full' })]);
    });

    it('saves two downloads suggesting the same name to distinct files, keeping the name recognizable', async () => {
      // Sessions share one output directory; saving under the suggested name
      // alone let two concurrent "report.pdf" downloads overwrite each other.
      new Tab(mockContext, mockPage, onPageClose);
      const first = makeDownload('report.pdf');
      const second = makeDownload('report.pdf');
      mockPage.emit('download', first);
      mockPage.emit('download', second);
      await vi.waitFor(() => {
        expect(first.saveAs).toHaveBeenCalledTimes(1);
        expect(second.saveAs).toHaveBeenCalledTimes(1);
      });

      const firstPath = first.saveAs.mock.calls[0][0] as string;
      const secondPath = second.saveAs.mock.calls[0][0] as string;
      expect(firstPath).not.toBe(secondPath);
      // The suggested name stays the recognizable part, extension preserved.
      expect(path.basename(firstPath)).toMatch(/^report-.+\.pdf$/);
      expect(path.basename(secondPath)).toMatch(/^report-.+\.pdf$/);
    });

    it('suffixes an extensionless download name at the end', async () => {
      new Tab(mockContext, mockPage, onPageClose);
      const download = makeDownload('LICENSE');
      mockPage.emit('download', download);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledTimes(1));
      expect(path.basename(download.saveAs.mock.calls[0][0] as string)).toMatch(/^LICENSE-.+$/);
    });

    it('falls back to a generic name when the page suggests none', async () => {
      new Tab(mockContext, mockPage, onPageClose);
      const download = makeDownload('');
      mockPage.emit('download', download);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledTimes(1));
      expect(path.basename(download.saveAs.mock.calls[0][0] as string)).toMatch(/^download-.+$/);
    });

    it.each([
      ['report.', /^report-.+$/],
      ['report.txt ', /^report-.+\.txt$/],
    ])('normalizes a generated download name ending in a dot or space: %s', async (suggested, expected) => {
      new Tab(mockContext, mockPage, onPageClose);
      const download = makeDownload(suggested);
      mockPage.emit('download', download);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledTimes(1));
      const savedName = path.basename(download.saveAs.mock.calls[0][0]);
      expect(savedName).toMatch(expected);
      expect(savedName).not.toMatch(/[. ]$/);
    });

    it('keeps a long suggested name within the 255-byte filename limit', async () => {
      // A long but valid Content-Disposition name plus the uniqueness suffix
      // used to exceed the filesystem's 255-byte component cap and fail
      // saveAs() with ENAMETOOLONG.
      new Tab(mockContext, mockPage, onPageClose);
      const download = makeDownload('a'.repeat(300) + '.pdf');
      mockPage.emit('download', download);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledTimes(1));

      const name = path.basename(download.saveAs.mock.calls[0][0] as string);
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255);
      // Extension and uniqueness token survive the truncation.
      expect(name).toMatch(/^a+-[0-9TZ.-]+-[0-9a-f]{8}\.pdf$/);
    });

    it('truncates multibyte names by whole code points, not mid-sequence', async () => {
      new Tab(mockContext, mockPage, onPageClose);
      // 120 x 3-byte code points = 360 bytes before the suffix.
      const download = makeDownload('€'.repeat(120) + '.bin');
      mockPage.emit('download', download);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledTimes(1));

      const name = path.basename(download.saveAs.mock.calls[0][0] as string);
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255);
      // Only whole euro signs remain in the base — a split UTF-8 sequence
      // would leave a lone surrogate/replacement character here.
      expect(name).toMatch(/^€+-[0-9TZ.-]+-[0-9a-f]{8}\.bin$/);
    });

    it('caps an extensionless long name too', async () => {
      new Tab(mockContext, mockPage, onPageClose);
      const download = makeDownload('b'.repeat(300));
      mockPage.emit('download', download);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledTimes(1));

      const name = path.basename(download.saveAs.mock.calls[0][0] as string);
      expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255);
      expect(name).toMatch(/^b+-[0-9TZ.-]+-[0-9a-f]{8}$/);
    });

    it('registers the in-flight save with the context so disposal can wait for it', async () => {
      // The save outlives the tool call; untracked, context disposal closed
      // the browser mid-stream and the reported file never materialized.
      new Tab(mockContext, mockPage, onPageClose);
      let finishSave = () => {};
      const download = {
        suggestedFilename: vi.fn().mockReturnValue('report.pdf'),
        saveAs: vi.fn().mockReturnValue(new Promise<void>(resolve => finishSave = resolve)),
      };
      mockPage.emit('download', download);
      expect(mockContext.trackPendingDownload).toHaveBeenCalledTimes(1);

      const tracked = (mockContext.trackPendingDownload as any).mock.calls[0][0] as Promise<unknown>;
      let settled = false;
      void tracked.then(() => settled = true);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledTimes(1));
      expect(settled).toBe(false);
      finishSave();
      await tracked;
    });
  });

  describe('captureSnapshot', () => {
    it('should capture page snapshot', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const snapshot = await tab.captureSnapshot();
      expect(snapshot.url).toBe('https://example.com');
      expect(snapshot.title).toBe('Example Page');
      expect(snapshot.ariaSnapshot).toBe('button "Submit" [ref=1]');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes: undefined });
    });

    it('should include element boxes when requested', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);

      await tab.captureSnapshot(true);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes: true });
    });

    it('should include console messages in snapshot', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.emit('console', {
        type: () => 'log',
        text: () => 'Test message',
        location: () => ({ url: 'test.js', lineNumber: 1 }),
      });

      const snapshot = await tab.captureSnapshot();
      expect(snapshot.consoleMessages).toHaveLength(1);
    });

    it('should clear recent console messages after capture', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.emit('console', {
        type: () => 'log',
        text: () => 'Test message',
        location: () => ({ url: 'test.js', lineNumber: 1 }),
      });

      await tab.captureSnapshot();
      const snapshot2 = await tab.captureSnapshot();
      expect(snapshot2.consoleMessages).toHaveLength(0);
    });

    it('returns a best-effort snapshot when the page title never resolves', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      mockPage.title = vi.fn().mockReturnValue(new Promise(() => {}));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const snapshotPromise = tab.captureSnapshot();
      await vi.advanceTimersByTimeAsync(25);
      const snapshot = await snapshotPromise;

      expect(snapshot.url).toBe('https://example.com');
      expect(snapshot.title).toBe('about:blank');
      expect(snapshot.ariaSnapshot).toBe('button "Submit" [ref=1]');
    });

    it('returns a best-effort snapshot when the accessibility snapshot never resolves', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      mockPage.ariaSnapshot = vi.fn().mockReturnValue(new Promise(() => {}));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const snapshotPromise = tab.captureSnapshot();
      await vi.advanceTimersByTimeAsync(25);
      const snapshot = await snapshotPromise;

      expect(snapshot.url).toBe('https://example.com');
      expect(snapshot.title).toBe('Example Page');
      expect(snapshot.ariaSnapshot).toContain('Page snapshot unavailable');
      expect(snapshot.ariaSnapshot).toContain('capturing page accessibility snapshot');
    });

    it('never publishes or caches an earlier document when snapshot completions race main-frame navigation and timeouts', async () => {
      vi.useFakeTimers();
      await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 8 }), fc.nat(99), fc.boolean(), async (count, rotate, timeout) => {
        const tab = new Tab(mockContext, mockPage, onPageClose);
        tab.setDefaultTimeout(40);
        const resolvers = Array.from({ length: count }, () => Promise.withResolvers<string>());
        const snapshots = resolvers.map((_, i) => 'button "page ' + i + '" [ref=e' + i + ']');
        mockPage.ariaSnapshot = vi.fn();
        const pending = resolvers.map(({ promise }) => {
          mockPage.ariaSnapshot.mockReturnValueOnce(promise);
          mockPage.emit('framenavigated', { parentFrame: () => null });
          return tab.captureSnapshot();
        });
        try {
          for (let i = 0; i < count; i++) {
            const id = (i + rotate) % count;
            if (id === count - 1 || !timeout)
              resolvers[id].resolve(snapshots[id]);
          }
          await vi.advanceTimersByTimeAsync(40);
          const results = await Promise.all(pending);
          expect(results.at(-1)?.ariaSnapshot).toBe(snapshots.at(-1));
          for (const result of results.slice(0, -1))
            expect(result.ariaSnapshot).toContain('Page snapshot unavailable');
          for (const [i, deferred] of resolvers.entries())
            deferred.resolve(snapshots[i]);
          await Promise.resolve();
          locatorSnapshot = snapshots[count - 1];
          mockPage.ariaSnapshot.mockClear();
          await tab.refLocator({ element: 'current page', ref: 'e' + (count - 1) });
          expect(mockPage.ariaSnapshot).not.toHaveBeenCalled();
        } finally {
          tab.dispose();
        }
      }), { numRuns: 20 });
    });

    it('does not cache an accessibility snapshot that resolves after its timeout', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      let resolveSnapshot!: (snapshot: string) => void;
      mockPage.ariaSnapshot = vi.fn().mockReturnValue(new Promise(resolve => { resolveSnapshot = resolve; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const snapshotPromise = tab.captureSnapshot();
      await vi.advanceTimersByTimeAsync(25);
      await snapshotPromise;
      resolveSnapshot('button "Submit" [ref=1]');
      await Promise.resolve();

      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Other" [ref=2]');
      await expect(
          tab.refLocators([{ element: 'Submit', ref: '1' }])
      ).rejects.toThrow('Ref 1 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('does not return an accessibility snapshot captured before navigation', async () => {
      let resolveSnapshot!: (snapshot: string) => void;
      mockPage.ariaSnapshot = vi.fn().mockReturnValue(new Promise(resolve => { resolveSnapshot = resolve; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const snapshotPromise = tab.captureSnapshot();
      mockPage.emit('framenavigated', { parentFrame: () => null });
      resolveSnapshot('button "Old page" [ref=1]');
      const snapshot = await snapshotPromise;

      expect(snapshot.ariaSnapshot).toContain('Page snapshot unavailable');
      expect(snapshot.ariaSnapshot).not.toContain('Old page');
    });

    it('does not invalidate a newer overlapping snapshot when an old capture resolves', async () => {
      let resolveOld!: (snapshot: string) => void;
      let resolveFresh!: (snapshot: string) => void;
      mockPage.ariaSnapshot = vi.fn()
          .mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
          .mockReturnValueOnce(new Promise(resolve => { resolveFresh = resolve; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const oldCapture = tab.captureSnapshot();
      mockPage.emit('framenavigated', { parentFrame: () => null });
      const freshCapture = tab.captureSnapshot();
      resolveFresh('button "Fresh page" [ref=2]');
      expect((await freshCapture).ariaSnapshot).toContain('Fresh page');
      resolveOld('button "Old page" [ref=1]');
      expect((await oldCapture).ariaSnapshot).toContain('Page snapshot unavailable');

      locatorSnapshot = 'button "Fresh page" [ref=2]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Other" [ref=3]');
      await tab.refLocators([{ element: 'Fresh page', ref: '2' }]);
      expect(mockPage.ariaSnapshot).not.toHaveBeenCalled();
    });

    it('does not invalidate a newer overlapping snapshot when an old capture times out', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      mockPage.ariaSnapshot = vi.fn()
          .mockReturnValueOnce(new Promise(() => {}))
          .mockResolvedValueOnce('button "Fresh page" [ref=2]');
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const oldCapture = tab.captureSnapshot();
      const freshCapture = tab.captureSnapshot();
      expect((await freshCapture).ariaSnapshot).toContain('Fresh page');
      await vi.advanceTimersByTimeAsync(25);
      expect((await oldCapture).ariaSnapshot).toContain('Page snapshot unavailable');

      locatorSnapshot = 'button "Fresh page" [ref=2]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Other" [ref=3]');
      await tab.refLocators([{ element: 'Fresh page', ref: '2' }]);
      expect(mockPage.ariaSnapshot).not.toHaveBeenCalled();
    });

    it('does not cache a snapshot completed after a modal interrupts capture', async () => {
      let resolveSnapshot!: (snapshot: string) => void;
      mockPage.ariaSnapshot = vi.fn().mockReturnValue(new Promise(resolve => { resolveSnapshot = resolve; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const pending = tab.captureSnapshot();
      const modal = { type: 'dialog', description: 'Dialog', dialog: {} } as any;
      tab.setModalState(modal);
      expect((await pending).ariaSnapshot).toBe('');
      tab.clearModalState(modal);
      resolveSnapshot('button "Unseen" [ref=2]');
      await Promise.resolve();

      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Current" [ref=3]');
      await expect(tab.refLocators([{ element: 'Unseen', ref: '2' }])).rejects.toThrow('Ref 2 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('caches overlapping snapshots in completion order', async () => {
      let resolveFirst!: (snapshot: string) => void;
      let resolveSecond!: (snapshot: string) => void;
      mockPage.ariaSnapshot = vi.fn()
          .mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
          .mockReturnValueOnce(new Promise(resolve => { resolveSecond = resolve; }));
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const first = tab.captureSnapshot();
      const second = tab.captureSnapshot();
      resolveSecond('button "B" [ref=2]');
      await second;
      resolveFirst('button "A" [ref=1]');
      await first;

      locatorSnapshot = 'button "A" [ref=1]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Other" [ref=3]');
      await tab.refLocators([{ element: 'A', ref: '1' }]);
      expect(mockPage.ariaSnapshot).not.toHaveBeenCalled();
    });

    it('keeps data URL payloads in captured accessibility snapshots for session logs', async () => {
      const payload = '<svg viewBox="0 0 10 10"><text>Hello</text></svg>';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue(`- link "Example" [ref=e1]:\n  - /url: data:image/svg+xml,${payload}`);
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const snapshot = await tab.captureSnapshot();

      expect(snapshot.ariaSnapshot).toContain(`data:image/svg+xml,${payload}`);
    });
  });

  describe('refLocator', () => {
    it('should get locator for ref', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      await tab.refLocator({ element: 'Submit button', ref: '1' });
      expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=1');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes: undefined });
    });

    it('should throw error if ref not found', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Other"');

      await expect(
          tab.refLocator({ element: 'Submit button', ref: '999' })
      ).rejects.toThrow('Ref 999 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes: undefined });
    });
  });

  describe('refLocators', () => {
    it('should get multiple locators', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1] button "Cancel" [ref=2]');

      const locators = await tab.refLocators([
        { element: 'Submit', ref: '1' },
        { element: 'Cancel', ref: '2' },
      ]);

      expect(locators).toHaveLength(2);
      expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=1');
      expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=2');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes: undefined });
    });

    it('resolves refs against the snapshot already returned to the caller', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1]');
      await tab.captureSnapshot();
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);

      await tab.refLocators([{ element: 'Submit', ref: '1' }]);

      // The ref came from that snapshot, so re-reading the page adds nothing.
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
      expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=1');
    });

    it('reuses refs from boxed snapshots without treating geometry as semantics', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue(`- 'button "Submit" [ref=1] [box=10,20,80,30]'`);
      locatorSnapshot = `- 'button "Submit" [ref=1]'`;
      await tab.captureSnapshot(true);

      await tab.refLocators([{ element: 'Submit', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('reuses a boxed ref whose YAML key has an inline value', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue(`- 'heading "Welcome" [ref=1] [box=10,20,80,30]': Label`);
      locatorSnapshot = `- 'heading "Welcome" [ref=1]': Label`;
      await tab.captureSnapshot(true);

      await tab.refLocators([{ element: 'Welcome', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('re-captures when a cached ref no longer resolves to an element', async () => {
      // The element was removed after the snapshot went out: the ref is still in
      // the cached text, but it matches nothing, and handing back that locator
      // would fail as an action timeout instead of a useful message.
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1]');
      await tab.captureSnapshot();
      locatorSnapshot = undefined;
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Other" [ref=2]');

      await expect(
          tab.refLocators([{ element: 'Submit', ref: '1' }])
      ).rejects.toThrow('Ref 1 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('re-captures when a cached ref has different accessible semantics', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      await tab.captureSnapshot();
      locatorSnapshot = 'button "Delete" [ref=2]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Delete" [ref=2]');

      await expect(
          tab.refLocators([{ element: 'Submit', ref: '1' }])
      ).rejects.toThrow('Ref 1 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('re-captures when the page navigates during cached ref validation', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      await tab.captureSnapshot();
      let resolveValidation!: (snapshot: string) => void;
      mockPage.locator = vi.fn().mockReturnValue({
        ariaSnapshot: vi.fn().mockReturnValue(new Promise(resolve => { resolveValidation = resolve; })),
        describe: vi.fn().mockReturnValue({}),
      });
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "New page" [ref=2]');

      const locators = tab.refLocators([{ element: 'Submit', ref: '1' }]);
      mockPage.emit('framenavigated', { parentFrame: () => null });
      resolveValidation('button "Submit" [ref=1]');

      await expect(locators).rejects.toThrow('Ref 1 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('does not accept a generated locator that only partially matches the old name', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Save" [ref=1]');
      await tab.captureSnapshot();
      locatorSnapshot = 'button "Save 2" [ref=2]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Save 2" [ref=2]');

      await expect(
          tab.refLocators([{ element: 'Save', ref: '1' }])
      ).rejects.toThrow('Ref 1 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('revalidates YAML-quoted snapshot entries without a full-page capture', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      locatorSnapshot = `- 'button "Warning: Delete" [ref=1]'`;
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue(`- 'button "Warning: Delete" [ref=1]'`);
      await tab.captureSnapshot();

      await tab.refLocators([{ element: 'Delete', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('accepts Playwright synthetic roles when the public ARIA role is empty', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      locatorSnapshot = 'generic [ref=1]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('generic [ref=1]');
      await tab.captureSnapshot();

      await tab.refLocators([{ element: 'Target', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('reuses a cached aria-hidden ref when validation carries the same marker', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      locatorSnapshot = 'generic [aria-hidden] [ref=1]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('generic [aria-hidden] [ref=1]');
      await tab.captureSnapshot();

      await tab.refLocators([{ element: 'Hidden subtree', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('reuses a cached ref whose long name is omitted from the snapshot', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      locatorSnapshot = 'button [ref=1]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button [ref=1]');
      await tab.captureSnapshot();

      await tab.refLocators([{ element: 'Long name', ref: '1' }]);
      await tab.refLocators([{ element: 'Long name', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('re-captures when an omitted long name changes the Playwright ref', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button [ref=1]');
      await tab.captureSnapshot();
      locatorSnapshot = 'button [ref=2]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button [ref=2]');

      await expect(
          tab.refLocators([{ element: 'Long name', ref: '1' }])
      ).rejects.toThrow('Ref 1 not found');
    });

    it('re-reads the page for a ref the last snapshot does not hold', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1]');
      await tab.captureSnapshot();
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1] button "Added" [ref=2]');

      await tab.refLocators([{ element: 'Added', ref: '2' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes: undefined });
      expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=2');
    });

    it('stops trusting the cached snapshot once the tab navigates', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1]');
      await tab.captureSnapshot();
      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      await tab.navigate('https://example.com/next');

      await tab.refLocators([{ element: 'Submit', ref: '1' }]);

      // Two captures: the first one described a page that is gone.
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(2);
    });

    it('stops trusting the cached snapshot after any main-frame navigation', async () => {
      // goBack(), page.reload() and a page-driven location change never reach
      // Tab.navigate(), so the cache is keyed on the navigation event itself.
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1]');
      await tab.captureSnapshot();

      mockPage.emit('framenavigated', { parentFrame: () => null });
      await tab.refLocators([{ element: 'Submit', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(2);
    });

    it('keeps the cached snapshot when only a sub-frame navigates', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1]');
      await tab.captureSnapshot();

      mockPage.emit('framenavigated', { parentFrame: () => ({}) });
      await tab.refLocators([{ element: 'Submit', ref: '1' }]);

      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });
  });

  describe('consoleMessages', () => {
    it('should track console messages', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);

      mockPage.emit('console', {
        type: () => 'log',
        text: () => 'Message 1',
        location: () => ({ url: 'test.js', lineNumber: 1 }),
      });

      mockPage.emit('console', {
        type: () => 'error',
        text: () => 'Error message',
        location: () => ({ url: 'test.js', lineNumber: 2 }),
      });

      expect(tab.consoleMessages()).toHaveLength(2);
      expect(tab.consoleMessages()[0].type).toBe('log');
      expect(tab.consoleMessages()[1].type).toBe('error');
    });

    it('keeps the most recent 200 messages per page and between snapshots, counting the rest', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const emit = (index: number) => mockPage.emit('console', {
        type: () => 'log',
        text: () => `Message ${index}`,
        location: () => ({ url: 'test.js', lineNumber: 1 }),
      });
      for (let index = 0; index < 260; index++)
        emit(index);

      expect(tab.consoleMessages()).toHaveLength(200);
      expect(tab.consoleMessages()[0].text).toBe('Message 60');
      expect(tab.consoleMessages().at(-1)?.text).toBe('Message 259');
      expect(tab.omittedConsoleMessages()).toBe(60);

      const snapshot = await tab.captureSnapshot();
      expect(snapshot.consoleMessages).toHaveLength(200);
      expect(snapshot.consoleMessages[0].text).toBe('Message 60');
      expect(snapshot.omittedConsoleMessages).toBe(60);

      emit(260);
      const next = await tab.captureSnapshot();
      expect(next.consoleMessages.map(message => message.text)).toEqual(['Message 260']);
      expect(next.omittedConsoleMessages).toBe(0);
      expect(tab.omittedConsoleMessages()).toBe(61);

      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      await tab.navigate('https://example.com/new');
      expect(tab.consoleMessages()).toEqual([]);
      expect(tab.omittedConsoleMessages()).toBe(0);
    });

    it('keeps messages and the omitted count across navigations that are not explicit, like network requests', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      for (let index = 0; index < 201; index++)
        mockPage.emit('console', { type: () => 'log', text: () => `Page A ${index}`, location: () => ({ url: 'a.js', lineNumber: 1 }) });
      mockPage.emit('request', { url: () => 'https://example.com/a', isNavigationRequest: () => false });
      // A link click or back navigation commits a new main-frame document without tab.navigate().
      mockPage.emit('framenavigated', { parentFrame: () => null });
      mockPage.emit('console', { type: () => 'log', text: () => 'Page B', location: () => ({ url: 'b.js', lineNumber: 1 }) });

      expect(tab.consoleMessages()).toHaveLength(200);
      expect(tab.consoleMessages().at(-1)?.text).toBe('Page B');
      expect(tab.omittedConsoleMessages()).toBe(2);
      expect(tab.requests().size).toBe(1);
    });
  });

  it('pages stable request IDs across navigation, initial attachment, late responses and eviction gaps', async () => {
    const traffic = fc.array(fc.record({ size: fc.integer({ min: 1, max: 245 }), late: fc.boolean() }), { minLength: 2, maxLength: 5 });
    await fc.assert(fc.asyncProperty(traffic, fc.nat(600), fc.integer({ min: 1, max: 75 }), async (batches, cursor, limit) => {
      mockPage.goto = vi.fn().mockResolvedValue(null);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const requests = Array.from({ length: batches.reduce((n, batch) => n + batch.size, 0) }, () => ({ isNavigationRequest: () => false }));
      let previous: number[] = [];
      let offset = 0;
      try {
        for (const { size, late } of batches) {
          await tab.navigate('https://example.com/' + offset);
          const ids = Array.from({ length: size }, (_, i) => offset + i + 1);
          for (const id of ids) {
            const request = requests[id - 1];
            if (!late)
              mockPage.emit('request', request);
            mockPage.emit('response', { request: () => request });
          }
          mockPage.emit('response', { request: () => requests[0] });
          const current = ids.slice(-200);
          for (const all of [true, false]) {
            const retained = all ? [...previous, ...current] : current;
            const expected = retained.filter(id => id > cursor).slice(0, limit);
            const entries = [...tab.requests(all, cursor, limit)];
            expect(entries.map(([id]) => id)).toEqual(expected);
            for (const [id, request] of entries)
              expect(request).toBe(requests[id - 1]);
            const end = expected.at(-1) ?? cursor;
            const start = Math.max(cursor, all ? 0 : offset);
            expect(tab.omittedRequests(all, cursor, end)).toBe(Math.max(0, end - start - expected.length));
          }
          previous = [...previous, ...current].slice(-200);
          offset += size;
        }
      } finally {
        tab.dispose();
      }
      expect(tab.requests(true).size).toBe(0);
    }), { numRuns: 32, examples: [[[{ size: 3, late: true }, { size: 245, late: false }], 2, 3]] });
  });

  it('reports only new console messages since each snapshot but retains the full bounded explicit-navigation history', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 220 }), { minLength: 2, maxLength: 5 }), fc.nat(300), async (sizes, firstLine) => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      let lines: string[] = [];
      try {
        for (const size of sizes) {
          mockPage.emit('framenavigated', { parentFrame: () => null });
          const batch = Array.from({ length: size }, (_, i) => {
            const line = firstLine + lines.length + i;
            mockPage.emit('console', { type: () => 'log', text: () => 'message ' + line, location: () => ({ url: 'app.js', lineNumber: line }) });
            return '[LOG] message ' + line + ' @ app.js:' + (line + 1);
          });
          lines = lines.concat(batch);
          const snapshot = await tab.captureSnapshot();
          expect(snapshot.consoleMessages.map(String)).toEqual(batch.slice(-200));
          expect(snapshot.omittedConsoleMessages).toBe(Math.max(0, size - 200));
          expect(tab.consoleMessages().map(String)).toEqual(lines.slice(-200));
          expect(tab.omittedConsoleMessages()).toBe(Math.max(0, lines.length - 200));
        }
      } finally {
        tab.dispose();
      }
    }), { numRuns: 20, examples: [[[201, 1], 0]] });
  });

  it('uses the live shared timeout and never waits more than five seconds to refresh a title', async () => {
    vi.useFakeTimers();
    mockPage.title = vi.fn(() => new Promise(() => {}));
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 8000 }), async timeout => {
      const first = new Tab(mockContext, mockPage, onPageClose);
      first.setDefaultTimeout(timeout);
      const second = new Tab(mockContext, mockPage, onPageClose);
      try {
        const done = vi.fn();
        const limit = Math.min(timeout || 5000, 5000);
        const title = second.updateTitle().then(done);
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await title;
        expect(done).toHaveBeenCalledOnce();
        expect(second.lastTitle()).toBe('about:blank');
      } finally {
        first.dispose();
        second.dispose();
      }
    }), { numRuns: 20, examples: [[0], [6000]] });
  });

  it('does not reuse a cached ref when its descriptor or document changes', async () => {
    const descriptor = fc.record({
      role: fc.constantFrom('button', 'generic', 'link'),
      name: fc.constantFrom('', ' "Save"', ' "Warning: Save"'),
      hidden: fc.boolean(), quoted: fc.boolean(),
    });
    await fc.assert(fc.asyncProperty(descriptor, fc.nat(999), fc.boolean(), fc.boolean(), async (d, id, changed, navigate) => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const line = (ref: number) => {
        const entry = d.role + d.name + (d.hidden ? ' [aria-hidden]' : '') + ' [ref=e' + ref + ']';
        return d.quoted ? "- '" + entry + "'" : '- ' + entry;
      };
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue(line(id));
      try {
        await tab.captureSnapshot();
        if (navigate)
          mockPage.emit('framenavigated', { parentFrame: () => null });
        locatorSnapshot = line(changed ? id + 1 : id);
        mockPage.ariaSnapshot.mockResolvedValue(locatorSnapshot);
        const target = tab.refLocator({ element: 'target', ref: 'e' + id });
        if (changed)
          await expect(target).rejects.toThrow('not found');
        else
          await expect(target).resolves.toBeDefined();
        expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(navigate || changed ? 2 : 1);
      } finally {
        tab.dispose();
      }
    }));
  });
  describe('requests', () => {
    it('caps earlier-navigation requests at 200 without reusing evicted IDs', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      const requests = Array.from({ length: 201 }, (_, index) => ({ url: () => `https://example.com/${index}`, isNavigationRequest: () => false }));
      for (const request of requests)
        mockPage.emit('request', request);
      expect([...tab.requests().keys()]).toEqual(Array.from({ length: 200 }, (_, index) => index + 2));
      expect(tab.omittedRequests()).toBe(1);
      await tab.navigate('https://example.com/new');
      expect([...tab.requests(true).keys()]).toEqual(Array.from({ length: 200 }, (_, index) => index + 2));
      expect(tab.request(1)).toBeUndefined();
      expect(tab.request(2)).toBe(requests[1]);
      mockPage.emit('response', { request: () => requests[0] });
      expect(tab.requests(true).size).toBe(200);
      expect(tab.requests(true).has(1)).toBe(false);
      expect(tab.requests(true, 201).size).toBe(0);
      const response = { request: () => requests[200] };
      mockPage.emit('response', response);
      expect(tab.requests().size).toBe(0);
      expect(tab.requests(true).get(201)).toBe(requests[200]);
      mockPage.emit('request', { url: () => 'https://example.com/new' });
      expect([...tab.requests().keys()]).toEqual([202]);
      await tab.navigate('https://example.com/another');
      expect(tab.requests(true).size).toBe(200);
      expect(tab.requests(true).has(2)).toBe(false);
      expect(tab.requests(true).has(202)).toBe(true);
    });

    it('keeps the most recent 200 requests issued without navigation and keeps their IDs stable', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const requests = Array.from({ length: 260 }, (_, index) => ({ url: () => `https://example.com/${index}`, isNavigationRequest: () => false }));
      for (const request of requests)
        mockPage.emit('request', request);

      expect([...tab.requests().keys()]).toEqual(Array.from({ length: 200 }, (_, index) => index + 61));
      expect(tab.requests(true).size).toBe(200);
      expect(tab.omittedRequests()).toBe(60);
      expect(tab.omittedRequests(true)).toBe(60);
      expect(tab.request(60)).toBeUndefined();
      expect(tab.request(61)).toBe(requests[60]);
      // A late response for an evicted request does not bring it back.
      mockPage.emit('response', { request: () => requests[0], frame: () => 'main-frame' });
      expect(tab.request(1)).toBeUndefined();
      expect(tab.requests().size).toBe(200);
    });

    it('pages across eviction gaps with real retained entries and scopes omitted counts to the cursor', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      const prior = Array.from({ length: 3 }, (_, index) => ({ url: () => `https://example.com/prior-${index}`, isNavigationRequest: () => false }));
      for (const request of prior)
        mockPage.emit('request', request);
      await tab.navigate('https://example.com/after-prior');
      const current = Array.from({ length: 500 }, (_, index) => ({ url: () => `https://example.com/current-${index}`, isNavigationRequest: () => false }));
      for (const request of current)
        mockPage.emit('request', request);

      // Prior IDs 1..3 and current IDs 304..503 are retained; IDs 4..303 were evicted.
      expect(tab.requests(true).size).toBe(203);
      expect(tab.requests().size).toBe(200);
      expect([...tab.requests(false, 0, 2).keys()]).toEqual([304, 305]);
      expect([...tab.requests(false, 100, 2).keys()]).toEqual([304, 305]);
      expect([...tab.requests(true, 0, 2).keys()]).toEqual([1, 2]);
      const acrossGap = tab.requests(true, 2, 3);
      expect([...acrossGap.keys()]).toEqual([3, 304, 305]);
      expect(acrossGap.get(3)).toBe(prior[2]);
      expect(acrossGap.get(304)).toBe(current[300]);
      expect(acrossGap.get(305)).toBe(current[301]);
      expect([...tab.requests(true, 100, 2).keys()]).toEqual([304, 305]);
      expect(tab.requests(false, 503).size).toBe(0);
      expect(tab.requests(true, 503).size).toBe(0);

      expect(tab.omittedRequests(false)).toBe(300);
      expect(tab.omittedRequests(true)).toBe(300);
      expect(tab.omittedRequests(true, 0, 2)).toBe(0);
      expect(tab.omittedRequests(true, 2, 305)).toBe(300);
      expect(tab.omittedRequests(true, 100, 305)).toBe(203);
      expect(tab.omittedRequests(false, 303)).toBe(0);
      expect(tab.omittedRequests(false, 503)).toBe(0);
      expect(tab.omittedRequests(true, 503)).toBe(0);
    });

    it('reports only final main-document status despite late archived, redirected and iframe responses', async () => {
      const kinds = fc.array(fc.constantFrom('old', 'redirect', 'child', 'asset'), { minLength: 1, maxLength: 16 });
      await fc.assert(fc.asyncProperty(kinds, fc.integer({ min: 200, max: 599 }), fc.boolean(), async (late, status, evict) => {
        const tab = new Tab(mockContext, mockPage, onPageClose);
        mockPage.goto = vi.fn(async () => {});
        mockPage.waitForLoadState = vi.fn(async () => {});
        const old = { isNavigationRequest: () => true, redirectedTo: () => null };
        mockPage.emit('request', old);
        try {
          await tab.navigate('https://example.com/new');
          const current = { ...old };
          mockPage.emit('request', current);
          if (evict) {
            for (let i = 0; i < 201; i++)
              mockPage.emit('request', { isNavigationRequest: () => false });
          }
          const reply = (request: object, main: boolean, code: number) => mockPage.emit('response', {
            request: () => request, frame: () => main ? mockPage.mainFrame() : {}, status: () => code, statusText: () => String(code),
          });
          reply(current, true, status);
          for (const kind of late) {
            const request = kind === 'old' ? old : { isNavigationRequest: () => kind !== 'asset', redirectedTo: () => kind === 'redirect' ? {} : null };
            reply(request, kind !== 'child', 100);
          }
          expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status, statusText: String(status) });
          await tab.goBack({ waitUntil: 'commit' });
          expect((await tab.captureSnapshot()).mainDocumentStatus).toBeUndefined();
        } finally {
          tab.dispose();
        }
      }), { numRuns: 32 });
    });

    it('records the main document status even after its request left the bounded list', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      await tab.navigate('https://example.com/new');
      const documentRequest = { url: () => 'https://example.com/new', isNavigationRequest: () => true, redirectedTo: () => null };
      mockPage.emit('request', documentRequest);
      for (let index = 0; index < 200; index++)
        mockPage.emit('request', { url: () => `https://example.com/asset-${index}`, isNavigationRequest: () => false });
      expect(tab.request(1)).toBeUndefined();
      mockPage.emit('response', { request: () => documentRequest, frame: () => 'main-frame', status: () => 503, statusText: () => 'Service Unavailable' });
      expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status: 503, statusText: 'Service Unavailable' });
    });

    it('ignores retained late responses when updating the current document status', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      const old = { isNavigationRequest: () => true, redirectedTo: () => null };
      const current = { isNavigationRequest: () => true, redirectedTo: () => null };
      const currentResponse = {
        request: () => current,
        frame: () => mockPage.mainFrame(),
        status: () => 200,
        statusText: () => 'OK',
      };
      const lateResponse = {
        ...currentResponse,
        request: () => old,
        status: () => 500,
        statusText: () => 'Internal Server Error',
      };
      mockPage.emit('request', old);
      await tab.navigate('https://example.com/new');
      mockPage.emit('request', current);
      mockPage.emit('response', currentResponse);
      expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status: 200, statusText: 'OK' });
      mockPage.emit('response', lateResponse);
      expect(tab.request(1)).toBe(old);
      expect([...tab.requests().keys()]).toEqual([2]);
      expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status: 200, statusText: 'OK' });
    });

    it('keeps failed requests in history and archives even when navigation fails', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.goto = vi.fn().mockRejectedValue(new Error('net::ERR_CONNECTION_REFUSED'));
      const failed = { url: () => 'https://example.com/failed', failure: () => ({ errorText: 'net::ERR_FAILED' }) };
      mockPage.emit('request', failed);
      mockPage.emit('requestfailed', failed);
      await expect(tab.navigate('https://example.com/unreachable')).rejects.toThrow('ERR_CONNECTION_REFUSED');
      expect(tab.requests().size).toBe(0);
      expect(tab.requests(true).get(1)?.failure()).toEqual({ errorText: 'net::ERR_FAILED' });
    });

    it.each(['close', 'dispose'])('releases all request history on %s', async action => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      mockPage.goto = vi.fn().mockResolvedValue(undefined);
      mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
      const old = { url: () => 'https://example.com/old', isNavigationRequest: () => false };
      mockPage.emit('request', old);
      await tab.navigate('https://example.com/new');
      mockPage.emit('request', { url: () => 'https://example.com/new' });
      if (action === 'dispose') {
        tab.dispose();
      } else {
        mockPage.isClosed.mockReturnValue(true);
        mockPage.emit('close');
      }
      mockPage.emit('response', { request: () => old });
      mockPage.emit('response', { request: () => ({ isNavigationRequest: () => false }) });
      expect(tab.requests(true).size).toBe(0);
    });

    it('checks each open request a bounded number of times and forgets finished ones without a wait', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      let timingCalls = 0;
      const request = (responseEnd: number) => ({
        timing: () => {
          ++timingCalls;
          return { responseEnd };
        },
      });
      for (let i = 0; i < 2000; i++)
        mockPage.emit('request', request(-1));
      expect(timingCalls).toBeLessThan(8000);

      tab.hasOpenRequest();
      timingCalls = 0;
      for (let i = 0; i < 2000; i++)
        mockPage.emit('request', request(1));
      expect(timingCalls).toBeLessThan(8000);
      timingCalls = 0;
      expect(tab.hasOpenRequest()).toBe(true);
      expect(timingCalls).toBeLessThan(4100);
    });

    it('forgets each request as soon as it finishes or fails, without a later wait', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      let timingCalls = 0;
      const requests = Array.from({ length: 2000 }, () => ({
        timing: () => {
          ++timingCalls;
          return { responseEnd: -1 };
        },
        failure: () => null,
      }));
      for (const request of requests)
        mockPage.emit('request', request);
      requests.forEach((request, i) => mockPage.emit(i % 2 ? 'requestfinished' : 'requestfailed', request));
      timingCalls = 0;

      expect(tab.hasOpenRequest()).toBe(false);
      expect(timingCalls).toBe(0);
    });

    it.each(['close', 'dispose'])('removes its request settle listeners on %s', action => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      expect(mockPage.listenerCount('requestfinished') + mockPage.listenerCount('requestfailed')).toBe(2);
      if (action === 'dispose') {
        tab.dispose();
      } else {
        mockPage.isClosed.mockReturnValue(true);
        mockPage.emit('close');
      }
      expect(mockPage.listenerCount('requestfinished') + mockPage.listenerCount('requestfailed')).toBe(0);
    });

    it.each(['close', 'dispose'])('releases WebSockets that are still open on %s', action => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const socket = new EventEmitter();
      mockPage.emit('websocket', socket);
      expect(tab.hasOpenWebSocket()).toBe(true);
      if (action === 'dispose') {
        tab.dispose();
      } else {
        mockPage.isClosed.mockReturnValue(true);
        mockPage.emit('close');
      }
      expect(tab.hasOpenWebSocket()).toBe(false);
      expect(socket.listenerCount('close')).toBe(0);
    });

    it('retains responses for requests that started before the tab was attached', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const request = { isNavigationRequest: () => true, redirectedTo: () => null };
      const response = {
        request: () => request,
        frame: () => mockPage.mainFrame(),
        status: () => 402,
        statusText: () => 'Payment Required',
      };

      mockPage.emit('response', response);
      expect([...tab.requests().keys()]).toEqual([1]);
      expect(tab.request(1)).toBe(request);
      expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status: 402, statusText: 'Payment Required' });
      mockPage.emit('response', response);
      expect([...tab.requests(true).keys()]).toEqual([1]);
      expect(tab.requests().get(1)).toBe(request);
      mockPage.emit('request', { isNavigationRequest: () => false });
      expect([...tab.requests().keys()]).toEqual([1, 2]);
    });

    it('should track network requests', () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);

      const mockRequest = { url: () => 'https://api.example.com', isNavigationRequest: () => false } as any;
      const mockResponse = { status: () => 200, request: () => mockRequest } as any;

      mockPage.emit('request', mockRequest);
      mockPage.emit('response', mockResponse);

      expect(tab.requests().size).toBe(1);
      expect(tab.requests().get(1)).toBe(mockRequest);
    });

    it('tracks only the final main-document HTTP status', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const redirectedRequest = {
        isNavigationRequest: () => true,
        redirectedTo: () => ({}),
      } as any;
      const finalRequest = {
        isNavigationRequest: () => true,
        redirectedTo: () => null,
      } as any;

      mockPage.emit('request', redirectedRequest);
      mockPage.emit('request', finalRequest);
      mockPage.emit('response', {
        request: () => redirectedRequest,
        frame: () => mockPage.mainFrame(),
        status: () => 302,
        statusText: () => 'Found',
      });
      mockPage.emit('response', {
        request: () => finalRequest,
        frame: () => mockPage.mainFrame(),
        status: () => 402,
        statusText: () => 'Payment Required',
      });

      const snapshot = await tab.captureSnapshot();

      expect(snapshot.mainDocumentStatus).toEqual({ status: 402, statusText: 'Payment Required' });
    });

    it('clears main-document status before history navigation', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      const request = {
        isNavigationRequest: () => true,
        redirectedTo: () => null,
      } as any;

      mockPage.emit('request', request);
      mockPage.emit('response', {
        request: () => request,
        frame: () => mockPage.mainFrame(),
        status: () => 402,
        statusText: () => 'Payment Required',
      });
      expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status: 402, statusText: 'Payment Required' });

      await tab.goBack({ waitUntil: 'commit' });
      const snapshot = await tab.captureSnapshot();

      expect(mockPage.goBack).toHaveBeenCalledWith({ waitUntil: 'commit' });
      expect(snapshot.mainDocumentStatus).toBeUndefined();
    });
  });

  describe('waitForTimeout', () => {
    it('delegates to page.waitForTimeout when JavaScript is not blocked', async () => {
      const tab = new Tab(mockContext, mockPage, onPageClose);
      await tab.waitForTimeout(2750);
      expect(mockPage.waitForTimeout).toHaveBeenCalledWith(2750);
    });
  });
});

const hasBundledChromium = await chromium.launch({ headless: true, chromiumSandbox: false })
    .then(async browser => {
      await browser.close();
      return true;
    })
    .catch(() => false);

describe.skipIf(!hasBundledChromium)('Playwright AI snapshot compatibility', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, chromiumSandbox: false });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it('surfaces one aria-hidden boundary marker without invalidating its cached ref', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <h2>Visible heading</h2>
      <div aria-hidden="true">
        <h1>Hidden heading</h1>
        <p>Hidden content</p>
      </div>
    `);
    const context = {
      config: { timeouts: { navigationTimeout: 30000, defaultTimeout: 6000 } },
      tools: [],
    } as Context;
    expect(await page.locator('body').ariaSnapshot()).not.toContain('Hidden content');
    const snapshotSpy = vi.spyOn(page, 'ariaSnapshot');
    const tab = new Tab(context, page, () => {});

    try {
      const { ariaSnapshot } = await tab.captureSnapshot();
      const hiddenBoundary = ariaSnapshot.match(/generic \[aria-hidden\] \[ref=([^\]]+)\]/);

      expect(hiddenBoundary).not.toBeNull();
      expect(ariaSnapshot.match(/\[aria-hidden\]/g)).toHaveLength(1);

      const capturesBeforeValidation = snapshotSpy.mock.calls.length;
      await tab.refLocators([{ element: 'Hidden subtree', ref: hiddenBoundary![1] }]);
      expect(snapshotSpy).toHaveBeenCalledTimes(capturesBeforeValidation);
    } finally {
      await page.close();
    }
  });

  it('acts on a ref that only the earlier full snapshot showed after an incremental snapshot', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <button onclick="this.setAttribute('aria-expanded', 'true')">Menu</button>
      <ul>${Array.from({ length: 20 }, (_, index) => `<li><button onclick="this.setAttribute('aria-pressed', 'true')">Pick ${index}</button></li>`).join('')}</ul>
    `);
    const context = {
      config: { imageResponses: 'allow', timeouts: { navigationTimeout: 30000, defaultTimeout: 6000, settle: 0 } },
      tools: [],
      takeDownloadErrors: () => [],
    } as unknown as Context;
    const tab = new Tab(context, page, () => {});
    Object.assign(context, { currentTab: () => tab, currentTabOrDie: () => tab, tabs: () => [tab] });
    const baselines = new WeakMap<Tab, DeliveredSnapshot>();
    const click = snapshotTools.find(tool => tool.schema.name === 'browser_click')!;
    const respond = async (toolName: string, act?: (response: Response) => Promise<void>) => {
      const response = new Response(context, toolName, {});
      response.setSnapshotBaselines(baselines);
      response.setIncludeSnapshot();
      await act?.(response);
      await response.finish();
      return (response.serialize().content[0] as { text: string }).text;
    };
    const refFor = (text: string, name: string) => new RegExp(`button "${name}" \\[ref=([^\\]]+)\\]`).exec(text)![1];

    try {
      const full = await respond('browser_navigate');
      const pickRef = refFor(full, 'Pick 7');

      const menu = await respond('browser_click', response => click.handle(context, { element: 'Menu', ref: refFor(full, 'Menu') }, response));
      expect(menu).toContain('- Page Snapshot (incremental)');
      expect(menu).toMatch(/button "Menu" \[expanded\]/);
      expect(menu).not.toContain('Pick 7');

      const picked = await respond('browser_click', response => click.handle(context, { element: 'Pick 7', ref: pickRef }, response));
      expect(picked).toContain('- Page Snapshot (incremental)');
      expect(picked).toMatch(new RegExp(`button "Pick 7" .*\\[pressed\\] \\[ref=${pickRef}\\]`));
    } finally {
      await page.close();
    }
  });
});

describe('renderModalStates', () => {
  const dialogHandler = { schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' };
  const modalStates = [{ type: 'dialog' as const, description: 'Test dialog', dialog: {} as any }];

  it('should render empty modal states', () => {
    const mockContext = { modalStateTools: [], config: {} } as any;
    const result = renderModalStates(mockContext, []);
    const text = result.join('\n');
    expect(text).toContain('### Modal state');
    expect(text).toContain('There is no modal state present');
  });

  it('should render dialog modal state', () => {
    const mockContext = { modalStateTools: [dialogHandler], config: {} } as any;

    const result = renderModalStates(mockContext, modalStates);
    const text = result.join('\n');
    expect(text).toContain('Test dialog');
    expect(text).toContain('can be handled by the "browser_handle_dialog" tool');
  });

  it('should say so when the handler for a modal state is blocked', () => {
    // The handler is hidden from Context.tools but its metadata is kept, so the
    // guidance names it instead of rendering the "undefined" tool.
    const mockContext = { tools: [], modalStateTools: [dialogHandler], config: { blockedTools: ['browser_handle_dialog'] } } as any;

    const text = renderModalStates(mockContext, modalStates).join('\n');
    expect(text).toContain('[Test dialog]: would be handled by the "browser_handle_dialog" tool, but this server blocks it (blockedTools)');
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('can be handled by');
  });

  it('should not report an unrelated blocked tool as the handler', () => {
    const mockContext = { modalStateTools: [dialogHandler], config: { blockedTools: ['browser_file_upload'] } } as any;

    expect(renderModalStates(mockContext, modalStates).join('\n')).toContain('can be handled by the "browser_handle_dialog" tool');
  });
});
