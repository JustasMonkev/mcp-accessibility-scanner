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
import type { BrowserContextFactory } from '../../src/browser/browserContextFactory.js';
import { EventEmitter } from 'events';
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

  describe('opening tabs', () => {
    const createContext = () => new Context({
      tools: [],
      config: defaultConfig,
      browserContextFactory: mockBrowserContextFactory,
      sessionLog: undefined,
      clientInfo: {},
    });

    it('returns each newly requested tab when page requests resolve together', async () => {
      const context = createContext();
      const pages = Array.from({ length: 2 }, () => Object.assign(new EventEmitter(), {
        setDefaultNavigationTimeout: vi.fn(),
        setDefaultTimeout: vi.fn(),
      }));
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
        const context = createContext();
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
      const attached = Promise.withResolvers<{ browserContext: any, close: () => Promise<void> }>();
      vi.mocked(mockBrowserContextFactory.createContext).mockReturnValue(attached.promise);
      const context = createContext();
      const controller = new AbortController();
      const pending = context.ensureTab(controller.signal);
      controller.abort(new Error('listing cancelled'));
      attached.resolve({ browserContext: mockBrowserContext, close: vi.fn().mockResolvedValue(undefined) });
      await expect(pending).rejects.toThrow('listing cancelled');
      expect(mockBrowserContext.newPage).not.toHaveBeenCalled();
    });

    it.each(['ensureTab', 'newTab'] as const)('%s closes a page that finishes opening after disposal began, before releasing the browser', async method => {
      const opened = Promise.withResolvers<{ close: () => Promise<void>, isClosed: () => boolean }>();
      const close = vi.fn().mockResolvedValue(undefined);
      mockBrowserContext.newPage = vi.fn(() => opened.promise);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
      const context = createContext();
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
      try {
        let closed = false;
        let closedAtRelease = false;
        const opened = Promise.withResolvers<{ close: () => Promise<void>, isClosed: () => boolean }>();
        const closing = Promise.withResolvers<void>();
        const page = {
          close: vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
            await closing.promise;
            closed = true;
          }),
          isClosed: () => closed,
        };
        const close = vi.fn(async () => { closedAtRelease = closed; });
        mockBrowserContext.newPage = vi.fn(() => opened.promise);
        vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
        const context = createContext();
        const pending = expect(context[method]()).rejects.toThrow('closed while a tab was being opened');
        await vi.advanceTimersByTimeAsync(0);
        const disposed = context.dispose();
        opened.resolve(page);
        await vi.advanceTimersByTimeAsync(0);
        expect(closed).toBe(false);
        closing.resolve();
        await pending;
        await disposed;
        expect(closedAtRelease).toBe(true);
        expect(page.close).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['ensureTab', 'newTab'] as const)('%s bounds cleanup when a late target never answers close', async method => {
      vi.useFakeTimers();
      try {
        const opened = Promise.withResolvers<{ close: () => Promise<void>, isClosed: () => boolean }>();
        const page = { close: vi.fn(() => new Promise<void>(() => {})), isClosed: () => false };
        const close = vi.fn().mockResolvedValue(undefined);
        mockBrowserContext.newPage = vi.fn(() => opened.promise);
        vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
        const context = createContext();
        let settled = false;
        let openingError: unknown;
        const pending = context[method]().then(
            () => { settled = true; },
            error => { settled = true; openingError = error; },
        );
        await vi.advanceTimersByTimeAsync(0);
        const disposed = context.dispose();
        opened.resolve(page);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await disposed;
        expect(settled).toBe(true);
        await pending;
        expect(openingError).toMatchObject({ message: 'The browser context closed while a tab was being opened.' });
        expect(close).toHaveBeenCalledTimes(1);
        expect(page.close).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shares one page request and closes it when every waiting caller was cancelled', async () => {
      const opened = Promise.withResolvers<{ close: () => Promise<void>, isClosed: () => boolean }>();
      mockBrowserContext.newPage = vi.fn(() => opened.promise);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close: vi.fn().mockResolvedValue(undefined) });
      const context = createContext();
      const first = new AbortController();
      const second = new AbortController();
      const settled = Promise.allSettled([context.ensureTab(first.signal), context.ensureTab(second.signal)]);
      await vi.waitFor(() => expect(mockBrowserContext.newPage).toHaveBeenCalled());
      first.abort(new Error('first cancelled'));
      second.abort(new Error('second cancelled'));
      let closed = false;
      const page = {
        close: vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { closed = true; }),
        isClosed: () => closed,
      };
      opened.resolve(page);
      const [a, b] = await settled;
      expect(a.status === 'rejected' && a.reason.message).toBe('first cancelled');
      expect(b.status === 'rejected' && b.reason.message).toBe('second cancelled');
      expect(mockBrowserContext.newPage).toHaveBeenCalledTimes(1);
      expect(closed).toBe(true);
      expect(page.close).toHaveBeenCalledTimes(2);
    });

    it('keeps a shared page for a caller that is still waiting', async () => {
      const opened = Promise.withResolvers<any>();
      mockBrowserContext.newPage = vi.fn(() => opened.promise);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close: vi.fn().mockResolvedValue(undefined) });
      const context = createContext();
      const cancelled = new AbortController();
      const pending = Promise.allSettled([context.ensureTab(cancelled.signal), context.ensureTab()]);
      await vi.waitFor(() => expect(mockBrowserContext.newPage).toHaveBeenCalled());
      cancelled.abort(new Error('cancelled'));
      const page = Object.assign(createMockPage(), { close: vi.fn().mockResolvedValue(undefined) });
      // Playwright announces the page before newPage() resolves; that registers its tab.
      mockBrowserContext.emit('page', page);
      opened.resolve(page);
      const [, waiting] = await pending;
      expect(waiting.status).toBe('fulfilled');
      expect(mockBrowserContext.newPage).toHaveBeenCalledTimes(1);
      expect(page.close).not.toHaveBeenCalled();
    });

    it.each(['ensureTab', 'newTab'] as const)('%s does not let a page request the browser never answers hold the close', async method => {
      vi.useFakeTimers();
      try {
        const opened = Promise.withResolvers<{ close: () => Promise<void> }>();
        // Closing the connection is what fails an unanswered newPage().
        const close = vi.fn(async () => opened.reject(new Error('Target closed')));
        mockBrowserContext.newPage = vi.fn(() => opened.promise);
        vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
        const context = createContext();
        const pending = expect(context[method]()).rejects.toThrow('Target closed');
        await vi.advanceTimersByTimeAsync(0);
        expect(mockBrowserContext.newPage).toHaveBeenCalled();
        const disposed = context.dispose();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(close).toHaveBeenCalledTimes(1);
        await disposed;
        await pending;
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('idle timeout', () => {
    const close = vi.fn<() => Promise<void>>();

    beforeEach(() => {
      vi.useFakeTimers();
      close.mockReset().mockResolvedValue(undefined);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
    });

    afterEach(() => vi.useRealTimers());

    const createContext = async (idle = 1000, browserSession = false) => new Context({
      tools: [],
      config: await resolveConfig({ timeouts: { idle } }),
      browserContextFactory: mockBrowserContextFactory,
      sessionLog: undefined,
      clientInfo: {},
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

    it('waits for idle cleanup before reopening and returns the navigation notice once', async () => {
      const context = await createContext();
      const cleanup = Promise.withResolvers<void>();
      close.mockReturnValueOnce(cleanup.promise);
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).toHaveBeenCalledOnce();
      const endTool = context.beginToolCall('browser_snapshot');
      const resume = context.resumeAfterIdle();
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledOnce();
      cleanup.resolve();
      await expect(resume).resolves.toContain('Use browser_navigate');
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(2);
      await expect(context.resumeAfterIdle()).resolves.toBeUndefined();
      endTool();
      await context.dispose();
      expect(vi.getTimerCount()).toBe(0);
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

    it('waits for every shared client cleanup before resuming or attaching a new client', async () => {
      const first = await createContext();
      const second = await createContext();
      const newcomer = await createContext();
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
      // The new acquisition releases its lease, then both callers wait for
      // the sibling's cleanup instead of reviving the closing context.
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

    it('allows retry after a failed idle relaunch without leaking a timer', async () => {
      const context = await createContext();
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      vi.mocked(mockBrowserContextFactory.createContext).mockRejectedValueOnce(new Error('launch failed'));
      await expect(context.resumeAfterIdle()).rejects.toThrow('launch failed');
      expect(vi.getTimerCount()).toBe(0);
      await expect(context.resumeAfterIdle()).resolves.toContain('Use browser_navigate');
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(3);
    });

    it('holds the shared group while a new client is still setting up its context', async () => {
      const first = await createContext();
      await first.ensureTab();
      const sessionLog = Promise.withResolvers<undefined>();
      const newcomer = new Context({
        tools: [],
        config: first.config,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: () => sessionLog.promise,
        clientInfo: {},
      });
      const endTool = newcomer.beginToolCall('browser_navigate');
      const setup = newcomer.ensureTab();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).not.toHaveBeenCalled();
      sessionLog.resolve(undefined);
      await setup;
      endTool();
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).toHaveBeenCalledTimes(2);
    });

    it('keeps explicit recordings alive and rearms after the recorder stops', async () => {
      const page = new EventEmitter() as any;
      page.setDefaultNavigationTimeout = vi.fn();
      page.setDefaultTimeout = vi.fn();
      page.bringToFront = vi.fn().mockResolvedValue(undefined);
      page.url = () => 'about:blank';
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

    it('explicit close waits for idle cleanup and clears the relaunch notice', async () => {
      const context = await createContext();
      const cleanup = Promise.withResolvers<void>();
      close.mockReturnValueOnce(cleanup.promise);
      await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      const explicitClose = context.closeBrowserContext();
      cleanup.resolve();
      await explicitClose;
      await expect(context.resumeAfterIdle()).resolves.toBeUndefined();
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledOnce();
    });

    it('finalizes the trace once before releasing shared clients', async () => {
      const config = await resolveConfig({ timeouts: { idle: 1000 }, saveTrace: true });
      const contexts = [0, 1].map(() => new Context({ tools: [], config, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} }));
      for (const context of contexts)
        await context.ensureTab();
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockBrowserContext.tracing.stop).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(2);
    });
  });
});
