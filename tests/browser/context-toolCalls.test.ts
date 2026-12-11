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
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveConfig } from '../../src/config.js';
import { Context } from '../../src/browser/context.js';
import { Response } from '../../src/response.js';
import { allTools } from '../../src/tools.js';
import { toolByName } from '../helpers/tool.js';
import type { BrowserContextFactory } from '../../src/browser/browserContextFactory.js';
import { createMockBrowserContext, createMockPage } from './contextHarness.js';

describe('Context', () => {
  let mockBrowserContextFactory: BrowserContextFactory;
  let mockBrowserContext: any;
  let defaultConfig: Awaited<ReturnType<typeof resolveConfig>>;

  beforeEach(async () => {
    ({ defaultConfig, mockBrowserContext, mockBrowserContextFactory } = await createMockBrowserContext());
  });

  afterEach(async () => {
    await Context.disposeAll();
  });

  describe('isRunningTool', () => {
    it('stays running until every overlapping call has released', () => {
      // A single running-tool slot let the first finisher clear the marker
      // while a second call still ran — the TTL reaper could then dispose the
      // session's browser mid-operation.
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      expect(context.isRunningTool()).toBe(false);
      const endFirst = context.beginToolCall('browser_click');
      const endSecond = context.beginToolCall('browser_click');
      endFirst();
      expect(context.isRunningTool()).toBe(true);
      // Releasing one call twice must not release its sibling.
      endFirst();
      expect(context.isRunningTool()).toBe(true);
      endSecond();
      expect(context.isRunningTool()).toBe(false);
    });

    it('rejects every call while an exclusive call runs', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      const endExclusive = context.beginToolCall('exclusive_tool', true);
      expect(() => context.beginToolCall('browser_click')).toThrow('Tool "browser_click" is busy because "exclusive_tool" requires exclusive access to this browser context.');
      expect(() => context.beginToolCall('other_exclusive_tool', true)).toThrow('Tool "other_exclusive_tool" is busy because it requires exclusive access to this browser context and other tool calls are running.');
      endExclusive();
      context.beginToolCall('browser_click')();
    });

    it('admits only the dialog tool while an exclusive call runs', () => {
      const dialogTool = { schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' } as any;
      const fileTool = { schema: { name: 'browser_file_upload' }, clearsModalState: 'fileChooser' } as any;
      const context = new Context({
        tools: [],
        modalStateTools: [dialogTool, fileTool],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      // A dialog opened during the exclusive call pauses the page; refusing
      // the tool that answers it would leave the call waiting forever.
      const endExclusive = context.beginToolCall('scan_page_matrix', true);
      const endDialog = context.beginToolCall('browser_handle_dialog');
      expect(() => context.beginToolCall('browser_file_upload')).toThrow('busy because "scan_page_matrix" requires exclusive access');
      expect(() => context.beginToolCall('browser_click')).toThrow('busy because "scan_page_matrix" requires exclusive access');
      endDialog();
      endExclusive();
      context.beginToolCall('browser_click')();
    });

    it('keeps exclusive access after the call returns until held work settles', async () => {
      const dialogTool = { schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' } as any;
      const context = new Context({
        tools: [],
        modalStateTools: [dialogTool],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      // A restore left waiting on a dialog must not race later page changes.
      let finishRestore!: () => void;
      const restore = new Promise<void>(resolve => finishRestore = resolve);
      const endScan = context.beginToolCall('scan_page_matrix', true);
      context.holdExclusiveUntil('scan_page_matrix', restore);
      endScan();

      expect(() => context.beginToolCall('browser_resize')).toThrow('busy because "scan_page_matrix" requires exclusive access');
      expect(() => context.beginToolCall('scan_page_matrix', true)).toThrow('busy');
      context.beginToolCall('browser_handle_dialog')();
      expect(context.isRunningTool()).toBe(true);

      finishRestore();
      await restore;
      await Promise.resolve();
      context.beginToolCall('browser_resize')();
      expect(context.isRunningTool()).toBe(false);
    });

    it('releases a held exclusive access when the held work fails', async () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      const failed = Promise.reject(new Error('restore failed'));
      context.holdExclusiveUntil('scan_page_matrix', failed);
      expect(() => context.beginToolCall('browser_click')).toThrow('busy');
      await failed.catch(() => {});
      await Promise.resolve();
      context.beginToolCall('browser_click')();
    });

    it('rejects another context\'s call on the page it resolves while a scan claims it, except answering a dialog', async () => {
      const dialogTool = { schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' } as any;
      const page = createMockPage();
      page.bringToFront = vi.fn().mockResolvedValue(undefined);
      mockBrowserContext.pages.mockReturnValue([page]);
      const createContext = () => new Context({ tools: [], modalStateTools: [dialogTool], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
      const owner = createContext();
      const other = createContext();
      await owner.ensureTab();
      await other.ensureTab();
      const inCall = <T>(context: Context, name: string, work: () => Promise<T>) => {
        const end = context.beginToolCall(name);
        return context.runToolCall(end, work).finally(end);
      };

      // Each context admits its own calls, so only the page claim keeps a
      // second client from changing what the owner's scan measures.
      const claim = owner.claimPage('scan_page_matrix', page);
      await expect(inCall(other, 'browser_emulate_media', async () => other.currentTabOrDie())).rejects.toThrow('Tool "browser_emulate_media" is busy because "scan_page_matrix", started by another client sharing this browser, requires exclusive access to this page');
      await expect(inCall(other, 'browser_tabs', () => other.selectTab(0))).rejects.toThrow('busy');
      await expect(inCall(other, 'browser_tabs', () => other.closeTab(0))).rejects.toThrow('busy');
      expect(page.bringToFront).not.toHaveBeenCalled();
      expect(() => other.claimPage('scan_page_matrix', page)).toThrow('busy');
      await inCall(other, 'browser_handle_dialog', async () => other.currentTabOrDie());
      // Admission does not guess the page: teardown and calls that never
      // resolve the claimed page are admitted.
      other.beginToolCall('browser_close')();
      other.beginToolCall('browser_emulate_media')();
      await inCall(owner, 'browser_click', async () => owner.currentTabOrDie());

      claim.release();
      await inCall(other, 'browser_emulate_media', async () => other.currentTabOrDie());
      other.claimPage('scan_page_matrix', page).release();
    });

    it('rejects a cold context\'s first call that attaches to a claimed page', async () => {
      const page = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page]);
      const createContext = () => new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
      const owner = createContext();
      await owner.ensureTab();
      const claim = owner.claimPage('scan_page_matrix', page);

      // The newcomer has no current tab when admitted; the page it attaches
      // to is only known once ensureTab resolves it.
      const newcomer = createContext();
      const end = newcomer.beginToolCall('browser_navigate');
      await expect(newcomer.runToolCall(end, () => newcomer.ensureTab()).finally(end)).rejects.toThrow('busy because "scan_page_matrix"');
      claim.release();
    });

    it('never partially changes timeouts across shared tabs, regardless of which tab a sibling claimed', async () => {
      const pageIndex = fc.integer({ min: 2, max: 6 }).chain(count => fc.tuple(fc.constant(count), fc.integer({ min: 0, max: count - 1 })));
      await fc.assert(fc.asyncProperty(pageIndex, fc.integer({ min: 0, max: 90000 }), fc.boolean(), async ([count, index], timeout, nav) => {
        const name = nav ? 'browser_navigation_timeout' : 'browser_default_timeout';
        const setter = nav ? 'setDefaultNavigationTimeout' : 'setDefaultTimeout';
        const tool = toolByName(allTools, name);
        const pages = Array.from({ length: count }, createMockPage);
        mockBrowserContext.pages.mockReturnValue(pages);
        const create = () => new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
        const owner = create();
        const other = create();
        try {
          await owner.ensureTab();
          await other.ensureTab();
          for (const page of pages)
            page[setter].mockClear();
          const claim = owner.claimPage('scan_page_matrix', pages[index]);
          const update = () => {
            const release = other.beginToolCall(name);
            return other.runToolCall(release, () => tool.handle(other, { timeout }, new Response(other, name, { timeout }))).finally(release);
          };
          await expect(update()).rejects.toThrow('requires exclusive access to this page');
          for (const page of pages)
            expect(page[setter]).not.toHaveBeenCalled();
          if (index !== 0) {
            const release = other.beginToolCall('browser_emulate_media');
            await other.runToolCall(release, async () => other.currentTabOrDie()).finally(release);
          }
          claim.release();
          await update();
          for (const page of pages)
            expect(page[setter]).toHaveBeenCalledWith(timeout);
        } finally {
          await Promise.all([owner.dispose(), other.dispose()]);
        }
      }), { numRuns: 16, examples: [[[2, 1], 65000, true], [[2, 1], 65000, false]] });
    });

    it('refuses a page claim while another call is using that page, until it ends', async () => {
      const page = createMockPage();
      const otherPage = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page, otherPage]);
      const createContext = () => new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
      const owner = createContext();
      const other = createContext();
      await owner.ensureTab();
      await other.ensureTab();

      // A call already running on the page could change it under the scan.
      const endEvaluate = other.beginToolCall('browser_evaluate');
      await other.runToolCall(endEvaluate, async () => other.currentTabOrDie());
      const endScan = owner.beginToolCall('scan_page_matrix', true);
      await expect(owner.runToolCall(endScan, async () => {
        owner.currentTabOrDie();
        owner.claimPage('scan_page_matrix', page);
      })).rejects.toThrow('Tool "scan_page_matrix" is busy because "browser_evaluate", started by another client sharing this browser, is still running on this page');
      // A page the running call has not resolved can be claimed.
      owner.claimPage('scan_page_matrix', otherPage).release();
      endEvaluate();
      // The scan's own use of the page does not block its claim.
      await owner.runToolCall(endScan, async () => {
        owner.currentTabOrDie();
        owner.claimPage('scan_page_matrix', page).release();
      });
      endScan();
    });

    it('does not count a cancelable held restore as a running call when asked to ignore it', () => {
      const context = new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
      context.holdExclusiveUntil('scan_page_matrix', new Promise(() => {}));
      expect(context.isRunningTool()).toBe(true);
      expect(context.isRunningTool({ ignoreCancelableHolds: true })).toBe(false);
      const endCall = context.beginToolCall('browser_close');
      expect(context.isRunningTool({ ignoreCancelableHolds: true })).toBe(true);
      endCall();
    });

    it('admits teardown past held work, and closing the browser context drops the hold and page claim', async () => {
      const page = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page]);
      const createContext = () => new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
      const owner = createContext();
      const other = createContext();
      await owner.ensureTab();
      await other.ensureTab();

      const endScan = owner.beginToolCall('scan_page_matrix', true);
      expect(() => owner.beginToolCall('browser_close')).toThrow('busy');
      const claim = owner.claimPage('scan_page_matrix', page);
      // A restore waiting on a dialog nobody can answer never settles.
      owner.holdExclusiveUntil('scan_page_matrix', new Promise(() => {}));
      endScan();
      expect(() => owner.beginToolCall('browser_resize')).toThrow('busy because "scan_page_matrix" requires exclusive access');

      const endClose = owner.beginToolCall('browser_close');
      await owner.closeBrowserContext();
      endClose();
      expect(claim.canceled.aborted).toBe(true);
      expect(owner.isRunningTool()).toBe(false);
      owner.beginToolCall('browser_resize')();
      other.beginToolCall('browser_emulate_media')();
      // A late release must not drop a newer claim on the same page.
      const newer = other.claimPage('scan_page_matrix', page);
      claim.release();
      expect(() => owner.claimPage('scan_page_matrix', page)).toThrow('busy');
      newer.release();
    });

    it('rejects an exclusive call while any call runs', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      const endClick = context.beginToolCall('browser_click');
      expect(() => context.beginToolCall('exclusive_tool', true)).toThrow('Tool "exclusive_tool" is busy because it requires exclusive access to this browser context and other tool calls are running.');
      context.beginToolCall('browser_snapshot')();
      endClick();
      context.beginToolCall('exclusive_tool', true)();
    });

    it('holds a session without suppressing input recording', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      fc.assert(fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 10 }), { minLength: 1, maxLength: 8 }), priorities => {
        const holds = priorities.map(() => context.beginSessionHold());
        const byPriority = priorities.map((_, i) => i).sort((a, b) => priorities[a] - priorities[b]);
        for (const index of byPriority) {
          expect(context.isRunningTool()).toBe(true);
          expect(context.isRunningToolForRecording(true)).toBe(false);
          holds[index]();
          holds[index]();
        }
        expect(context.isRunningTool()).toBe(false);
        expect(context.isRunningToolForRecording(true)).toBe(false);
      }), { numRuns: 16, examples: [[[0, 1]]] });
    });
  });
});
