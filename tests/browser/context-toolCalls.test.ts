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
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Context } from '@/browser/context';
import { Response } from '@/response';
import { allTools } from '@/tools';
import { toolByName } from '@tests/helpers/tool';
import { createMockBrowserContext, createMockPage } from '@tests/browser/contextHarness';

describe('Context', () => {
  let mockBrowserContext: any;
  let openContext: Awaited<ReturnType<typeof createMockBrowserContext>>['openContext'];
  const dialogTool = { schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' } as any;
  const fileTool = { schema: { name: 'browser_file_upload' }, clearsModalState: 'fileChooser' } as any;

  beforeEach(async () => {
    ({ openContext, mockBrowserContext } = await createMockBrowserContext());
  });

  afterEach(async () => {
    await Context.disposeAll();
  });

  describe('isRunningTool', () => {
    const inCall = <T>(context: Context, name: string, work: () => Promise<T>) => {
      const end = context.beginToolCall(name);
      return context.runToolCall(end, work).finally(end);
    };

    it('uses only an unambiguous open tab from the call after a tab switch', async () => {
      const context = openContext();
      const first = await context.newTab();
      const second = await context.newTab();
      const unrelated = await context.newTab();
      for (const tab of context.tabs())
        tab.page.isClosed = () => false;
      const end = context.beginToolCall('browser_wait_for');
      expect(context.currentTab(end)).toBeUndefined();
      await context.runToolCall(end, () => context.selectTab(0));
      await context.selectTab(2);
      expect(context.currentTab(end)).toBe(first);
      expect(context.currentTab()).toBe(unrelated);
      await context.runToolCall(end, () => context.selectTab(1));
      expect(context.currentTab(end)).toBe(second);
      await context.selectTab(2);
      expect(context.currentTab(end)).toBeUndefined();
      second.page.isClosed = () => true;
      expect(context.currentTab(end)).toBe(first);
      first.page.isClosed = () => true;
      expect(context.currentTab(end)).toBeUndefined();
      end();
    });

    it('tracks overlapping calls idempotently and enforces exclusive access with dialog-only bypass', () => {
      const context = openContext({ modalStateTools: [dialogTool, fileTool] });

      expect(context.isRunningTool()).toBe(false);
      const endFirst = context.beginToolCall('browser_click');
      const endSecond = context.beginToolCall('browser_click');
      expect(() => context.beginToolCall('exclusive_tool', true)).toThrow('Tool "exclusive_tool" is busy because it requires exclusive access to this browser context and other tool calls are running.');
      context.beginToolCall('browser_snapshot')();
      endFirst();
      endFirst(); // Idempotent double-release.
      expect(context.isRunningTool()).toBe(true);
      endSecond();
      expect(context.isRunningTool()).toBe(false);

      const endExclusive = context.beginToolCall('scan_page_matrix', true);
      const endDialog = context.beginToolCall('browser_handle_dialog');
      expect(() => context.beginToolCall('browser_file_upload')).toThrow('Tool "browser_file_upload" is busy because "scan_page_matrix" requires exclusive access to this browser context.');
      expect(() => context.beginToolCall('browser_click')).toThrow('Tool "browser_click" is busy because "scan_page_matrix" requires exclusive access to this browser context.');
      expect(() => context.beginToolCall('other_exclusive_tool', true)).toThrow('Tool "other_exclusive_tool" is busy because it requires exclusive access to this browser context and other tool calls are running.');
      endDialog();
      endExclusive();
      context.beginToolCall('browser_click')();
    });

    it.each(['resolves', 'rejects'] as const)('keeps exclusive access until held work %s and ignores cancelable holds when asked', async outcome => {
      const context = openContext({ modalStateTools: [dialogTool] });
      const restore = Promise.withResolvers<void>();
      const endScan = context.beginToolCall('scan_page_matrix', true);
      context.holdExclusiveUntil('scan_page_matrix', restore.promise);
      endScan();

      expect(() => context.beginToolCall('browser_resize')).toThrow('busy because "scan_page_matrix" requires exclusive access');
      expect(() => context.beginToolCall('scan_page_matrix', true)).toThrow('busy');
      context.beginToolCall('browser_handle_dialog')();
      expect(context.isRunningTool()).toBe(true);
      expect(context.isRunningTool({ ignoreCancelableHolds: true })).toBe(false);
      const endClose = context.beginToolCall('browser_close');
      expect(context.isRunningTool({ ignoreCancelableHolds: true })).toBe(true);
      endClose();

      if (outcome === 'resolves') {
        restore.resolve();
        await restore.promise;
      } else {
        restore.reject(new Error('restore failed'));
        await restore.promise.catch(() => {});
      }
      await Promise.resolve();
      context.beginToolCall('browser_resize')();
      expect(context.isRunningTool()).toBe(false);
    });

    it('rejects another context\'s call on a claimed page (including cold attach), except answering a dialog', async () => {
      const page = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page]);
      const owner = openContext({ modalStateTools: [dialogTool] });
      const other = openContext({ modalStateTools: [dialogTool] });
      await owner.ensureTab();
      await other.ensureTab();

      const claim = owner.claimPage('scan_page_matrix', page);
      await expect(inCall(other, 'browser_emulate_media', async () => other.currentTabOrDie())).rejects.toThrow('Tool "browser_emulate_media" is busy because "scan_page_matrix", started by another client sharing this browser, requires exclusive access to this page');
      await expect(inCall(other, 'browser_tabs', () => other.selectTab(0))).rejects.toThrow('busy');
      await expect(inCall(other, 'browser_tabs', () => other.closeTab(0))).rejects.toThrow('busy');
      expect(page.bringToFront).not.toHaveBeenCalled();
      expect(() => other.claimPage('scan_page_matrix', page)).toThrow('busy');
      await inCall(other, 'browser_handle_dialog', async () => other.currentTabOrDie());
      other.beginToolCall('browser_close')();
      other.beginToolCall('browser_emulate_media')();
      await inCall(owner, 'browser_click', async () => owner.currentTabOrDie());

      const newcomer = openContext();
      await expect(inCall(newcomer, 'browser_navigate', () => newcomer.ensureTab())).rejects.toThrow('busy because "scan_page_matrix"');

      claim.release();
      await inCall(other, 'browser_emulate_media', async () => other.currentTabOrDie());
      other.claimPage('scan_page_matrix', page).release();
    });

    it('does not open a tab for a call that was cancelled while the browser started', async () => {
      const context = openContext();
      await expect(context.ensureTab(AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled');
      expect(mockBrowserContext.newPage).not.toHaveBeenCalled();
    });

    it('stops a cancelled call that shares a pending tab with a live call', async () => {
      const context = openContext();
      const controller = new AbortController();
      const gate = Promise.withResolvers<void>();
      const openPage = mockBrowserContext.newPage.getMockImplementation();
      mockBrowserContext.newPage.mockImplementationOnce(() => gate.promise.then(openPage));
      const cancelled = expect(context.ensureTab(controller.signal)).rejects.toThrow('cancelled');
      const live = context.ensureTab();
      await vi.waitFor(() => expect(mockBrowserContext.newPage).toHaveBeenCalledOnce());
      controller.abort(new Error('cancelled'));
      gate.resolve();
      await cancelled;
      expect(await live).toBe(context.currentTabOrDie());
    });

    it('never partially changes timeouts across shared tabs, regardless of which tab a sibling claimed', async () => {
      const pageIndex = fc.integer({ min: 2, max: 6 }).chain(count => fc.tuple(fc.constant(count), fc.integer({ min: 0, max: count - 1 })));
      await fc.assert(fc.asyncProperty(pageIndex, fc.integer({ min: 0, max: 90000 }), fc.boolean(), async ([count, index], timeout, nav) => {
        const name = nav ? 'browser_navigation_timeout' : 'browser_default_timeout';
        const setter = nav ? 'setDefaultNavigationTimeout' : 'setDefaultTimeout';
        const tool = toolByName(allTools, name);
        const pages = Array.from({ length: count }, createMockPage);
        mockBrowserContext.pages.mockReturnValue(pages);
        const owner = openContext();
        const other = openContext();
        try {
          await owner.ensureTab();
          await other.ensureTab();
          for (const page of pages)
            page[setter].mockClear();
          const claim = owner.claimPage('scan_page_matrix', pages[index]);
          const update = () => inCall(other, name, () => tool.handle(other, { timeout }, new Response(other, name, { timeout })));
          await expect(update()).rejects.toThrow('requires exclusive access to this page');
          for (const page of pages)
            expect(page[setter]).not.toHaveBeenCalled();
          if (index !== 0)
            await inCall(other, 'browser_emulate_media', async () => other.currentTabOrDie());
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
      const [page, otherPage] = [createMockPage(), createMockPage()];
      mockBrowserContext.pages.mockReturnValue([page, otherPage]);
      const [owner, other] = [openContext(), openContext()];
      await owner.ensureTab();
      await other.ensureTab();

      const endEvaluate = other.beginToolCall('browser_evaluate');
      await other.runToolCall(endEvaluate, async () => other.currentTabOrDie());
      const endScan = owner.beginToolCall('scan_page_matrix', true);
      await expect(owner.runToolCall(endScan, async () => {
        owner.currentTabOrDie();
        owner.claimPage('scan_page_matrix', page);
      })).rejects.toThrow('Tool "scan_page_matrix" is busy because "browser_evaluate", started by another client sharing this browser, is still running on this page');
      owner.claimPage('scan_page_matrix', otherPage).release();
      endEvaluate();
      await owner.runToolCall(endScan, async () => {
        owner.currentTabOrDie();
        owner.claimPage('scan_page_matrix', page).release();
      });
      endScan();
    });

    it('admits teardown past held work, and closing the browser context drops the hold and page claim', async () => {
      const page = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page]);
      const [owner, other] = [openContext(), openContext()];
      await owner.ensureTab();
      await other.ensureTab();

      const endScan = owner.beginToolCall('scan_page_matrix', true);
      expect(() => owner.beginToolCall('browser_close')).toThrow('busy');
      const claim = owner.claimPage('scan_page_matrix', page);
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
      const newer = other.claimPage('scan_page_matrix', page);
      claim.release();
      expect(() => owner.claimPage('scan_page_matrix', page)).toThrow('busy');
      newer.release();
    });

    it('holds a session without suppressing input recording', () => {
      const context = openContext();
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
