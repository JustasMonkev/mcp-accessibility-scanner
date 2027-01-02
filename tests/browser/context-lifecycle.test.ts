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
import { resolveConfig } from '@/config';
import { Context } from '@/browser/context';
import type { BrowserContextFactory } from '@/browser/browserContextFactory';
import { createMockBrowserContext, createMockPage } from '@tests/browser/contextHarness';

describe('Context', () => {
  let mockBrowserContextFactory: BrowserContextFactory;
  let mockBrowserContext: any;
  let openContext: Awaited<ReturnType<typeof createMockBrowserContext>>['openContext'];

  beforeEach(async () => {
    ({ openContext, mockBrowserContext, mockBrowserContextFactory } = await createMockBrowserContext());
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Context.disposeAll();
  });

  describe('opening tabs', () => {
    function setupDeferredPage(close = vi.fn().mockResolvedValue(undefined)) {
      const opened = Promise.withResolvers<any>();
      mockBrowserContext.newPage = vi.fn(() => opened.promise);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
      return { opened, close, context: openContext() };
    }

    it('returns each newly requested tab when page requests resolve together', async () => {
      const context = openContext();
      const pages = Array.from({ length: 2 }, createMockPage);
      let nextPage = 0;
      mockBrowserContext.newPage = vi.fn(async () => {
        const page = pages[nextPage++];
        mockBrowserContext.emit('page', page);
        return page;
      });

      const tabs = await Promise.all([context.newTab(), context.newTab()]);
      expect(tabs.map(tab => tab.page)).toEqual(pages);
      expect(context.currentTab()).toBe(tabs[1]);
    });

    it('closes one shared attachment without creating pages for any open call interrupted by disposal', async () => {
      const requests = fc.array(fc.constantFrom('ensureTab', 'newTab'), { minLength: 1, maxLength: 7 });
      await fc.assert(fc.asyncProperty(requests, async methods => {
        const attached = Promise.withResolvers<Awaited<ReturnType<typeof mockBrowserContextFactory.createContext>>>();
        const close = vi.fn(async () => {});
        vi.mocked(mockBrowserContextFactory.createContext).mockClear().mockReturnValue(attached.promise);
        mockBrowserContext.newPage.mockClear();
        const context = openContext();
        const results = Promise.allSettled(methods.map(method => context[method]()));
        const disposed = context.dispose();
        attached.resolve({ browserContext: mockBrowserContext, close });
        for (const result of await results)
          expect(result).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('closed while a tab was being opened') }) });
        await disposed;
        expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(1);
        expect(mockBrowserContext.newPage).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledTimes(1);
      }), { numRuns: 16, examples: [[['ensureTab', 'newTab']]] });
    });

    it('does not open a page for a caller cancelled during attachment', async () => {
      const attached = Promise.withResolvers<{ browserContext: any; close: () => Promise<void> }>();
      vi.mocked(mockBrowserContextFactory.createContext).mockReturnValue(attached.promise);
      const context = openContext();
      const controller = new AbortController();
      const pending = context.ensureTab(controller.signal);
      controller.abort(new Error('listing cancelled'));
      attached.resolve({ browserContext: mockBrowserContext, close: vi.fn().mockResolvedValue(undefined) });
      await expect(pending).rejects.toThrow('listing cancelled');
      expect(mockBrowserContext.newPage).not.toHaveBeenCalled();
    });

    it.each(['ensureTab', 'newTab'] as const)('%s closes a page that finishes opening after disposal began, before releasing the browser', async method => {
      const { opened, close, context } = setupDeferredPage();
      const pending = context[method]();
      await vi.waitFor(() => expect(mockBrowserContext.newPage).toHaveBeenCalled());
      const disposed = context.dispose();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(close).not.toHaveBeenCalled();

      const page = { close: vi.fn().mockResolvedValue(undefined), isClosed: () => true };
      opened.resolve(page);
      await expect(pending).rejects.toThrow('closed while a tab was being opened');
      await disposed;
      expect(page.close).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(page.close.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]);
    });

    it.each(['ensureTab', 'newTab'] as const)('%s confirms a late target closed before releasing a shared browser', async method => {
      vi.useFakeTimers();
      let closed = false;
      let closedAtRelease = false;
      const closing = Promise.withResolvers<void>();
      const page = {
        close: vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { await closing.promise; closed = true; }),
        isClosed: () => closed,
      };
      const { opened, context } = setupDeferredPage(vi.fn(async () => { closedAtRelease = closed; }));
      const pending = expect(context[method]()).rejects.toThrow('closed while a tab was being opened');
      await vi.advanceTimersByTimeAsync(0);
      const disposed = context.dispose();
      opened.resolve(page);
      await vi.advanceTimersByTimeAsync(0);
      closing.resolve();
      await pending;
      await disposed;
      expect(closedAtRelease).toBe(true);
      expect(page.close).toHaveBeenCalledTimes(2);
    });

    it.each([
      { method: 'ensureTab' as const, hungClose: true },
      { method: 'newTab' as const, hungClose: true },
      { method: 'ensureTab' as const, hungClose: false },
      { method: 'newTab' as const, hungClose: false },
    ])('$method bounds disposal when late page hangs (hungClose=$hungClose)', async ({ method, hungClose }) => {
      vi.useFakeTimers();
      const { opened, close, context } = setupDeferredPage();
      if (!hungClose)
        close.mockImplementation(async () => opened.reject(new Error('Target closed')));
      const pending = expect(context[method]()).rejects.toMatchObject({
        message: hungClose ? 'The browser context closed while a tab was being opened.' : 'Target closed',
      });
      await vi.advanceTimersByTimeAsync(0);
      const disposed = context.dispose();
      const page = { close: vi.fn(() => new Promise<void>(() => {})), isClosed: () => false };
      if (hungClose)
        opened.resolve(page);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await disposed;
      await pending;
      expect(close).toHaveBeenCalledTimes(1);
      if (hungClose) {
        expect(page.close).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      }
    });

    it('does not reopen the browser for a recording that starts after disposal', async () => {
      const page = createMockPage();
      const focused = Promise.withResolvers<void>();
      page.bringToFront.mockReturnValue(focused.promise);
      mockBrowserContext.pages.mockReturnValue([page]);
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const context = openContext();
      const starting = expect(context.startRecordingOnCurrentTab()).rejects.toThrow('MCP context disposed');
      await vi.waitFor(() => expect(page.bringToFront).toHaveBeenCalled());
      await context.dispose();
      focused.resolve();
      await starting;
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledOnce();
    });

    it.each(['allCancelled', 'oneWaiting'] as const)('shares one page request across callers (%s)', async mode => {
      const { opened, context } = setupDeferredPage();
      const first = new AbortController();
      const second = new AbortController();
      const settled = Promise.allSettled([
        context.ensureTab(first.signal),
        context.ensureTab(mode === 'allCancelled' ? second.signal : undefined),
      ]);
      await vi.waitFor(() => expect(mockBrowserContext.newPage).toHaveBeenCalled());
      first.abort(new Error('first cancelled'));
      if (mode === 'allCancelled') {
        second.abort(new Error('second cancelled'));
        let closed = false;
        const page = { close: vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { closed = true; }), isClosed: () => closed };
        opened.resolve(page);
        const [a, b] = await settled;
        expect(a.status === 'rejected' && a.reason.message).toBe('first cancelled');
        expect(b.status === 'rejected' && b.reason.message).toBe('second cancelled');
        expect(closed).toBe(true);
        expect(page.close).toHaveBeenCalledTimes(2);
      } else {
        const page = Object.assign(createMockPage(), { close: vi.fn().mockResolvedValue(undefined) });
        mockBrowserContext.emit('page', page);
        opened.resolve(page);
        const [, waiting] = await settled;
        expect(waiting.status).toBe('fulfilled');
        expect(page.close).not.toHaveBeenCalled();
      }
      expect(mockBrowserContext.newPage).toHaveBeenCalledTimes(1);
    });
  });

  describe('idle timeout', () => {
    const close = vi.fn<() => Promise<void>>();

    beforeEach(() => {
      vi.useFakeTimers();
      close.mockReset().mockResolvedValue(undefined);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
    });

    const createContext = async (idle = 1000, browserSession = false) => openContext({
      config: await resolveConfig({ timeouts: { idle } }),
      browserSession,
    });

    it.each([[0, false], [1000, true]])('leaves disabled defaults and explicit sessions open (idle=%s, session=%s)', async (idle, browserSession) => {
      const context = await createContext(Number(idle), Boolean(browserSession));
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(close).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('starts one idle window only after all overlapping work on the shared browser is released', async () => {
      const priorities = fc.uniqueArray(fc.integer({ min: 1, max: 7 }), { minLength: 2, maxLength: 6 });
      await fc.assert(fc.asyncProperty(priorities, fc.integer({ min: 2, max: 2000 }), async (order, timeout) => {
        close.mockClear();
        const contexts = await Promise.all(order.map(() => createContext(timeout)));
        try {
          await Promise.all(contexts.map(context => context.ensureTab()));
          expect(vi.getTimerCount()).toBe(1);
          await vi.advanceTimersByTimeAsync(timeout - 1);
          const sameContextOverlap = contexts[0].beginToolCall('browser_snapshot');
          const calls = contexts.map(context => context.beginToolCall('browser_click'));
          for (const i of order.map((_, i) => i).sort((a, b) => order[a] - order[b])) {
            await vi.advanceTimersByTimeAsync(2 * timeout);
            expect(close).not.toHaveBeenCalled();
            calls[i]();
            calls[i]();
          }
          await vi.advanceTimersByTimeAsync(2 * timeout);
          expect(close).not.toHaveBeenCalled();
          sameContextOverlap();
          await vi.advanceTimersByTimeAsync(timeout - 1);
          expect(close).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(close).toHaveBeenCalledTimes(contexts.length);
          expect(vi.getTimerCount()).toBe(0);
          expect(mockBrowserContext.listenerCount('page')).toBe(0);
        } finally {
          await Promise.all(contexts.map(context => context.dispose()));
        }
      }), { numRuns: 12, examples: [[[2, 1], 1000]] });
    });

    it('releases the promoted tab on idle detach without losing the closure notice', async () => {
      const context = await createContext();
      const selected = createMockPage();
      const remaining = createMockPage();
      mockBrowserContext.pages.mockReturnValue([selected, remaining]);
      await context.ensureTab();
      selected.emit('close');
      expect(context.currentTab()?.page).toBe(remaining);
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).toHaveBeenCalledOnce();
      expect(context['_promotedCurrentTab']).toBeUndefined();
      expect(context.closedCurrentTabs()).toEqual({ urls: ['about:blank'], omitted: 0 });
    });

    it('holds idle cleanup until downloads finish and resets the idle window afterward', async () => {
      const context = await createContext();
      await context.ensureTab();
      const download = Promise.withResolvers<void>();
      context.trackPendingDownload(download.promise);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).not.toHaveBeenCalled();
      download.resolve();
      await vi.advanceTimersByTimeAsync(999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledOnce();
    });

    it('waits for idle cleanup before reopening, retries failed relaunch, and clears notice on explicit close', async () => {
      const context = await createContext();
      const cleanup = Promise.withResolvers<void>();
      close.mockReturnValueOnce(cleanup.promise);
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).toHaveBeenCalledOnce();

      const endTool = context.beginToolCall('browser_snapshot');
      vi.mocked(mockBrowserContextFactory.createContext).mockRejectedValueOnce(new Error('launch failed'));
      const failedResume = context.resumeAfterIdle();
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledOnce();
      cleanup.resolve();
      await expect(failedResume).rejects.toThrow('launch failed');
      expect(vi.getTimerCount()).toBe(0);

      await expect(context.resumeAfterIdle()).resolves.toContain('Use browser_navigate');
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(3);
      await expect(context.resumeAfterIdle()).resolves.toBeUndefined();
      endTool();

      // Explicit close waits for idle cleanup and clears the relaunch notice.
      const secondCleanup = Promise.withResolvers<void>();
      close.mockReturnValueOnce(secondCleanup.promise);
      await vi.advanceTimersByTimeAsync(1000);
      const explicitClose = context.closeBrowserContext();
      secondCleanup.resolve();
      await explicitClose;
      await expect(context.resumeAfterIdle()).resolves.toBeUndefined();
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('reports a later idle close after a tool listing reattached without reporting the first one', async () => {
      const context = await createContext();
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).toHaveBeenCalledTimes(2);
      await expect(context.resumeAfterIdle()).resolves.toContain('Use browser_navigate');
    });

    it('does not release a shared context with a disabled sibling and rearms when that sibling leaves', async () => {
      const first = await createContext();
      const second = await createContext(0);
      await first.ensureTab();
      await second.ensureTab();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).not.toHaveBeenCalled();
      await second.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledTimes(2);
    });

    it('does not relaunch an idle browser for a call whose client disconnected during cleanup', async () => {
      const context = await createContext();
      const cleanup = Promise.withResolvers<void>();
      close.mockReturnValueOnce(cleanup.promise);
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      const resumed = expect(context.resumeAfterIdle()).rejects.toThrow('MCP context disposed');
      const disposed = context.dispose();
      cleanup.resolve();
      await resumed;
      await disposed;
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledOnce();
    });

    it('waits for every shared client cleanup before resuming or attaching a new client', async () => {
      const [first, second, newcomer] = await Promise.all([createContext(), createContext(), createContext()]);
      await first.ensureTab();
      await second.ensureTab();
      const siblingCleanup = Promise.withResolvers<void>();
      close.mockResolvedValueOnce(undefined).mockReturnValueOnce(siblingCleanup.promise);
      await vi.advanceTimersByTimeAsync(1000);
      const endFirst = first.beginToolCall('browser_snapshot');
      const endNewcomer = newcomer.beginToolCall('browser_navigate');
      const resumed = first.resumeAfterIdle();
      const attached = newcomer.ensureTab();
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledTimes(3);
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(3);
      expect(mockBrowserContext.listenerCount('page')).toBe(0);
      siblingCleanup.resolve();
      await Promise.all([resumed, attached]);
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(5);
      expect(mockBrowserContext.listenerCount('page')).toBe(2);
      endFirst();
      endNewcomer();
    });

    it('holds the shared group while a new client is setting up, and finalizes shared traces once', async () => {
      const config = await resolveConfig({ timeouts: { idle: 1000 }, saveTrace: true });
      const first = openContext({ config });
      await first.ensureTab();
      const sessionLog = Promise.withResolvers<undefined>();
      const newcomer = openContext({ config, sessionLog: () => sessionLog.promise });
      const endTool = newcomer.beginToolCall('browser_navigate');
      const setup = newcomer.ensureTab();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).not.toHaveBeenCalled();
      sessionLog.resolve(undefined);
      await setup;
      endTool();
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockBrowserContext.tracing.stop).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(2);
    });

    it('keeps explicit recordings alive and rearms after the recorder stops', async () => {
      const page = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page]);
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const context = await createContext();
      await context.startRecordingOnCurrentTab();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).not.toHaveBeenCalled();

      const stopping = context.stopRecording();
      await vi.advanceTimersByTimeAsync(499);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(mockBrowserContext._stopRecording).toHaveBeenCalledOnce();
      expect(context.recordingActivityAt()).toBeUndefined();

      await vi.advanceTimersByTimeAsync(999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
