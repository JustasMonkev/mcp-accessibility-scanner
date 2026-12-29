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
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { Tab, renderModalStates } from '@/browser/tab';
import { Context } from '@/browser/context';
import { resolveConfig } from '@/config';
import { EventEmitter } from 'events';
import navigateTools from '@/tools/session/common';
import { Response } from '@/response';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { toolByName } from '@tests/helpers/tool';

describe('Tab', () => {
  let mockContext: Context;
  let mockPage: any;
  let onPageClose: any;
  let locatorSnapshot: string | undefined;

  const makeTab = (context = mockContext) => new Tab(context, mockPage, onPageClose);
  const makeDialog = (message = 'Hello', type = 'alert') => ({
    type: () => type,
    message: () => message,
    accept: vi.fn(),
    dismiss: vi.fn(),
  }) as any;
  const makeDownload = (suggested: string) => ({
    suggestedFilename: vi.fn().mockReturnValue(suggested),
    saveAs: vi.fn().mockResolvedValue(undefined),
  });
  const emitMainNav = (url = mockPage.url(), newDocument = true) => {
    mockPage.url.mockReturnValue(url);
    mockPage.mainFrame()._eventEmitter.emit('navigated', { url, newDocument: newDocument ? {} : undefined });
    mockPage.emit('framenavigated', { parentFrame: () => null });
  };
  const navigationRequest = (url: string, status?: number, redirectedFrom?: { url(): string }) => ({
    url: () => url,
    isNavigationRequest: () => true,
    frame: () => mockPage.mainFrame(),
    failure: () => null,
    existingResponse: () => status === undefined ? null : { status: () => status, statusText: () => String(status) },
    redirectedFrom: () => redirectedFrom ?? null,
  });

  const emitResponse = (request: ReturnType<typeof navigationRequest>) => {
    mockPage.emit('response', { ...request.existingResponse(), request: () => request, frame: request.frame });
  };

  beforeEach(() => {
    mockPage = new EventEmitter();
    Object.assign(mockPage, {
      url: vi.fn().mockReturnValue('https://example.com'),
      title: vi.fn().mockResolvedValue('Example Page'),
      mainFrame: vi.fn().mockReturnValue({ _eventEmitter: new EventEmitter() }),
      isClosed: vi.fn().mockReturnValue(false),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      _wrapApiCall: vi.fn(async (callback: () => Promise<unknown>) => await callback()),
      setDefaultNavigationTimeout: vi.fn(),
      setDefaultTimeout: vi.fn(),
      goBack: vi.fn().mockResolvedValue(null),
      goto: vi.fn(async (url: string) => emitMainNav(url)),
      waitForLoadState: vi.fn().mockResolvedValue(undefined),
      ariaSnapshot: vi.fn().mockResolvedValue('button "Submit" [ref=1]'),
    });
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
      config: { timeouts: { navigationTimeout: 30000, defaultTimeout: 6000 } },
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

  describe('constructor and delegation', () => {
    it.each([
      { label: 'configured timeouts', timeouts: { navigationTimeout: 30000, defaultTimeout: 6000 }, nav: 30000, def: 6000 },
      { label: 'documented defaults when omitted', timeouts: {}, nav: 60000, def: 5000 },
    ])('applies $label', ({ timeouts, nav, def }) => {
      makeTab({ ...mockContext, config: { timeouts } } as any);
      expect(mockPage.setDefaultNavigationTimeout).toHaveBeenCalledWith(nav);
      expect(mockPage.setDefaultTimeout).toHaveBeenCalledWith(def);
    });

    it('shares live page timeouts across wrappers without overwriting them on attach', () => {
      const first = makeTab();
      first.setDefaultTimeout(65000);
      mockPage.setDefaultNavigationTimeout.mockClear();
      mockPage.setDefaultTimeout.mockClear();

      const second = makeTab(new Proxy(mockContext, {}));
      expect(mockPage.setDefaultNavigationTimeout).not.toHaveBeenCalled();
      expect(mockPage.setDefaultTimeout).not.toHaveBeenCalled();
      expect(second.operationTimeout()).toBe(65000);

      second.setDefaultTimeout(0);
      expect([first.operationTimeout(), second.operationTimeout()]).toEqual([5000, 5000]);
      first.setDefaultTimeout(45000);
      expect([first.operationTimeout(), second.operationTimeout()]).toEqual([45000, 45000]);
    });

    it('reports isCurrentTab and delegates waitForTimeout', async () => {
      const tab = makeTab();
      mockContext.currentTab = vi.fn().mockReturnValue(tab);
      expect(tab.isCurrentTab()).toBe(true);
      mockContext.currentTab = vi.fn().mockReturnValue({});
      expect(tab.isCurrentTab()).toBe(false);

      await tab.waitForTimeout(2750);
      expect(mockPage.waitForTimeout).toHaveBeenCalledWith(2750);
    });
  });

  describe('out-of-band dialog close', () => {
    it('tracks only the specific closed dialog, preserves non-dialog modals, and unblocks snapshots', async () => {
      const tab = makeTab();
      // No-op when no modal states exist.
      expect(() => mockPage.emit('dialogclosed', makeDialog())).not.toThrow();
      expect(tab.modalStates()).toEqual([]);

      const first = makeDialog('first');
      const second = makeDialog('second');
      mockPage.emit('filechooser', {});
      mockPage.emit('dialog', first);
      mockPage.emit('dialog', second);
      expect(tab.modalStates()).toHaveLength(3);

      // Untracked dialog does not unblock; closing `first` leaves `second` and fileChooser.
      mockPage.emit('dialogclosed', makeDialog('untracked'));
      mockPage.emit('dialogclosed', first);
      expect(tab.modalStates().map(s => s.type)).toEqual(['fileChooser', 'dialog']);
      expect(tab.modalStates()[1].description).toContain('second');

      // Clearing fileChooser still leaves `second` blocking snapshots until `second` closes.
      tab.clearModalState(tab.modalStates()[0]);
      expect((await tab.captureSnapshot()).ariaSnapshot).toBe('');
      mockPage.emit('dialogclosed', second);
      expect(tab.modalStates()).toEqual([]);
      expect((await tab.captureSnapshot()).ariaSnapshot).toBe('button "Submit" [ref=1]');
    });

    it('stops listening after dispose', () => {
      const tab = makeTab();
      const dialog = makeDialog();
      mockPage.emit('dialog', dialog);
      expect(mockPage.listenerCount('dialogclosed')).toBe(1);

      tab.dispose();
      expect(mockPage.listenerCount('dialogclosed')).toBe(0);
      mockPage.emit('dialogclosed', dialog);
      expect(tab.modalStates()).toHaveLength(1);
    });
  });

  describe('goBackReturningOnDialog', () => {
    it('returns a dialog without waiting for the navigation and attaches its late errors only to the original document', async () => {
      await fc.assert(fc.asyncProperty(fc.string(), fc.boolean(), fc.array(fc.boolean(), { maxLength: 8 }), async (message, back, navigations) => {
        const pending = Promise.withResolvers<null>();
        mockPage.goBack = vi.fn(() => pending.promise);
        mockPage.goto = vi.fn(() => pending.promise);
        const tab = makeTab();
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

    it('propagates a navigation failure before any dialog opens', async () => {
      mockPage.goBack.mockRejectedValue(new Error('page.goBack: net::ERR_FAILED'));
      const tab = makeTab();

      await expect(tab.goBackReturningOnDialog()).rejects.toThrow('page.goBack: net::ERR_FAILED');
      expect(tab.consoleMessages()).toEqual([]);
      expect(tab.listenerCount('modalState')).toBe(0);
    });

    it.each([false, true])('keeps replay code consistent with a dialog closed out of band: %s', async closed => {
      const pending = Promise.withResolvers<null>();
      mockPage.goBack.mockReturnValue(pending.promise);
      const tab = makeTab();
      mockContext.currentTabOrDie = () => tab;
      const response = new Response(mockContext, 'browser_navigate_back', {});
      const backTool = toolByName(navigateTools, 'browser_navigate_back');
      const dialog = makeDialog('', 'beforeunload');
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
    it.each([false, true])('can stop at DOMContentLoaded without the load wait (returnOnDialog=%s)', async returnOnDialog => {
      const tab = makeTab();
      const url = 'https://example.com/early';
      await tab.navigate(url, { returnOnDialog, waitUntil: 'domcontentloaded' });
      expect(mockPage.goto).toHaveBeenCalledWith(url, { waitUntil: 'domcontentloaded' });
      expect(mockPage.waitForLoadState).not.toHaveBeenCalled();
      expect(mockPage.listenerCount('download')).toBe(1);
    });

    it('rejects an existing modal without clearing collected artifacts or navigating', async () => {
      const tab = makeTab();
      mockPage.emit('pageerror', new Error('Previous page error'));
      mockPage.emit('dialog', makeDialog('Already open'));

      await expect(tab.navigate('https://example.com/other', { returnOnDialog: true })).rejects.toThrow('Cannot navigate while a modal state is present');
      expect(mockPage.goto).not.toHaveBeenCalled();
      expect(tab.consoleMessages()[0].text).toBe('Previous page error');
      expect(tab.modalStates()).toHaveLength(1);
    });

    it.each(['goto', 'load'] as const)('returns an unresolved dialog opened during %s without handling it', async phase => {
      const gate = Promise.withResolvers<void>();
      const dialog = makeDialog(`During ${phase}`);
      mockPage.goto = vi.fn().mockReturnValue(phase === 'goto' ? gate.promise : Promise.resolve());
      mockPage.waitForLoadState = vi.fn(() => {
        if (phase === 'load')
          mockPage.emit('dialog', dialog);
        return phase === 'load' ? gate.promise : Promise.resolve();
      });
      const tab = makeTab();
      let returned = false;
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true }).then(() => { returned = true; });

      try {
        if (phase === 'goto')
          mockPage.emit('dialog', dialog);
        await vi.waitFor(() => expect(returned).toBe(true));
        expect(tab.modalStates()).toEqual([expect.objectContaining({ type: 'dialog', dialog })]);
        expect(dialog.accept).not.toHaveBeenCalled();
        expect(dialog.dismiss).not.toHaveBeenCalled();
        expect(mockPage.listenerCount('download')).toBe(phase === 'goto' ? 2 : 1);
        expect(tab.listenerCount('modalState')).toBe(0);
      } finally {
        gate.resolve();
        await navigation;
      }
      await vi.waitFor(() => expect(mockPage.listenerCount('download')).toBe(1));
    });

    it.each([
      { label: 'records rejection on same document without server stack', navigated: false },
      { label: 'ignores rejection after a newer document navigates', navigated: true },
    ])('$label', async ({ navigated }) => {
      const gate = Promise.withResolvers<void>();
      mockPage.goto = vi.fn().mockReturnValue(gate.promise);
      const tab = makeTab();
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true });
      mockPage.emit('dialog', makeDialog('Still open'));
      await navigation;

      if (navigated)
        emitMainNav();
      gate.reject(new Error('page.goto: Target page has been closed'));
      await new Promise(resolve => setImmediate(resolve));

      if (navigated) {
        expect(tab.consoleMessages()).toEqual([]);
      } else {
        const msg = tab.consoleMessages()[0];
        expect(msg.text).toContain('Navigation failed after dialog interruption: page.goto: Target page has been closed');
        expect(msg.toString()).toBe(`Error: ${msg.text}`);
      }
      expect(tab.listenerCount('modalState')).toBe(0);
      expect(mockPage.listenerCount('download')).toBe(1);
    });

    it('keeps download handling active after returning a dialog', async () => {
      vi.useFakeTimers();
      const gate = Promise.withResolvers<void>();
      mockPage.goto = vi.fn().mockReturnValue(gate.promise);
      const tab = makeTab();
      const navigation = tab.navigate('https://example.com/dialog', { returnOnDialog: true });
      mockPage.emit('dialog', makeDialog('Download?', 'confirm'));
      await navigation;
      tab.clearModalState(tab.modalStates()[0]);

      gate.reject(new Error('Download is starting'));
      await vi.advanceTimersByTimeAsync(0);
      const download = makeDownload('report.txt');
      mockPage.emit('download', download);
      await vi.advanceTimersByTimeAsync(6000);
      expect(download.saveAs).toHaveBeenCalledWith('/tmp/download');
      expect(tab.consoleMessages()).toEqual([]);
      expect(mockPage.listenerCount('download')).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('distinguishes a real download from navigation failure and removes temporary download listeners on every outcome', async () => {
      vi.useFakeTimers();
      await fc.assert(fc.asyncProperty(fc.constantFrom('document', 'download', 'abort', 'missing'), fc.nat(25), async (kind, delay) => {
        const tab = makeTab();
        tab.setDefaultTimeout(50);
        const download = makeDownload('f.txt');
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

    it.each([true, false])('handles returnOnDialog download arrival (arrives=%s)', async arrives => {
      if (!arrives)
        vi.useFakeTimers();
      const download = makeDownload('download.txt');
      mockPage.goto = vi.fn(async () => {
        if (arrives)
          mockPage.emit('download', download);
        throw new Error('Download is starting');
      });
      const tab = makeTab();

      const nav = tab.navigate('https://example.com/download', { returnOnDialog: true });
      if (arrives) {
        await expect(nav).resolves.toBeUndefined();
        expect(download.saveAs).toHaveBeenCalledWith('/tmp/download');
      } else {
        const rejection = expect(nav).rejects.toThrow('Download is starting');
        await vi.advanceTimersByTimeAsync(6000);
        await rejection;
      }
      expect(mockPage.listenerCount('download')).toBe(1);
    });
  });

  describe('downloads', () => {
    beforeEach(() => {
      (mockContext.outputFile as any).mockImplementation(async (name: string) => `/tmp/out/${name}`);
    });

    it('tracks every concurrent save through completion with distinct byte-bounded names and honest failure state', async () => {
      const suggested = fc.tuple(fc.constantFrom('report', '€', '𐀀'), fc.integer({ min: 1, max: 280 }), fc.constantFrom('', '.pdf', '.txt  ', '.'));
      await fc.assert(fc.asyncProperty(suggested, fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }), async ([base, repeats, extension], failures) => {
        const tab = makeTab();
        vi.mocked(mockContext.trackPendingDownload).mockClear();
        const rawBase = base.repeat(repeats);
        const filename = rawBase + extension;
        const normalizedExtension = extension.trimEnd().replace(/^\.$/, '');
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
            const parts = name.match(/^([^-]+)-[0-9TZ.-]+-[0-9a-f]{8}(\.[^.]+)?$/);
            expect(parts).not.toBeNull();
            expect(rawBase.startsWith(parts![1])).toBe(true);
            expect(parts![1].startsWith(base)).toBe(true);
            expect(parts![2] ?? '').toBe(normalizedExtension);
            expect(name.isWellFormed()).toBe(true);
          }
          const snapshot = await tab.captureSnapshot();
          expect(snapshot.downloads.map(d => [d.finished, d.error])).toEqual(failures.map(f => [!f, f ? 'disk full' : undefined]));
        } finally {
          tab.dispose();
        }
      }), {
        numRuns: 32,
        examples: [
          [['report', 1, '.pdf'], [false, true]],
          [['report', 1, ''], [false, false]],
          [['report', 1, '.'], [false, false]],
          [['report', 1, '.txt  '], [false, false]],
          [['€', 120, '.pdf'], [false, false]],
          [['report', 60, ''], [false, false]],
        ],
      });
    });

    it('retains only the 200 most recent downloads and counts the omitted ones', async () => {
      const tab = makeTab();
      try {
        const tracked = vi.mocked(mockContext.trackPendingDownload);
        let emitted = 0;
        const emitThrough = async (count: number) => {
          while (emitted < count)
            mockPage.emit('download', makeDownload(`file-${++emitted}.txt`));
          expect(tracked).toHaveBeenCalledTimes(count);
          await Promise.all(tracked.mock.calls.map(([promise]) => promise));
        };
        for (const count of [200, 201, 203]) {
          await emitThrough(count);
          const snapshot = await tab.captureSnapshot();
          expect(snapshot.downloads).toHaveLength(200);
          expect(snapshot.omittedDownloads).toBe(count - 200);
          expect(snapshot.downloads[0].download.suggestedFilename()).toBe(`file-${count - 199}.txt`);
          expect(snapshot.downloads.at(-1)!.download.suggestedFilename()).toBe(`file-${count}.txt`);
        }
        // A download after capture must not shift entries out of an already captured snapshot.
        const captured = await tab.captureSnapshot();
        await emitThrough(204);
        expect(captured.omittedDownloads).toBe(3);
        expect(captured.downloads[0].download.suggestedFilename()).toBe('file-4.txt');
        expect(captured.downloads.at(-1)!.download.suggestedFilename()).toBe('file-203.txt');
      } finally {
        tab.dispose();
      }
    });

    it('falls back to a generic name and tracks in-flight saves with context until completion', async () => {
      makeTab();
      const unnamed = makeDownload('');
      mockPage.emit('download', unnamed);
      await vi.waitFor(() => expect(unnamed.saveAs).toHaveBeenCalledTimes(1));
      expect(path.basename(unnamed.saveAs.mock.calls[0][0] as string)).toMatch(/^download-.+$/);

      const gate = Promise.withResolvers<void>();
      const inFlight = makeDownload('report.pdf');
      inFlight.saveAs.mockReturnValue(gate.promise);
      mockPage.emit('download', inFlight);
      const tracked = vi.mocked(mockContext.trackPendingDownload).mock.calls.at(-1)![0];
      let settled = false;
      void tracked.then(() => settled = true);
      await vi.waitFor(() => expect(inFlight.saveAs).toHaveBeenCalledTimes(1));
      expect(settled).toBe(false);
      gate.resolve();
      await tracked;
    });
  });

  describe('captureSnapshot', () => {
    it.each([
      { label: 'default capture', boxes: undefined, aria: 'button "Submit" [ref=1]' },
      { label: 'boxed capture', boxes: true, aria: 'button "Submit" [ref=1]' },
      { label: 'data URL payload preservation', boxes: undefined, aria: '- link "Example" [ref=e1]:\n  - /url: data:image/svg+xml,<svg viewBox="0 0 10 10"><text>Hello</text></svg>' },
    ])('captures snapshot ($label) and clears recent console messages afterwards', async ({ boxes, aria }) => {
      mockPage.ariaSnapshot.mockResolvedValue(aria);
      const tab = makeTab();
      mockPage.emit('console', { type: () => 'log', text: () => 'Test message', location: () => ({ url: 'test.js', lineNumber: 1 }) });

      const first = await tab.captureSnapshot(boxes);
      expect(first).toMatchObject({ url: 'https://example.com', title: 'Example Page', ariaSnapshot: aria });
      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes, timeout: 5500 });
      expect(first.consoleMessages).toHaveLength(1);
      expect((await tab.captureSnapshot()).consoleMessages).toHaveLength(0);
    });

    it.each([
      { stalled: 'title' as const, expectedTitle: 'about:blank', expectedAria: 'button "Submit" [ref=1]' },
      { stalled: 'ariaSnapshot' as const, expectedTitle: 'Example Page', expectedAria: 'Page snapshot unavailable' },
    ])('returns a best-effort snapshot when $stalled never resolves', async ({ stalled, expectedTitle, expectedAria }) => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      mockPage[stalled] = vi.fn().mockReturnValue(new Promise(() => {}));
      const tab = makeTab();

      const snapshotPromise = tab.captureSnapshot();
      await vi.advanceTimersByTimeAsync(25);
      const snapshot = await snapshotPromise;

      expect(snapshot.url).toBe('https://example.com');
      expect(snapshot.title).toBe(expectedTitle);
      expect(snapshot.ariaSnapshot).toContain(expectedAria);
      if (stalled === 'ariaSnapshot')
        expect(snapshot.ariaSnapshot).toContain('capturing page accessibility snapshot');
    });

    it('discards resolved ARIA refs when the document changes while reading its title', async () => {
      const title = Promise.withResolvers<string>();
      mockPage.title.mockReturnValueOnce(title.promise);
      const tab = makeTab();
      const pending = tab.captureSnapshot();
      await new Promise<void>(resolve => setImmediate(resolve));
      emitMainNav('https://example.com/next');
      title.resolve('Previous page');
      const snapshot = await pending;
      expect(snapshot.url).toBe('https://example.com/next');
      expect(snapshot.ariaSnapshot).toContain('Page snapshot unavailable');
      expect(snapshot.ariaSnapshot).not.toContain('[ref=1]');
      expect(snapshot.title).not.toBe('Previous page');
    });

    it('never publishes or caches an earlier document when snapshot completions race main-frame navigation and timeouts', async () => {
      vi.useFakeTimers();
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.nat(99), fc.boolean(), fc.boolean(), async (count, rotate, timeout, trailingNav) => {
        const tab = makeTab();
        tab.setDefaultTimeout(40);
        const resolvers = Array.from({ length: count }, () => Promise.withResolvers<string>());
        const snapshots = resolvers.map((_, i) => 'button "page ' + i + '" [ref=e' + i + ']');
        mockPage.ariaSnapshot = vi.fn();
        const pending = resolvers.map(({ promise }) => {
          mockPage.ariaSnapshot.mockReturnValueOnce(promise);
          emitMainNav();
          return tab.captureSnapshot();
        });
        if (trailingNav)
          emitMainNav();
        try {
          for (let i = 0; i < count; i++) {
            const id = (i + rotate) % count;
            if ((!trailingNav && id === count - 1) || !timeout)
              resolvers[id].resolve(snapshots[id]);
          }
          await vi.advanceTimersByTimeAsync(40);
          const results = await Promise.all(pending);
          const stale = trailingNav ? results : results.slice(0, -1);
          for (const result of stale) {
            expect(result.ariaSnapshot).toContain('Page snapshot unavailable');
            expect(result.ariaSnapshot).not.toContain('button "page');
          }
          for (const [i, deferred] of resolvers.entries())
            deferred.resolve(snapshots[i]);
          await Promise.resolve();
          if (!trailingNav) {
            expect(results.at(-1)?.ariaSnapshot).toBe(snapshots.at(-1));
            locatorSnapshot = snapshots[count - 1];
            mockPage.ariaSnapshot.mockClear();
            await tab.refLocator({ element: 'current page', ref: 'e' + (count - 1) });
            expect(mockPage.ariaSnapshot).not.toHaveBeenCalled();
          }
        } finally {
          tab.dispose();
        }
      }), { numRuns: 20, examples: [[2, 1, false, false], [2, 0, false, false], [1, 0, false, true]] });
    });

    it.each(['timeout', 'modal'] as const)('does not cache a snapshot resolved after %s interrupts capture', async interruption => {
      const gate = Promise.withResolvers<string>();
      if (interruption === 'timeout') {
        vi.useFakeTimers();
        mockContext.config.timeouts.defaultTimeout = 25;
      }
      mockPage.ariaSnapshot = vi.fn().mockReturnValue(gate.promise);
      const tab = makeTab();

      const pending = tab.captureSnapshot();
      if (interruption === 'timeout') {
        await vi.advanceTimersByTimeAsync(25);
        await pending;
      } else {
        const modal = { type: 'dialog', description: 'Dialog', dialog: {} } as any;
        tab.setModalState(modal);
        expect((await pending).ariaSnapshot).toBe('');
        tab.clearModalState(modal);
      }
      gate.resolve('button "Unseen" [ref=2]');
      await Promise.resolve();

      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Current" [ref=3]');
      await expect(tab.refLocators([{ element: 'Unseen', ref: '2' }])).rejects.toThrow('Ref 2 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it('keeps a newer overlapping snapshot cached when an older capture times out', async () => {
      vi.useFakeTimers();
      mockContext.config.timeouts.defaultTimeout = 25;
      mockPage.ariaSnapshot = vi.fn()
          .mockReturnValueOnce(new Promise(() => {}))
          .mockResolvedValueOnce('button "Fresh page" [ref=2]');
      const tab = makeTab();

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

    it('caches overlapping snapshots in completion order', async () => {
      const firstGate = Promise.withResolvers<string>();
      const secondGate = Promise.withResolvers<string>();
      mockPage.ariaSnapshot = vi.fn().mockReturnValueOnce(firstGate.promise).mockReturnValueOnce(secondGate.promise);
      const tab = makeTab();

      const first = tab.captureSnapshot();
      const second = tab.captureSnapshot();
      secondGate.resolve('button "B" [ref=2]');
      await second;
      firstGate.resolve('button "A" [ref=1]');
      await first;

      locatorSnapshot = 'button "A" [ref=1]';
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Other" [ref=3]');
      await tab.refLocators([{ element: 'A', ref: '1' }]);
      expect(mockPage.ariaSnapshot).not.toHaveBeenCalled();
    });
  });

  describe('refLocators', () => {
    it('resolves multiple locators', async () => {
      const tab = makeTab();
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "Submit" [ref=1] button "Cancel" [ref=2]');

      const locators = await tab.refLocators([{ element: 'Submit', ref: '1' }, { element: 'Cancel', ref: '2' }]);
      expect(locators).toHaveLength(2);
      expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=1');
      expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=2');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledWith({ mode: 'ai', boxes: undefined, timeout: 5500 });
    });

    it.each([
      { label: 'plain boxed entry', boxed: `- 'button "Submit" [ref=1] [box=10,20,80,30]'`, plain: `- 'button "Submit" [ref=1]'` },
      { label: 'boxed entry with inline YAML value', boxed: `- 'heading "Welcome" [ref=1] [box=10,20,80,30]': Label`, plain: `- 'heading "Welcome" [ref=1]': Label` },
    ])('reuses cached refs from boxed snapshots ($label)', async ({ boxed, plain }) => {
      const tab = makeTab();
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue(boxed);
      locatorSnapshot = plain;
      await tab.captureSnapshot(true);
      await tab.refLocators([{ element: 'Target', ref: '1' }]);
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: 'removed element re-captures and reports missing ref', action: 'remove' as const, ref: '1', throws: 'Ref 1 not found', captures: 2 },
      { label: 'unknown ref re-reads the page', action: 'added' as const, ref: '2', throws: undefined, captures: 2 },
      { label: 'explicit navigation invalidates cache', action: 'navigate' as const, ref: '1', throws: undefined, captures: 2 },
      { label: 'sub-frame navigation keeps cache', action: 'subframe' as const, ref: '1', throws: undefined, captures: 1 },
    ])('$label', async ({ action, ref, throws, captures }) => {
      const tab = makeTab();
      await tab.captureSnapshot();

      if (action === 'remove') {
        locatorSnapshot = undefined;
        mockPage.ariaSnapshot.mockResolvedValue('button "Other" [ref=2]');
      } else if (action === 'added') {
        mockPage.ariaSnapshot.mockResolvedValue('button "Submit" [ref=1] button "Added" [ref=2]');
      } else if (action === 'navigate') {
        await tab.navigate('https://example.com/next');
      } else {
        mockPage.emit('framenavigated', { parentFrame: () => ({}) });
      }

      const call = tab.refLocators([{ element: 'Target', ref }]);
      if (throws)
        await expect(call).rejects.toThrow(throws);
      else
        await expect(call).resolves.toHaveLength(1);
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(captures);
    });

    it('re-captures when the page navigates during cached ref validation', async () => {
      const tab = makeTab();
      await tab.captureSnapshot();
      const validation = Promise.withResolvers<string>();
      mockPage.locator = vi.fn().mockReturnValue({
        ariaSnapshot: vi.fn().mockReturnValue(validation.promise),
        describe: vi.fn().mockReturnValue({}),
      });
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue('button "New page" [ref=2]');

      const locators = tab.refLocators([{ element: 'Submit', ref: '1' }]);
      emitMainNav();
      validation.resolve('button "Submit" [ref=1]');

      await expect(locators).rejects.toThrow('Ref 1 not found');
      expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(1);
    });
  });

  describe('consoleMessages', () => {
    it('clears console messages and omitted count on explicit navigation', async () => {
      const tab = makeTab();
      for (let index = 0; index < 201; index++)
        mockPage.emit('console', { type: () => 'log', text: () => `Message ${index}`, location: () => ({ url: 'test.js', lineNumber: 1 }) });
      expect(tab.omittedConsoleMessages()).toBe(1);

      await tab.navigate('https://example.com/new');
      expect(tab.consoleMessages()).toEqual([]);
      expect(tab.omittedConsoleMessages()).toBe(0);
    });
  });

  it('pages stable request IDs across navigation, initial attachment, late responses and eviction gaps', async () => {
    const traffic = fc.array(fc.record({ size: fc.integer({ min: 1, max: 245 }), late: fc.boolean() }), { minLength: 2, maxLength: 5 });
    await fc.assert(fc.asyncProperty(traffic, fc.nat(600), fc.integer({ min: 1, max: 75 }), async (batches, cursor, limit) => {
      const tab = makeTab();
      const requests = Array.from({ length: batches.reduce((n, batch) => n + batch.size, 0) }, () => ({ isNavigationRequest: () => false }));
      let previous: number[] = [];
      let offset = 0;
      try {
        for (const { size, late } of batches) {
          if (offset > 0)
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
          if (size > 200)
            expect(tab.request(ids[0])).toBeUndefined();
          for (const all of [true, false]) {
            const retained = all ? [...previous, ...current] : current;
            expect([...tab.requests(all).keys()]).toEqual(retained);
            const expected = retained.filter(id => id > cursor).slice(0, limit);
            const entries = [...tab.requests(all, cursor, limit)];
            expect(entries.map(([id]) => id)).toEqual(expected);
            for (const [id, request] of entries) {
              expect(request).toBe(requests[id - 1]);
              expect(tab.request(id)).toBe(request);
            }
            const end = expected.at(-1) ?? cursor;
            const start = Math.max(cursor, all ? 0 : offset);
            expect(tab.omittedRequests(all, cursor, end)).toBe(Math.max(0, end - start - expected.length));
            expect(tab.omittedRequests(all)).toBe((all ? offset + size : size) - retained.length);
          }
          previous = [...previous, ...current].slice(-200);
          offset += size;
        }
      } finally {
        tab.dispose();
      }
      expect(tab.requests(true).size).toBe(0);
    }), {
      numRuns: 32,
      examples: [
        [[{ size: 3, late: true }, { size: 245, late: false }], 2, 3],
        [[{ size: 3, late: true }, { size: 245, late: false }], 20, 3],
        [[{ size: 201, late: false }, { size: 1, late: false }, { size: 1, late: false }], 0, 200],
      ],
    });
  });

  it('reports only new console messages since each snapshot but retains the full bounded explicit-navigation history', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 220 }), { minLength: 2, maxLength: 5 }), fc.nat(300), async (sizes, firstLine) => {
      const tab = makeTab();
      let lines: string[] = [];
      try {
        mockPage.emit('request', { isNavigationRequest: () => false });
        for (const size of sizes) {
          emitMainNav(mockPage.url(), false);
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
          expect(tab.requests().size).toBe(1);
        }
      } finally {
        tab.dispose();
      }
    }), { numRuns: 20, examples: [[[1, 1], 0], [[201, 1], 0]] });
  });

  it('uses the live shared timeout and never waits more than five seconds to refresh a title', async () => {
    vi.useFakeTimers();
    mockPage.title = vi.fn(() => new Promise(() => {}));
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 8000 }), async timeout => {
      const first = makeTab();
      const second = makeTab();
      first.setDefaultTimeout(timeout);
      expect(mockPage.setDefaultTimeout).toHaveBeenLastCalledWith(timeout);
      expect(second.operationTimeout()).toBe(timeout || 5000);
      try {
        const done = vi.fn();
        const limit = Math.min(timeout || 5000, 5000);
        const title = second.updateTitle().then(done);
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await title;
        expect(done).toHaveBeenCalledOnce();
        expect(done).toHaveBeenCalledWith(undefined);
        expect(second.lastTitle()).toBe('about:blank');
      } finally {
        first.dispose();
        second.dispose();
      }
    }), { numRuns: 20, examples: [[0], [25], [6000]] });
  });

  it('does not reuse a cached ref when its descriptor or document changes', async () => {
    const descriptor = fc.record({
      role: fc.constantFrom('button', 'generic', 'link'),
      name: fc.constantFrom('', ' "Save"', ' "Warning: Save"'),
      hidden: fc.boolean(), quoted: fc.boolean(),
    });
    await fc.assert(fc.asyncProperty(descriptor, fc.nat(999), fc.constantFrom('none', 'ref', 'name'), fc.boolean(), async (d, id, change, navigate) => {
      const tab = makeTab();
      const line = (ref: number, name: string = d.name) => {
        const entry = d.role + name + (d.hidden ? ' [aria-hidden]' : '') + ' [ref=e' + ref + ']';
        return d.quoted ? "- '" + entry + "'" : '- ' + entry;
      };
      mockPage.ariaSnapshot = vi.fn().mockResolvedValue(line(id));
      try {
        await tab.captureSnapshot();
        if (navigate)
          emitMainNav();
        const nextName = change === 'name' ? (d.name ? d.name.slice(0, -1) + ' 2"' : ' "Other"') : d.name;
        locatorSnapshot = line(change === 'ref' ? id + 1 : id, nextName);
        mockPage.ariaSnapshot.mockResolvedValue(locatorSnapshot);
        const target = tab.refLocator({ element: 'target', ref: 'e' + id });
        if (change === 'ref') {
          await expect(target).rejects.toThrow('not found');
        } else {
          await expect(target).resolves.toBeDefined();
          expect(mockPage.locator).toHaveBeenCalledWith('aria-ref=e' + id);
          if (!navigate && change === 'none')
            await expect(tab.refLocator({ element: 'target', ref: 'e' + id })).resolves.toBeDefined();
        }
        expect(mockPage.ariaSnapshot).toHaveBeenCalledTimes(navigate || change !== 'none' ? 2 : 1);
      } finally {
        tab.dispose();
      }
    }), {
      examples: [
        [{ role: 'button', name: ' "Warning: Save"', hidden: false, quoted: true }, 1, 'none', false],
        [{ role: 'button', name: '', hidden: false, quoted: false }, 1, 'none', false],
        [{ role: 'generic', name: '', hidden: true, quoted: false }, 1, 'none', false],
        [{ role: 'button', name: ' "Save"', hidden: false, quoted: false }, 1, 'name', false],
        [{ role: 'button', name: '', hidden: false, quoted: false }, 1, 'ref', false],
        [{ role: 'button', name: ' "Save"', hidden: false, quoted: false }, 1, 'none', true],
      ],
    });
  });

  describe('requests', () => {
    it('lists a navigation issued before its frame exists without taking over a pending document', () => {
      const tab = makeTab();
      const main = navigationRequest('https://example.com/page', 200);
      const child = { ...navigationRequest('https://example.com/child', 200), frame: () => { throw new Error('Frame is not available'); } };
      mockPage.emit('request', { isNavigationRequest: () => false });
      mockPage.emit('request', main);
      mockPage.emit('request', child);
      emitMainNav(main.url());
      expect([...tab.requests().values()]).toEqual([main, child]);
    });

    it('reports only final main-document status despite late archived, redirected and iframe responses', async () => {
      const kinds = fc.array(fc.constantFrom('old', 'redirect', 'child', 'asset'), { minLength: 1, maxLength: 16 });
      await fc.assert(fc.asyncProperty(kinds, fc.integer({ min: 200, max: 599 }), fc.boolean(), async (late, status, evict) => {
        const tab = makeTab();
        const old = navigationRequest('https://example.com/old', 503);
        mockPage.emit('request', old);
        try {
          const redirect = navigationRequest('https://example.com/redirect', 302);
          const current = navigationRequest('https://example.com/new', status, redirect);
          mockPage.emit('request', redirect);
          mockPage.emit('request', current);
          if (evict) {
            for (let i = 0; i < 201; i++)
              mockPage.emit('request', { isNavigationRequest: () => false });
          }
          emitResponse(current);
          emitMainNav(current.url());
          const replies = {
            old, redirect,
            child: { ...navigationRequest('https://example.com/frame', 401), frame: () => ({}) },
            asset: { ...navigationRequest('https://example.com/style.css', 404), isNavigationRequest: () => false },
          };
          for (const kind of late)
            emitResponse(replies[kind]);
          expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status, statusText: String(status) });
          await tab.goBack({ waitUntil: 'commit' });
          expect(mockPage.goBack).toHaveBeenLastCalledWith({ waitUntil: 'commit' });
          expect((await tab.captureSnapshot()).mainDocumentStatus?.status).toBe(status);
        } finally {
          tab.dispose();
        }
      }), {
        numRuns: 32,
        examples: [
          [['old', 'redirect', 'child', 'asset'], 503, true],
          [['old', 'redirect'], 402, false],
        ],
      });
    });

    it.each(['net::ERR_ABORTED', 'NS_BINDING_ABORTED', 'cancelled', 'download'])('ignores history changes to an uncommitted URL after %s', async reason => {
      const tab = makeTab();
      const home = navigationRequest('https://example.com/home', 409);
      emitResponse(home);
      emitMainNav(home.url());
      const url = 'https://example.com/next';
      const request = reason === 'download' ? navigationRequest(url, 200) : { ...navigationRequest(url), failure: () => ({ errorText: reason }) };
      mockPage.emit('request', request);
      if (reason === 'download')
        mockPage.emit('download', { ...makeDownload('file.txt'), url: () => url });
      else
        mockPage.emit('requestfailed', request);
      emitMainNav(url + '#section', false);
      expect([...tab.requests().values()]).toEqual([home, request]);
      expect((await tab.captureSnapshot()).mainDocumentStatus?.status).toBe(409);
    });

    it.each(['204', '205', 'download', 'abort', 'hash'])('keeps the current document and ends tracking after %s', async kind => {
      vi.useFakeTimers();
      const tab = makeTab();
      const home = navigationRequest('https://example.com/', 201);
      emitResponse(home);
      emitMainNav(home.url());
      mockPage.emit('request', { isNavigationRequest: () => false });
      mockPage.emit('console', { type: () => 'log', text: () => 'home' });
      const url = home.url() + (kind === 'hash' ? '#section' : kind);
      mockPage.goto = async () => {
        if (kind === 'hash')
          return emitMainNav(url, false);
        const request = navigationRequest(url, kind === 'abort' ? undefined : kind === 'download' ? 200 : Number(kind));
        mockPage.emit('request', request);
        if (request.existingResponse())
          emitResponse(request);
        mockPage.emit('requestfailed', request);
        if (kind === 'download') {
          mockPage.emit('download', { ...makeDownload('report.txt'), url: () => url });
          throw new Error('Download is starting');
        }
        throw new Error('aborted');
      };
      const result = tab.navigate(url).catch((error: Error) => error.message);
      await vi.runAllTimersAsync();
      expect(await result).toBe(kind === 'download' ? 'download' : kind === 'hash' ? 'document' : 'aborted');
      expect([...tab.requests().keys()]).toEqual(kind === 'hash' ? [1, 2] : [1, 2, 3]);
      const snapshot = await tab.captureSnapshot();
      expect(snapshot.mainDocumentStatus?.status).toBe(201);
      expect(snapshot.consoleMessages.map(message => message.text)).toEqual(['home']);
      const click = navigationRequest('https://example.com/click', 403);
      mockPage.emit('request', click);
      emitResponse(click);
      emitMainNav(click.url());
      expect((await tab.captureSnapshot()).mainDocumentStatus?.status).toBe(403);
      expect([...tab.requests().values()]).toEqual([click]);
      expect(tab.requests(true).get(1)).toBe(home);
      expect(tab.consoleMessages().map(message => message.text)).toEqual(['home']);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('commits the final redirect response and retains all new requests outside the archive cap', async () => {
      const tab = makeTab();
      for (let index = 0; index < 200; ++index)
        mockPage.emit('request', { isNavigationRequest: () => false });
      await tab.navigate('https://example.com/old');
      mockPage.emit('console', { type: () => 'log', text: () => 'old' });
      const first = navigationRequest('https://example.com/redirect', 302);
      const last = navigationRequest('https://example.com/missing', 404, first);
      mockPage.goto = async () => {
        mockPage.emit('request', { isNavigationRequest: () => false });
        for (const request of [first, last]) {
          mockPage.emit('request', request);
          emitResponse(request);
        }
        mockPage.emit('framenavigated', { parentFrame: () => ({}) });
        expect(tab.consoleMessages()).toHaveLength(1);
        expect((await tab.captureSnapshot()).mainDocumentStatus).toBeUndefined();
        emitMainNav(last.url());
        mockPage.emit('console', { type: () => 'log', text: () => 'new' });
        emitMainNav(last.url() + '#section', false);
      };
      await tab.navigate(first.url());
      expect([...tab.requests().values()]).toEqual([first, last]);
      expect(tab.requests(true).size).toBe(202);
      expect(tab.request(1)).toBeUndefined();
      expect(tab.request(2)).toBeDefined();
      expect(tab.consoleMessages().map(message => message.text)).toEqual(['new']);
      expect((await tab.captureSnapshot()).mainDocumentStatus?.status).toBe(404);
    });

    it.each(['explicit', 'page'])('ignores history changes before a pending %s navigation responds and archives a full page', async source => {
      const tab = makeTab();
      for (let index = 0; index < 200; ++index)
        mockPage.emit('request', { isNavigationRequest: () => false });
      mockPage.emit('console', { type: () => 'log', text: () => 'old' });
      const request = navigationRequest('https://example.com/slow', 202);
      const navigate = () => {
        const response = vi.spyOn(request, 'existingResponse').mockReturnValue(null);
        mockPage.emit('request', request);
        emitMainNav(request.url() + '#fragment', false);
        expect(tab.consoleMessages()).toHaveLength(1);
        expect(tab.requests().size).toBe(200);
        response.mockRestore();
        emitResponse(request);
        emitMainNav(request.url() + '#destination');
      };
      if (source === 'explicit') {
        mockPage.goto = navigate;
        await tab.navigate(request.url());
      } else {
        navigate();
      }
      expect(tab.consoleMessages()).toHaveLength(source === 'explicit' ? 0 : 1);
      expect(tab.requests(true).size).toBe(201);
      expect([...tab.requests().keys()]).toEqual([201]);
      expect((await tab.captureSnapshot()).mainDocumentStatus?.status).toBe(202);
    });

    it('does not let a superseded goto clear the next navigation or publish a late response', async () => {
      const tab = makeTab();
      const first = navigationRequest('https://example.com/first');
      const second = navigationRequest('https://example.com/second', 202);
      const interrupted = Promise.withResolvers<void>();
      const loading = Promise.withResolvers<void>();
      mockPage.goto.mockReturnValueOnce(interrupted.promise).mockReturnValueOnce(loading.promise);
      const firstResult = expect(tab.navigate(first.url())).rejects.toThrow('interrupted');
      mockPage.emit('request', first);
      const secondResult = tab.navigate(second.url());
      mockPage.emit('request', second);
      interrupted.reject(new Error('interrupted'));
      await firstResult;
      emitMainNav('chrome-error://chromewebdata/');
      emitResponse(second);
      emitMainNav(second.url());
      loading.resolve();
      await secondResult;
      mockPage.emit('response', { request: () => first, frame: first.frame, status: () => 500, statusText: () => 'Error' });
      expect([...tab.requests().values()]).toEqual([second]);
      expect((await tab.captureSnapshot()).mainDocumentStatus?.status).toBe(202);
    });

    it('keeps diagnostics if the old page pushes the target URL before the request and goto aborts', async () => {
      vi.useFakeTimers();
      const tab = makeTab();
      const home = navigationRequest('https://example.com/', 201);
      emitResponse(home);
      emitMainNav(home.url());
      mockPage.emit('console', { type: () => 'log', text: () => 'old' });
      const request = { ...navigationRequest('https://example.com/next'), failure: () => ({ errorText: 'net::ERR_ABORTED' }) };
      mockPage.goto = async () => {
        emitMainNav(request.url(), false);
        mockPage.emit('request', request);
        mockPage.emit('requestfailed', request);
        throw new Error('aborted');
      };
      const rejection = expect(tab.navigate(request.url())).rejects.toThrow('aborted');
      await vi.runAllTimersAsync();
      await rejection;
      emitMainNav(request.url(), false);
      expect(tab.requests().get(1)).toBe(home);
      expect(tab.consoleMessages().map(message => message.text)).toEqual(['old']);
      expect((await tab.captureSnapshot()).mainDocumentStatus?.status).toBe(201);
      const click = navigationRequest(request.url(), 202);
      mockPage.emit('request', click);
      emitResponse(click);
      emitMainNav(click.url());
      expect([...tab.requests().values()]).toEqual([click]);
      expect(tab.requests(true).get(1)).toBe(home);
      expect(tab.consoleMessages()).toHaveLength(1);
      expect(mockPage.mainFrame()._eventEmitter.listenerCount('navigated')).toBe(1);
    });

    it.each([20, 1000])('archives the previous page when an error document commits %i ms after goto rejects', async delay => {
      vi.useFakeTimers();
      const tab = makeTab();
      const home = navigationRequest('https://example.com/', 201);
      emitResponse(home);
      emitMainNav(home.url());
      const failed = { isNavigationRequest: () => false, url: () => 'https://example.com/failed', failure: () => ({ errorText: 'net::ERR_FAILED' }) };
      mockPage.emit('request', failed);
      mockPage.emit('requestfailed', failed);
      mockPage.emit('console', { type: () => 'log', text: () => 'old' });
      const request = { ...navigationRequest('https://example.com/unreachable'), failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }) };
      mockPage.goto = async () => {
        mockPage.emit('request', request);
        mockPage.mainFrame()._eventEmitter.emit('navigated', { error: 'net::ERR_CONNECTION_REFUSED', newDocument: {} });
        mockPage.emit('requestfailed', request);
        throw new Error('net::ERR_CONNECTION_REFUSED');
      };
      const rejection = expect(tab.navigate(request.url())).rejects.toThrow('ERR_CONNECTION_REFUSED');
      await vi.advanceTimersByTimeAsync(delay);
      if (delay > 250)
        expect(vi.getTimerCount()).toBe(0);
      expect(tab.consoleMessages()).toHaveLength(1);
      emitMainNav('chrome-error://chromewebdata/');
      await rejection;
      expect(mockPage.mainFrame()._eventEmitter.listenerCount('navigated')).toBe(1);
      expect([...tab.requests().values()]).toEqual([request]);
      expect(tab.consoleMessages()).toEqual([]);
      expect((await tab.captureSnapshot()).mainDocumentStatus).toBeUndefined();
      expect(tab.requests(true).get(2)?.failure()).toEqual({ errorText: 'net::ERR_FAILED' });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('archives requests on a request-less document commit even at the same URL', async () => {
      const tab = makeTab();
      const home = navigationRequest('https://example.com/home', 409);
      emitResponse(home);
      emitMainNav(home.url());
      emitMainNav(home.url(), false);
      expect(tab.requests().get(1)).toBe(home);
      emitMainNav(home.url());
      expect(tab.requests().size).toBe(0);
      expect(tab.requests(true).get(1)).toBe(home);
      expect((await tab.captureSnapshot()).mainDocumentStatus).toBeUndefined();
    });

    it.each(['close', 'dispose', 'supersession'])('releases the error-page wait on %s', async action => {
      vi.useFakeTimers();
      const tab = makeTab();
      const request = navigationRequest('https://example.com/unreachable');
      mockPage.goto = async () => {
        mockPage.emit('request', request);
        throw new Error('failed');
      };
      const rejection = expect(tab.navigate(request.url())).rejects.toThrow('failed');
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      if (action === 'supersession') {
        const click = navigationRequest('https://example.com/click', 200);
        mockPage.emit('request', click);
        emitMainNav(click.url());
        expect([...tab.requests().values()]).toEqual([click]);
      } else if (action === 'close') {
        mockPage.emit('close');
      } else {
        tab.dispose();
      }
      await rejection;
      expect(vi.getTimerCount()).toBe(0);
      expect(mockPage.mainFrame()._eventEmitter.listenerCount('navigated')).toBe(action === 'supersession' ? 1 : 0);
    });

    it.each(['close', 'dispose'])('releases all request history on %s', async action => {
      const tab = makeTab();
      const old = { url: () => 'https://example.com/old', isNavigationRequest: () => false };
      mockPage.emit('request', old);
      await tab.navigate('https://example.com/new');
      mockPage.emit('request', { url: () => 'https://example.com/new', isNavigationRequest: () => false });
      if (action === 'dispose') {
        tab.dispose();
      } else {
        mockPage.isClosed.mockReturnValue(true);
        mockPage.emit('close');
      }
      expect(mockPage.mainFrame()._eventEmitter.listenerCount('navigated')).toBe(0);
      mockPage.emit('response', { request: () => old });
      mockPage.emit('response', { request: () => ({ isNavigationRequest: () => false }) });
      expect(tab.requests(true).size).toBe(0);
    });

    it('retains responses for requests that started before the tab was attached', async () => {
      const tab = makeTab();
      const request = navigationRequest('https://example.com/payment', 402);

      emitResponse(request);
      expect([...tab.requests().keys()]).toEqual([1]);
      expect(tab.request(1)).toBe(request);
      expect((await tab.captureSnapshot()).mainDocumentStatus).toBeUndefined();
      emitMainNav(request.url());
      expect((await tab.captureSnapshot()).mainDocumentStatus).toEqual({ status: 402, statusText: '402' });
      emitResponse(request);
      expect([...tab.requests(true).keys()]).toEqual([1]);
      mockPage.emit('request', { isNavigationRequest: () => false });
      expect([...tab.requests().keys()]).toEqual([1, 2]);
    });
  });
});

describe('Playwright Tab compatibility', () => {
  const browser = useChromiumBrowser({ skipIfMissing: true });

  async function openTab() {
    const page = await browser.get().newPage();
    const context = new Context({
      config: await resolveConfig({ timeouts: { navigationTimeout: 30000, defaultTimeout: 6000 } }),
      tools: [],
      browserContextFactory: { createContext: async () => ({ browserContext: page.context(), close: () => page.close() }) },
      clientInfo: {},
      sessionLog: undefined,
    });
    const tab = new Tab(context, page, () => {});
    onTestFinished(async () => {
      tab.dispose();
      await context.dispose();
      await page.close();
    });
    return tab;
  }

  it('distinguishes requestless document commits from fragment changes in Chromium', async () => {
    const tab = await openTab();
    const url = 'data:text/html,<script>console.log("home")</script>';
    await tab.navigate(url);
    await tab.navigate(url + '#section');
    expect(tab.consoleMessages().map(message => message.text)).toEqual(['home']);
    await tab.navigate('about:blank');
    expect(tab.consoleMessages()).toEqual([]);
  });

  it('surfaces one aria-hidden boundary marker without invalidating its cached ref', async () => {
    const tab = await openTab();
    const page = tab.page;
    await page.setContent(`<h2>Visible heading</h2><div aria-hidden="true"><h1>Hidden heading</h1><p>Hidden content</p></div>`);
    expect(await page.locator('body').ariaSnapshot()).not.toContain('Hidden content');
    const snapshotSpy = vi.spyOn(page, 'ariaSnapshot');
    const { ariaSnapshot } = await tab.captureSnapshot();
    const hiddenBoundary = ariaSnapshot.match(/generic \[aria-hidden\] \[ref=([^\]]+)\]/);
    expect(hiddenBoundary).not.toBeNull();
    expect(ariaSnapshot.match(/\[aria-hidden\]/g)).toHaveLength(1);

    const capturesBeforeValidation = snapshotSpy.mock.calls.length;
    await tab.refLocators([{ element: 'Hidden subtree', ref: hiddenBoundary![1] }]);
    expect(snapshotSpy).toHaveBeenCalledTimes(capturesBeforeValidation);
  });
});

describe('renderModalStates', () => {
  const dialogHandler = { schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' };
  const dialogState = [{ type: 'dialog' as const, description: 'Test dialog', dialog: {} as any }];

  it.each([
    { label: 'empty', states: [], blockedTools: undefined, expected: ['### Modal state', 'There is no modal state present'], excluded: [] },
    { label: 'dialog', states: dialogState, blockedTools: undefined, expected: ['Test dialog', 'can be handled by the "browser_handle_dialog" tool'], excluded: [] },
    {
      label: 'blocked handler',
      states: dialogState,
      blockedTools: ['browser_handle_dialog'],
      expected: ['[Test dialog]: would be handled by the "browser_handle_dialog" tool, but this server blocks it (blockedTools)'],
      excluded: ['undefined', 'can be handled by'],
    },
    { label: 'unrelated blocked tool', states: dialogState, blockedTools: ['browser_file_upload'], expected: ['can be handled by the "browser_handle_dialog" tool'], excluded: [] },
  ])('renders $label modal state', ({ states, blockedTools, expected, excluded }) => {
    const mockContext = { tools: [], modalStateTools: states.length ? [dialogHandler] : [], config: blockedTools ? { blockedTools } : {} } as any;
    const text = renderModalStates(mockContext, states).join('\n');
    for (const part of expected)
      expect(text).toContain(part);
    for (const part of excluded)
      expect(text).not.toContain(part);
  });
});
