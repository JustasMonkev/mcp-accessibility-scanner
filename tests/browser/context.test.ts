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
import { BrowserServerBackend } from '../../src/browserServerBackend.js';
import { contextFactory } from '../../src/browser/browserContextFactory.js';
import { resolveConfig } from '../../src/config.js';
import { Context } from '../../src/browser/context.js';
import { Response } from '../../src/response.js';
import { allTools } from '../../src/tools.js';
import { toolByName } from '../helpers/tool.js';
import type { BrowserContextFactory, ContextHandle } from '../../src/browser/browserContextFactory.js';
import { EventEmitter } from 'events';
import { createMockBrowserContext, createMockPage, newPageRegisteringTab } from './contextHarness.js';

describe('closePage', () => {
  type CloseablePage = {
    url: () => string;
    close: () => Promise<void>;
    isClosed: () => boolean;
  };

  const browserContextFactory: BrowserContextFactory = {
    createContext: async () => { throw new Error('Not used by closeTab tests.'); },
  };

  const contextFor = async (page: CloseablePage, timeout = 5000) => {
    const context = new Context({
      tools: [],
      config: await resolveConfig({}),
      browserContextFactory,
      sessionLog: undefined,
      clientInfo: {},
    });
    const tab = { page, operationTimeout: () => timeout };
    Object.assign(context, { _tabs: [tab], _currentTab: tab });
    return context;
  };

  it('retries when Chromium acknowledges a close but leaves the target alive', async () => {
    let closed = false;
    const page = {
      url: () => 'https://example.com',
      close: vi.fn()
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(async () => { closed = true; }),
      isClosed: vi.fn(() => closed),
    };
    const context = await contextFor(page);

    try {
      await expect(context.closeTab(undefined)).resolves.toBe('https://example.com');
      expect(page.close).toHaveBeenCalledTimes(2);
    } finally {
      await context.dispose();
    }
  });

  it('waits the configured close budget and shares a still-pending close when the caller retries', async () => {
    vi.useFakeTimers();
    try {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 12000 }), fc.boolean(), async (budget, timesOut) => {
        const gate = Promise.withResolvers<void>();
        let closed = false;
        const page = { url: () => 'about:blank', close: vi.fn(async () => { await gate.promise; closed = true; }), isClosed: () => closed };
        const context = await contextFor(page, budget);
        try {
          const close = context.closeTab(undefined).catch((error: Error) => error.message);
          let finished = false;
          void close.then(() => { finished = true; });
          await vi.advanceTimersByTimeAsync(budget - 1);
          expect(finished).toBe(false);
          let last = close;
          if (timesOut) {
            await vi.advanceTimersByTimeAsync(1);
            expect(finished).toBe(true);
            expect(await close).toContain('Timed out after ' + budget + 'ms');
            last = context.closeTab(undefined);
          }
          gate.resolve();
          expect(await last).toBe('about:blank');
          expect(page.close).toHaveBeenCalledOnce();
        } finally {
          gate.resolve();
          await context.dispose();
        }
      }), { numRuns: 24, examples: [[5000, true], [8000, false]] });
    } finally {
      vi.useRealTimers();
    }
  });
});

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

  it('starts with configured options and no open tabs', () => {
    const context = new Context({
      tools: [],
      config: defaultConfig,
      browserContextFactory: mockBrowserContextFactory,
      sessionLog: undefined,
      clientInfo: {},
    });

    expect(context.tools).toEqual([]);
    expect(context.config).toBeDefined();
    expect(context.tabs()).toEqual([]);
    expect(context.currentTab()).toBeUndefined();
    expect(() => context.currentTabOrDie()).toThrow('No open pages available');
  });

  describe('browser context setup failure', () => {
    it('closes the factory-owned context when setup after createContext fails', async () => {
      // The factory hands ownership over with close(); a tracing (or any
      // post-factory) setup failure must not discard that callback with the
      // browser still running — for storage-state sessions that would pin the
      // disposable profile forever.
      const close = vi.fn().mockResolvedValue(undefined);
      mockBrowserContext.tracing.start.mockRejectedValue(new Error('traces dir is not writable'));
      (mockBrowserContextFactory.createContext as any).mockResolvedValue({
        browserContext: mockBrowserContext,
        close,
      });
      const context = new Context({
        tools: [],
        config: { ...defaultConfig, saveTrace: true },
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      await expect(context.newTab()).rejects.toThrow('traces dir is not writable');
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('does not take ownership of a trace started outside this server', async () => {
      const close = vi.fn().mockResolvedValue(undefined);
      mockBrowserContext.tracing.start.mockRejectedValue(new Error('Tracing has been already started'));
      (mockBrowserContextFactory.createContext as any).mockResolvedValue({
        browserContext: mockBrowserContext,
        close,
      });
      const context = new Context({
        tools: [],
        config: { ...defaultConfig, saveTrace: true },
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      await expect(context.newTab()).rejects.toThrow('already started');

      expect(close).toHaveBeenCalledTimes(1);
      expect(mockBrowserContext.tracing.stop).not.toHaveBeenCalled();
    });

    it('keeps each shared trace until the final owner closes, then recovers from a failed save', async () => {
      const group = fc.array(fc.nat(10), { minLength: 1, maxLength: 4 });
      await fc.assert(fc.asyncProperty(group, fc.boolean(), async (priorities, failSave) => {
        const { start, stop } = mockBrowserContext.tracing;
        start.mockClear();
        stop.mockClear();
        const open = () => new Context({
          tools: [], config: { ...defaultConfig, saveTrace: true }, browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined, clientInfo: {},
        });
        const sessions = priorities.map(open);
        try {
          await Promise.all(sessions.map(session => session.newTab()));
          expect(start).toHaveBeenCalledTimes(1);
          if (failSave)
            stop.mockRejectedValueOnce(new Error('failed trace export'));
          const order = sessions.map((session, i) => ({ session, priority: priorities[i] })).sort((a, b) => a.priority - b.priority);
          for (const { session } of order) {
            expect(stop).not.toHaveBeenCalled();
            await session.closeBrowserContext();
          }
          expect(stop).toHaveBeenCalledTimes(failSave ? 2 : 1);
          const next = open();
          sessions.push(next);
          await next.newTab();
          expect(start).toHaveBeenCalledTimes(2);
          expect(start.mock.calls[1][0].name).not.toBe(start.mock.calls[0][0].name);
          await next.closeBrowserContext();
          expect(stop).toHaveBeenCalledTimes(failSave ? 3 : 2);
        } finally {
          await Promise.all(sessions.map(session => session.closeBrowserContext()));
        }
      }), { examples: [[[1, 0], true]], numRuns: 24 });
    });

    it('gives each context its own trace name so traces in a shared tracesDir never collide', async () => {
      // With --isolated several sessions' contexts share the browser's one
      // cached tracesDir; a fixed name made every context write the same
      // trace.trace/trace.network files concurrently.
      const makeMockContext = () => {
        const browserContext: any = new EventEmitter();
        browserContext.newPage = newPageRegisteringTab(browserContext);
        browserContext.pages = vi.fn().mockReturnValue([]);
        browserContext.route = vi.fn().mockResolvedValue(undefined);
        browserContext.tracing = {
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
        };
        return browserContext;
      };
      const first = makeMockContext();
      const second = makeMockContext();
      (mockBrowserContextFactory.createContext as any)
          .mockResolvedValueOnce({ browserContext: first, close: vi.fn().mockResolvedValue(undefined) })
          .mockResolvedValueOnce({ browserContext: second, close: vi.fn().mockResolvedValue(undefined) });
      const makeContext = () => new Context({
        tools: [],
        config: { ...defaultConfig, saveTrace: true },
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      await makeContext().newTab();
      await makeContext().newTab();

      const firstName = first.tracing.start.mock.calls[0][0].name;
      const secondName = second.tracing.start.mock.calls[0][0].name;
      // The 'trace' prefix keeps the printed viewer URL (…/trace.json, served
      // as a prefix descriptor) matching the files.
      expect(firstName).toMatch(/^trace-/);
      expect(secondName).toMatch(/^trace-/);
      expect(firstName).not.toBe(secondName);
    });

    it('closes the factory-owned context even when stopping tracing fails on shutdown', async () => {
      // This close attempt is the only one — _browserContextPromise is cleared
      // before the trace stop — so a failing tracing.stop() must not skip the
      // factory's close(), or a storage-state session's disposable profile
      // leaks with every failed shutdown.
      const close = vi.fn().mockResolvedValue(undefined);
      mockBrowserContext.tracing.stop.mockRejectedValue(new Error('browser disconnected'));
      (mockBrowserContextFactory.createContext as any).mockResolvedValue({
        browserContext: mockBrowserContext,
        close,
      });
      const context = new Context({
        tools: [],
        config: { ...defaultConfig, saveTrace: true },
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      await context.newTab();
      await context.closeBrowserContext();

      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  describe('newTab', () => {
    it('reports a clear error when the opened page never registers as a tab', async () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      // newPage resolves without the 'page' event that registers the tab.
      mockBrowserContext.newPage = vi.fn().mockResolvedValue({});
      await expect(context.newTab()).rejects.toThrow('Failed to register the newly opened tab.');
      expect(context.currentTab()).toBeUndefined();
    });
  });

  describe('browser_tabs on a fresh shared context', () => {
    it('mutates precisely the listed page at a requested index on first attach, even for identical URLs', async () => {
      const browserTabs = toolByName(allTools, 'browser_tabs');
      const pageIndex = fc.integer({ min: 2, max: 7 }).chain(count => fc.tuple(fc.constant(count), fc.integer({ min: 0, max: count - 1 })));
      await fc.assert(fc.asyncProperty(pageIndex, fc.constantFrom('select', 'close'), async ([count, index], action) => {
        const pages = Array.from({ length: count }, () => {
          const page = createMockPage();
          let closed = false;
          page.bringToFront = vi.fn(async () => {});
          page.isClosed = () => closed;
          page.close = vi.fn(async () => { closed = true; page.emit('close', page); });
          return page;
        });
        mockBrowserContext.pages.mockReturnValue(pages);
        const context = new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
        try {
          await browserTabs.handle(context, { action, index }, new Response(context, 'browser_tabs', {}));
          if (action === 'select')
            expect(context.currentTab()?.page).toBe(pages[index]);
          expect(context.tabs().map(tab => tab.page)).toEqual(pages.filter((_, i) => action === 'select' || i !== index));
          for (const [i, page] of pages.entries())
            expect(page.close).toHaveBeenCalledTimes(action === 'close' && i === index ? 1 : 0);
          expect(mockBrowserContext.newPage).not.toHaveBeenCalled();
        } finally {
          await context.dispose();
        }
      }), { numRuns: 24, examples: [[[2, 1], 'close']] });
    });

    it('validates a missing select index without running the factory', async () => {
      const createContext = vi.fn().mockRejectedValue(new Error('attachment failed'));
      const backend = new BrowserServerBackend(defaultConfig, { createContext });
      await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });

      const result = await backend.callTool('browser_tabs', { action: 'select' });

      expect(result).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining('Tab index is required') })] });
      expect(createContext).not.toHaveBeenCalled();
    });

    it.each(['select', 'close'])('does not acquire an empty isolated context for a cold %s', async action => {
      const config = await resolveConfig({ browser: { isolated: true } });
      const factory = contextFactory(config);
      const createContext = vi.spyOn(factory, 'createContext').mockResolvedValue({
        browserContext: mockBrowserContext,
        close: async () => {},
      });
      const backend = new BrowserServerBackend(config, factory);
      await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });

      const result = await backend.callTool('browser_tabs', { action, index: 0 });

      expect(result).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining('Tab 0 not found') })] });
      expect(createContext).not.toHaveBeenCalled();
    });

    it.each(['cancel', 'disconnect', 'browser_close'])('does not close a live page after %s during attachment', async stop => {
      const { promise: attaching, resolve: attach } = Promise.withResolvers<ContextHandle>();
      const { promise: started, resolve: start } = Promise.withResolvers<void>();
      const page = createMockPage();
      page.close = vi.fn(async () => {
        page.isClosed = () => true;
        page.emit('close', page);
      });
      page.isClosed = () => false;
      mockBrowserContext.pages.mockReturnValue([page]);
      const close = vi.fn().mockResolvedValue(undefined);
      const backend = new BrowserServerBackend(defaultConfig, {
        createContext: () => {
          start();
          return attaching;
        },
      });
      await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
      const controller = new AbortController();
      const closing = backend.callTool('browser_tabs', { action: 'close', index: 0 }, {
        signal: controller.signal,
        requestId: 1,
        sendNotification: async () => {},
      });

      await started;
      let releasing: ReturnType<BrowserServerBackend['callTool']> | undefined;
      if (stop === 'cancel')
        controller.abort(new Error('test cancelled tab lookup'));
      else if (stop === 'disconnect')
        backend.serverClosed();
      else
        releasing = backend.callTool('browser_close', {});
      attach({ browserContext: mockBrowserContext, close });

      expect(await closing).toMatchObject({ isError: true });
      await releasing;
      await Context.disposeAll();
      expect(page.close).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  describe('pending downloads', () => {
    it('waits for an in-flight download save before closing the browser context', async () => {
      // A download outlives the tool call that started it (the response even
      // reports it as "still downloading"); the stateless HTTP path disposes
      // the backend's default context the moment the response closes, which
      // used to abort saveAs() and leave the reported file missing/partial.
      const close = vi.fn().mockResolvedValue(undefined);
      (mockBrowserContextFactory.createContext as any).mockResolvedValue({
        browserContext: mockBrowserContext,
        close,
      });
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      await context.newTab();

      let finishDownload = () => {};
      context.trackPendingDownload(new Promise<void>(resolve => finishDownload = resolve));
      expect(context.hasPendingDownloads()).toBe(true);

      const disposing = context.dispose();
      // Give disposal a few turns: it must be parked on the download, not on
      // the factory close.
      for (let i = 0; i < 10; i++)
        await Promise.resolve();
      expect(close).not.toHaveBeenCalled();

      finishDownload();
      await disposing;
      expect(close).toHaveBeenCalledTimes(1);
      expect(context.hasPendingDownloads()).toBe(false);
    });

    it('abandons a stalled download after the 30s cap instead of hanging disposal', async () => {
      vi.useFakeTimers();
      try {
        const close = vi.fn().mockResolvedValue(undefined);
        (mockBrowserContextFactory.createContext as any).mockResolvedValue({
          browserContext: mockBrowserContext,
          close,
        });
        const context = new Context({
          tools: [],
          config: defaultConfig,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        await context.newTab();

        // Never resolves: a download stalled forever must not stall disposal.
        context.trackPendingDownload(new Promise(() => {}));

        const disposing = context.dispose();
        await vi.advanceTimersByTimeAsync(30_000);
        await disposing;
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('signals closeStarting to the factory before waiting out the download drain', async () => {
      // The persistent factory needs the notice AHEAD of the bounded drain:
      // it is what lets a stable-profile successor arriving mid-drain be
      // told apart from a genuinely concurrent context.
      const close = vi.fn().mockResolvedValue(undefined);
      const closeStarting = vi.fn();
      (mockBrowserContextFactory.createContext as any).mockResolvedValue({
        browserContext: mockBrowserContext,
        close,
        closeStarting,
      });
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      await context.newTab();

      let finishDownload = () => {};
      context.trackPendingDownload(new Promise<void>(resolve => finishDownload = resolve));
      const closing = context.closeBrowserContext();
      for (let i = 0; i < 10; i++)
        await Promise.resolve();
      // The notice landed while close() is still parked on the drain.
      expect(closeStarting).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();

      finishDownload();
      await closing;
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('rejects a tool call arriving during the download drain instead of handing out the closing context', async () => {
      // The last tab closing with a download pending starts the bounded drain,
      // but _browserContextPromise used to stay published for its duration: a
      // browser_navigate/browser_tabs call in that window reused the closing
      // context, and its fresh tab was silently torn down when the drain
      // settled. The closing context must be unpublished before the drain so
      // such calls get the existing "being closed" rejection instead.
      const close = vi.fn().mockResolvedValue(undefined);
      (mockBrowserContextFactory.createContext as any).mockResolvedValue({
        browserContext: mockBrowserContext,
        close,
      });
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      await context.newTab();

      let finishDownload = () => {};
      context.trackPendingDownload(new Promise<void>(resolve => finishDownload = resolve));
      // The path _onPageClosed takes when the last tab closes.
      const closing = context.closeBrowserContext();
      // Park the close on the download drain.
      for (let i = 0; i < 10; i++)
        await Promise.resolve();
      expect(close).not.toHaveBeenCalled();

      // A tool call mid-drain must never get a tab in the draining context.
      await expect(context.newTab()).rejects.toThrow('Another browser context is being closed');

      finishDownload();
      await closing;
      expect(close).toHaveBeenCalledTimes(1);

      // Once the close has settled, the next tool call starts a fresh context.
      await context.newTab();
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(2);
    });

    it('logs a failed download save instead of leaving an unhandled rejection', async () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      context.trackPendingDownload(Promise.reject(new Error('canceled')));
      // The tracked rejection settles handled; the set drains.
      await new Promise(resolve => setImmediate(resolve));
      expect(context.hasPendingDownloads()).toBe(false);
      expect(context.takeDownloadErrors()).toEqual(['Failed to save download: canceled']);
      expect(context.takeDownloadErrors()).toEqual([]);
      await context.dispose();
    });

    it('reports a failed save on the next tool response even after its tab closes', async () => {
      const context = new Context({
        tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined, clientInfo: {},
      });
      const page = Object.assign(new EventEmitter(), {
        setDefaultNavigationTimeout: vi.fn(), setDefaultTimeout: vi.fn(), url: () => 'https://fixture.local/',
      });
      mockBrowserContext.newPage = vi.fn(async () => {
        mockBrowserContext.emit('page', page);
        return page;
      });
      await context.newTab();
      expect(context.tabs()).toHaveLength(1);
      vi.spyOn(context, 'outputFile').mockResolvedValue('/tmp/not-created.txt');
      const save = Promise.withResolvers<void>();
      const download = { suggestedFilename: () => 'report.txt', saveAs: vi.fn(() => save.promise) };
      page.emit('download', download);
      await vi.waitFor(() => expect(download.saveAs).toHaveBeenCalledOnce());
      page.emit('close');
      save.reject(new Error('Target page, context or browser has been closed'));
      await vi.waitFor(() => expect(context.hasPendingDownloads()).toBe(false));
      expect(context.currentTab()).toBeUndefined();

      const response = new Response(context, 'browser_snapshot', {});
      // Failed tool handlers skip finish(), just as currentTabOrDie does after
      // a native browser disconnect. Serialization must still report the save.
      expect(() => context.currentTabOrDie()).toThrow('No open pages');
      response.addError('No open pages available');
      const result = response.serialize();
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Failed to save download "report.txt": Target page, context or browser has been closed') });
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('/tmp/not-created.txt') });
      expect(context.takeDownloadErrors()).toEqual([]);
    });

    it('bounds retained download failures and reports omitted errors once', async () => {
      const context = new Context({
        tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined, clientInfo: {},
      });
      for (let i = 0; i < 23; i++)
        context.trackPendingDownload(Promise.reject(new Error('ė'.repeat(5000))), 'report.txt');
      await vi.waitFor(() => expect(context.hasPendingDownloads()).toBe(false));
      const errors = context.takeDownloadErrors();
      expect(errors).toHaveLength(21);
      expect(errors[0]).toContain('[truncated]');
      expect(Buffer.byteLength(errors[0])).toBeLessThan(2048);
      expect(errors[20]).toBe('Omitted 3 additional download failure(s).');
      expect(context.takeDownloadErrors()).toEqual([]);
    });
  });

  describe('shared context observers', () => {
    it('removes its page observers and tab wrappers from the context on close', async () => {
      // A non-isolated CDP context is shared and survives this session's
      // close; the session's 'page' listener and its tabs' page listeners
      // must not — they would keep creating tabs inside a disposed Context
      // and pile up with session churn.
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      const page = createMockPage();
      mockBrowserContext.newPage = vi.fn(async () => {
        mockBrowserContext.emit('page', page);
        return page;
      });
      await context.newTab();
      expect(context.tabs()).toHaveLength(1);
      expect(page.listenerCount('console')).toBeGreaterThan(0);

      await context.closeBrowserContext();

      expect(context.tabs()).toHaveLength(0);
      expect(page.listenerCount('console')).toBe(0);
      expect(mockBrowserContext.listenerCount('page')).toBe(0);
      // A page opened by a sibling after this session closed must not
      // resurrect tabs inside the disposed session.
      mockBrowserContext.emit('page', createMockPage());
      expect(context.tabs()).toHaveLength(0);
    });
  });
});
