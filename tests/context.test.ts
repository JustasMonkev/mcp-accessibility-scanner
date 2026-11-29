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
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveConfig } from '../src/config.js';
import { Context } from '../src/context.js';
import { Response } from '../src/response.js';
import { allTools } from '../src/tools.js';
import tabsTools from '../src/tools/tabs.js';
import type { BrowserContextFactory, ContextHandle } from '../src/browserContextFactory.js';
import { EventEmitter } from 'events';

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

  it('allows a slow remote page to close within the operation timeout', async () => {
    vi.useFakeTimers();
    let closed = false;
    let finishClose = () => {};
    const page = {
      url: () => 'https://example.com',
      close: vi.fn(() => new Promise<void>(resolve => {
        finishClose = () => {
          closed = true;
          resolve();
        };
      })),
      isClosed: vi.fn(() => closed),
    };
    const context = await contextFor(page);

    try {
      const closing = context.closeTab(undefined);
      await vi.advanceTimersByTimeAsync(4000);
      expect(page.close).toHaveBeenCalledTimes(1);

      finishClose();
      await expect(closing).resolves.toBe('https://example.com');
      expect(page.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await context.dispose();
    }
  });

  it('reuses a timed-out close request when another tool call retries', async () => {
    vi.useFakeTimers();
    let closed = false;
    let finishClose = () => {};
    const page = {
      url: () => 'https://example.com',
      close: vi.fn(() => new Promise<void>(resolve => {
        finishClose = () => {
          closed = true;
          resolve();
        };
      })),
      isClosed: vi.fn(() => closed),
    };
    const context = await contextFor(page);

    try {
      const failure = expect(context.closeTab(undefined)).rejects.toThrow('Timed out after 5000ms');
      await vi.advanceTimersByTimeAsync(5000);
      await failure;

      const retry = context.closeTab(undefined);
      expect(page.close).toHaveBeenCalledTimes(1);
      finishClose();
      await expect(retry).resolves.toBe('https://example.com');
    } finally {
      vi.useRealTimers();
      await context.dispose();
    }
  });
});

describe('Context', () => {
  let mockBrowserContextFactory: BrowserContextFactory;
  let mockBrowserContext: any;
  let defaultConfig: Awaited<ReturnType<typeof resolveConfig>>;

  // Like Playwright, a newly opened page is announced through the context's
  // 'page' event before newPage() resolves; that event is what registers its tab.
  function createMockPage() {
    const page = new EventEmitter() as any;
    page.setDefaultNavigationTimeout = vi.fn();
    page.setDefaultTimeout = vi.fn();
    page.url = () => 'about:blank';
    return page;
  }

  function newPageRegisteringTab(browserContext: EventEmitter) {
    return vi.fn(async () => {
      const page = createMockPage();
      browserContext.emit('page', page);
      return page;
    });
  }

  beforeEach(async () => {
    defaultConfig = await resolveConfig({});
    mockBrowserContext = new EventEmitter();
    mockBrowserContext.newPage = newPageRegisteringTab(mockBrowserContext);
    mockBrowserContext.pages = vi.fn().mockReturnValue([]);
    mockBrowserContext.route = vi.fn().mockResolvedValue(undefined);
    mockBrowserContext._stopRecording = vi.fn().mockResolvedValue(undefined);
    mockBrowserContext.tracing = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };

    mockBrowserContextFactory = {
      createContext: vi.fn().mockResolvedValue({
        browserContext: mockBrowserContext,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    };
  });

  afterEach(async () => {
    await Context.disposeAll();
  });

  describe('constructor', () => {
    it('should create context with options', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      expect(context.tools).toEqual([]);
      expect(context.config).toBeDefined();
    });
  });

  describe('tabs', () => {
    it('should return empty array initially', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      expect(context.tabs()).toEqual([]);
    });
  });

  describe('currentTab', () => {
    it('should return undefined when no tabs exist', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      expect(context.currentTab()).toBeUndefined();
    });
  });

  describe('currentTabOrDie', () => {
    it('should throw error when no tabs exist', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      expect(() => context.currentTabOrDie()).toThrow('No open pages available');
    });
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
      const browserTabs = allTools.find(tool => tool.schema.name === 'browser_tabs')!;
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

    it('selects and closes pages that existed before any other tool attached', async () => {
      const browserTabs = tabsTools.find(tool => tool.schema.name === 'browser_tabs')!;
      const second = createMockPage();
      second.bringToFront = vi.fn().mockResolvedValue(undefined);
      second.isClosed = () => false;
      second.close = vi.fn(async () => {
        second.isClosed = () => true;
        second.emit('close', second);
      });
      const first = createMockPage();
      mockBrowserContext.pages = vi.fn().mockReturnValue([first, second]);
      const freshContext = () => new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      const selecting = freshContext();
      await browserTabs.handle(selecting, { action: 'select', index: 1 }, new Response(selecting, 'browser_tabs', {}));
      expect(selecting.currentTab()?.page).toBe(second);
      expect(mockBrowserContext.newPage).not.toHaveBeenCalled();

      const closing = freshContext();
      await browserTabs.handle(closing, { action: 'close', index: 1 }, new Response(closing, 'browser_tabs', {}));
      expect(second.close).toHaveBeenCalled();
      expect(closing.tabs().map(tab => tab.page)).toEqual([first]);
      expect(mockBrowserContext.newPage).not.toHaveBeenCalled();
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

  describe('shared context recorder', () => {
    beforeEach(() => {
      mockBrowserContext.newPage = vi.fn().mockImplementation(async () => {
        const page = new EventEmitter() as any;
        page.setDefaultNavigationTimeout = vi.fn();
        page.setDefaultTimeout = vi.fn();
        page.bringToFront = vi.fn().mockResolvedValue(undefined);
        page.url = () => 'about:blank';
        mockBrowserContext.emit('page', page);
        return page;
      });
    });

    it('multiplexes recorder events so a departing session does not silence the survivor', async () => {
      // Playwright's _startRecording supports one sink per context; a second
      // session used to replace the first session's callbacks, and a closing
      // session left the sink pointing at its disposed Context.
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const log1 = { logUserAction: vi.fn() };
      const log2 = { logUserAction: vi.fn() };
      const makeContext = (sessionLog: any) => new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: () => Promise.resolve(sessionLog),
        clientInfo: {},
      });
      const context1 = makeContext(log1);
      await context1.newTab();

      // A page owned by session 1 arrives before session 2 joins.
      const page = new EventEmitter() as any;
      page.setDefaultNavigationTimeout = vi.fn();
      page.setDefaultTimeout = vi.fn();
      page.url = () => 'about:blank';
      mockBrowserContext.emit('page', page);

      const context2 = makeContext(log2);
      await context2.newTab();

      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1);
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];

      // Session 2 leaves; the shared context (and session 1) live on.
      await context2.closeBrowserContext();
      sink.actionAdded(page, { action: { name: 'click' } }, 'await page.click();');

      expect(log1.logUserAction).toHaveBeenCalledTimes(1);
      expect(log2.logUserAction).not.toHaveBeenCalled();
    });

    it('keeps the surviving session logging on a page a departed sibling also wrapped', async () => {
      // Both sessions wrap the same shared page; the departing one used to
      // delete the global page→tab entry it had overwritten, leaving the
      // survivor's recorder events without a tab to log against.
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const log1 = { logUserAction: vi.fn() };
      const log2 = { logUserAction: vi.fn() };
      const makeContext = (sessionLog: any) => new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: () => Promise.resolve(sessionLog),
        clientInfo: {},
      });
      const context1 = makeContext(log1);
      await context1.newTab();
      const context2 = makeContext(log2);
      await context2.newTab();

      const page = new EventEmitter() as any;
      page.setDefaultNavigationTimeout = vi.fn();
      page.setDefaultTimeout = vi.fn();
      page.url = () => 'about:blank';
      mockBrowserContext.emit('page', page);

      await context2.closeBrowserContext();
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];
      sink.actionAdded(page, { action: { name: 'click' } }, 'await page.click();');

      expect(log1.logUserAction).toHaveBeenCalledTimes(1);
      expect(log2.logUserAction).not.toHaveBeenCalled();
    });

    it('suppresses recorder events for every session while a sibling runs a tool', async () => {
      vi.useFakeTimers();
      // The recorder cannot attribute a DOM event to the session that caused
      // it, so a tool call in one session must not be recorded as another
      // session's user action.
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const log1 = { logUserAction: vi.fn() };
      const log2 = { logUserAction: vi.fn() };
      const makeContext = (sessionLog: any) => new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: () => Promise.resolve(sessionLog),
        clientInfo: {},
      });
      const context1 = makeContext(log1);
      await context1.newTab();
      const context2 = makeContext(log2);
      await context2.newTab();

      const page = new EventEmitter() as any;
      page.setDefaultNavigationTimeout = vi.fn();
      page.setDefaultTimeout = vi.fn();
      page.url = () => 'about:blank';
      mockBrowserContext.emit('page', page);

      const sink = mockBrowserContext._startRecording.mock.calls[0][1];
      const endToolCall = context1.beginToolCall('browser_click');
      sink.actionAdded(page, { action: { name: 'click' } }, 'await page.click();');
      expect(log1.logUserAction).not.toHaveBeenCalled();
      expect(log2.logUserAction).not.toHaveBeenCalled();

      endToolCall();
      await vi.advanceTimersByTimeAsync(501);
      sink.actionAdded(page, { action: { name: 'click' } }, 'await page.click();');
      expect(log1.logUserAction).toHaveBeenCalledTimes(1);
      expect(log2.logUserAction).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it('records its own tool actions but not a sibling session\'s actions', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const makeContext = () => new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      const context1 = makeContext();
      const context2 = makeContext();
      await context1.startRecordingOnCurrentTab();
      await context2.startRecordingOnCurrentTab();
      expect(mockBrowserContext._startRecording.mock.calls[0][0]).toEqual({ language: 'javascript' });
      // Playwright rejects a second programmatic recording on the same client
      // context, so the shared hub must not restart an armed recorder.
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1);
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];

      const endContext1Tool = context1.beginToolCall('browser_click');
      sink.actionAdded({} as any, { action: { name: 'click' } }, 'await page.getByText(\'One\').click();');
      endContext1Tool();

      expect(await context1.stopRecording()).toEqual(["await page.getByText('One').click();"]);
      expect(mockBrowserContext._stopRecording).not.toHaveBeenCalled();
      expect(await context2.stopRecording()).toEqual([]);
      expect(mockBrowserContext._stopRecording).toHaveBeenCalledTimes(1);
    });

    it('keeps a sibling tool action excluded through the recorder buffer', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const makeContext = () => new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        const recordingContext = makeContext();
        const siblingContext = makeContext();
        await recordingContext.startRecordingOnCurrentTab();
        await siblingContext.newTab();
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];

        const endSiblingTool = siblingContext.beginToolCall('browser_click');
        endSiblingTool();
        await vi.advanceTimersByTimeAsync(499);
        sink.actionAdded({} as any, { action: { name: 'click', button: 'left' } }, 'sibling action');
        sink.actionAdded({} as any, { action: { name: 'press' } }, 'manual press');

        const stopping = recordingContext.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual(['manual press']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not suppress user actions while a sibling controls recording', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const makeContext = () => new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      const recordingContext = makeContext();
      const siblingContext = makeContext();
      await recordingContext.startRecordingOnCurrentTab();
      await siblingContext.newTab();
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];

      const endControlCall = siblingContext.beginToolCall('browser_start_recording');
      sink.actionAdded({} as any, { action: { name: 'click', button: 'left' } }, 'manual click');
      endControlCall();

      expect(await recordingContext.stopRecording()).toEqual(['manual click']);
    });

    it('keeps generated assertions executable for recordings and session logs', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const sessionLog = { logUserAction: vi.fn() };
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: () => Promise.resolve(sessionLog),
        clientInfo: {},
      });
      await context.startRecordingOnCurrentTab();
      const page = new EventEmitter() as any;
      page.setDefaultNavigationTimeout = vi.fn();
      page.setDefaultTimeout = vi.fn();
      page.url = () => 'about:blank';
      mockBrowserContext.emit('page', page);
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];
      sink.actionAdded(page, { name: 'assertVisible', selector: 'text=Done', signals: [] }, '// await expect(page.getByText(\'Done\')).toBeVisible();');

      expect(await context.stopRecording()).toEqual([
        "const { expect } = require('playwright/test');",
        "await expect(page.getByText('Done')).toBeVisible();",
      ]);
      expect(sessionLog.logUserAction).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'assertVisible' }),
          expect.anything(),
          "const { expect } = require('playwright/test');\nawait expect(page.getByText('Done')).toBeVisible();",
          false,
      );
    });

    it('updates session-log actions with signal-generated code', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const sessionLog = { logUserAction: vi.fn() };
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: () => Promise.resolve(sessionLog),
        clientInfo: {},
      });
      await context.newTab();
      const page = new EventEmitter() as any;
      page.setDefaultNavigationTimeout = vi.fn();
      page.setDefaultTimeout = vi.fn();
      page.url = () => 'about:blank';
      mockBrowserContext.emit('page', page);
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];
      const action = { name: 'click', selector: 'text=Open', button: 'left', signals: [] };
      sink.actionAdded(page, action, "await page.getByText('Open').click();");
      sink.signalAdded(page, { name: 'popup', popupAlias: '1' }, "const page1Promise = page.waitForEvent('popup');\nawait page.getByText('Open').click();");

      expect(sessionLog.logUserAction).toHaveBeenLastCalledWith(
          action,
          expect.anything(),
          "const page1Promise = page.waitForEvent('popup');\nawait page.getByText('Open').click();",
          true,
      );
    });

    it('applies late recorder edits and signals only to the last eligible action on the originating page', async () => {
      vi.useFakeTimers();
      const op = fc.record({ page: fc.integer({ min: 0, max: 2 }), kind: fc.constantFrom('manual', 'sibling', 'update', 'signal', 'emptySignal') });
      try {
        await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 35 }), async operations => {
          const recording = new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
          const sibling = new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
          mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
          try {
            const starting = recording.startRecordingOnCurrentTab();
            await vi.advanceTimersByTimeAsync(501);
            await starting;
            await expect(recording.startRecordingOnCurrentTab()).rejects.toThrow('already in progress');
            await sibling.newTab();
            const pages = Array.from({ length: 3 }, () => createMockPage());
            for (const page of pages)
              mockBrowserContext.emit('page', page);
            const sink = mockBrowserContext._startRecording.mock.calls[0][1];
            const expected: string[] = [];
            const editable = new Map<number, number>();
            for (const [i, { page, kind }] of operations.entries()) {
              const code = 'action-' + i;
              const action = { name: 'fill', selector: 'input', text: code };
              const prior = editable.get(page);
              if (kind === 'manual' || kind === 'sibling') {
                const release = kind === 'sibling' ? sibling.beginToolCall('browser_fill_form') : undefined;
                sink.actionAdded(pages[page], action, code);
                if (release) {
                  release();
                  editable.delete(page);
                  await vi.advanceTimersByTimeAsync(501);
                } else {
                  editable.set(page, expected.length);
                  expected.push(code);
                }
              } else {
                if (kind === 'update')
                  sink.actionUpdated(pages[page], action, code);
                else
                  sink.signalAdded(pages[page], { name: 'popup', popupAlias: '1' }, kind === 'signal' ? code : '');
                if (prior !== undefined && kind !== 'emptySignal')
                  expected[prior] = code;
              }
            }
            const stopped = recording.stopRecording();
            await vi.advanceTimersByTimeAsync(501);
            expect(await stopped).toEqual(expected);
            expect(await recording.stopRecording()).toBeUndefined();
          } finally {
            await recording.dispose();
            await sibling.dispose();
          }
        }), { numRuns: 20, examples: [[[
          { page: 0, kind: 'manual' }, { page: 1, kind: 'manual' }, { page: 0, kind: 'signal' },
          { page: 0, kind: 'sibling' }, { page: 1, kind: 'update' }, { page: 0, kind: 'update' },
        ]]] });
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores signals whose initial action was suppressed', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const sessionLog = { logUserAction: vi.fn() };
        const config = await resolveConfig({});
        const recordingContext = new Context({
          tools: [],
          config,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: () => Promise.resolve(sessionLog),
          clientInfo: {},
        });
        const siblingContext = new Context({
          tools: [],
          config,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        const starting = recordingContext.startRecordingOnCurrentTab();
        await vi.advanceTimersByTimeAsync(500);
        await starting;
        await siblingContext.newTab();
        const createPage = (url: string) => Object.assign(new EventEmitter(), {
          setDefaultNavigationTimeout: vi.fn(),
          setDefaultTimeout: vi.fn(),
          url: () => url,
        });
        const page = createPage('about:blank');
        mockBrowserContext.emit('page', page);
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];
        const manualAction = { name: 'fill', selector: '#query', text: 'manual' };
        sink.actionAdded(page, manualAction, 'manual fill');

        const endSiblingTool = siblingContext.beginToolCall('browser_fill_form');
        sink.actionAdded(page, { name: 'fill', selector: '#query', text: 'tool' }, 'suppressed fill');
        endSiblingTool();
        await vi.advanceTimersByTimeAsync(501);
        sink.signalAdded(page, { name: 'popup', popupAlias: '1' }, 'late suppressed popup');
        sink.signalAdded(page, { name: 'navigation', url: 'https://tool.example/' }, 'late suppressed navigation');
        const standalonePage = createPage('https://standalone.example/');
        mockBrowserContext.emit('page', standalonePage);
        sink.signalAdded(standalonePage, { name: 'navigation', url: 'https://standalone.example/' }, '');

        const stopping = recordingContext.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual(['manual fill']);
        expect(sessionLog.logUserAction).toHaveBeenCalledTimes(2);
        expect(sessionLog.logUserAction).toHaveBeenNthCalledWith(1, manualAction, expect.anything(), 'manual fill', false);
        expect(sessionLog.logUserAction).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ name: 'navigate', url: 'https://standalone.example/' }),
            expect.anything(),
            "await page.goto('https://standalone.example/');",
            false,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('replaces coalesced fills in recordings and session logs', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const sessionLog = { logUserAction: vi.fn() };
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: () => Promise.resolve(sessionLog),
          clientInfo: {},
        });
        const starting = context.startRecordingOnCurrentTab();
        await vi.advanceTimersByTimeAsync(500);
        await starting;
        const page = new EventEmitter() as any;
        page.setDefaultNavigationTimeout = vi.fn();
        page.setDefaultTimeout = vi.fn();
        page.url = () => 'about:blank';
        mockBrowserContext.emit('page', page);
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];
        const initial = { name: 'fill', selector: '#query', text: 'a', signals: [] };
        const updated = { ...initial, text: 'answer' };

        sink.actionAdded(page, initial, "await page.locator('#query').fill('a');");
        sink.actionAdded({} as any, { name: 'press', selector: '#other' }, "await page.locator('#other').press('Enter');");
        sink.actionUpdated(page, updated, "await page.locator('#query').fill('answer');");

        const stopping = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual([
          "await page.locator('#query').fill('answer');",
          "await page.locator('#other').press('Enter');",
        ]);
        expect(sessionLog.logUserAction).toHaveBeenLastCalledWith(
            updated,
            expect.anything(),
            "await page.locator('#query').fill('answer');",
            true,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not apply an update whose initial action was suppressed', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const makeContext = () => new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        const recordingContext = makeContext();
        const siblingContext = makeContext();
        await recordingContext.startRecordingOnCurrentTab();
        await siblingContext.newTab();
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];
        const page = {} as any;
        sink.actionAdded(page, { name: 'fill', selector: '#query' }, 'manual fill');

        const endSiblingTool = siblingContext.beginToolCall('browser_fill_form');
        sink.actionAdded(page, { name: 'fill', selector: '#query' }, 'suppressed fill');
        endSiblingTool();
        await vi.advanceTimersByTimeAsync(501);
        sink.actionUpdated(page, { name: 'fill', selector: '#query' }, 'late suppressed update');

        const stopping = recordingContext.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual(['manual fill']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('starts a fresh recording after stop', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      await context.startRecordingOnCurrentTab();
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];
      const page = {} as any;
      sink.actionAdded(page, { action: { name: 'click' } }, 'old code');

      expect(await context.stopRecording()).toEqual(['old code']);

      await context.startRecordingOnCurrentTab();
      sink.actionAdded({} as any, { action: { name: 'fill' } }, 'new code');
      expect(await context.stopRecording()).toEqual(['new code']);
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);
    });

    it('returns captured actions when recorder standby fails', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      mockBrowserContext._stopRecording = vi.fn().mockRejectedValue(new Error('browser disconnected'));
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      await context.startRecordingOnCurrentTab();
      const sink = mockBrowserContext._startRecording.mock.calls[0][1];
      sink.actionAdded({} as any, { name: 'press', signals: [] }, "await page.press('Enter');");

      await expect(context.stopRecording()).resolves.toEqual(["await page.press('Enter');"]);
    });

    it('re-arms an idle hub when a session logger joins', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const recordingContext = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      await recordingContext.startRecordingOnCurrentTab();
      await recordingContext.stopRecording();
      expect(mockBrowserContext._stopRecording).toHaveBeenCalledTimes(1);

      const loggingContext = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: () => Promise.resolve({ logUserAction: vi.fn() } as any),
        clientInfo: {},
      });
      await loggingContext.newTab();
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);
    });

    it('re-arms only after an idle recorder has reached standby', async () => {
      vi.useFakeTimers();
      try {
        let finishStandby: () => void;
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        mockBrowserContext._stopRecording = vi.fn().mockImplementation(() => new Promise<void>(resolve => { finishStandby = resolve; }));
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        await context.startRecordingOnCurrentTab();
        const firstStop = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        expect(mockBrowserContext._stopRecording).toHaveBeenCalledTimes(1);

        const secondStart = context.startRecordingOnCurrentTab();
        await vi.advanceTimersByTimeAsync(500);
        expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1);
        finishStandby!();
        await firstStop;
        await secondStart;
        expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);

        const secondStop = context.stopRecording();
        finishStandby = () => {};
        mockBrowserContext._stopRecording.mockResolvedValue(undefined);
        await vi.advanceTimersByTimeAsync(500);
        await secondStop;
      } finally {
        vi.useRealTimers();
      }
    });

    it('declares recorded aliases from their original page indices and replays wrapped assertions after an earlier tab closes', async () => {
      vi.useFakeTimers();
      try {
        await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 20 }), fc.string({ maxLength: 12 }), async (index, suffix, title) => {
          const pages = Array.from({ length: index + 1 }, () => {
            const page = createMockPage();
            page.bringToFront = async () => {};
            return page;
          });
          mockBrowserContext.pages.mockReturnValue(pages);
          mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
          const context = new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
          try {
            const starting = context.startRecordingOnCurrentTab();
            await vi.advanceTimersByTimeAsync(501);
            await starting;
            const sink = mockBrowserContext._startRecording.mock.calls[0][1];
            const alias = 'page' + suffix;
            sink.actionAdded(pages[0], { name: 'fill' }, 'await page.fill(' + JSON.stringify('const ' + alias + ' =') + ');');
            sink.actionAdded(pages[0], { name: 'closePage' }, 'await page.close();');
            mockBrowserContext.pages.mockReturnValue(pages.slice(1));
            sink.actionAdded(pages[index], { name: 'assertTitle' }, '// await expect(' + alias + ').toHaveTitle(' + JSON.stringify(title) + ');');
            const stop = context.stopRecording();
            await vi.advanceTimersByTimeAsync(500);
            const replay = (await stop)!.join('\n');
            const replayPages = [...pages];
            const check = vi.fn();
            const require = () => ({ expect: (page: object) => ({ toHaveTitle: (text: string) => check(page, text) }) });
            await new Function('page', 'context', 'require', 'return (async () => {\n' + replay + '\n})();')({
              fill: () => {}, close: () => replayPages.shift(),
            }, { pages: () => replayPages }, require);
            expect(check).toHaveBeenCalledExactlyOnceWith(pages[index], title);
          } finally {
            await context.dispose();
          }
        }), { numRuns: 16 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps page declarations when recording starts before or after a tab opens', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        await context.startRecordingOnCurrentTab();
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];
        const firstPage = {} as any;
        const secondPage = {} as any;
        mockBrowserContext.pages.mockReturnValue([firstPage, secondPage]);
        sink.actionAdded(firstPage, { name: 'click', signals: [] }, "await page.getByText('page1.example').click();");
        sink.actionAdded(secondPage, { name: 'openPage', signals: [], url: 'about:blank' }, 'const page1 = await context.newPage();');
        sink.actionAdded(secondPage, { name: 'click', signals: [] }, "await page1.getByText('Next').click();");

        let stopping = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual([
          "await page.getByText('page1.example').click();",
          'const page1 = await context.newPage();',
          "await page1.getByText('Next').click();",
        ]);

        const starting = context.startRecordingOnCurrentTab();
        await vi.advanceTimersByTimeAsync(500);
        await starting;
        sink.actionAdded(firstPage, { name: 'closePage', signals: [] }, 'await page.close();');
        mockBrowserContext.pages.mockReturnValue([secondPage]);
        sink.actionAdded(secondPage, { name: 'assertTitle', signals: [] }, "await expect(page1).toHaveTitle('Still here');");

        stopping = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual([
          'const page1 = context.pages()[1];',
          'await page.close();',
          "const { expect } = require('playwright/test');",
          "await expect(page1).toHaveTitle('Still here');",
        ]);

        const thirdPage = {} as any;
        const restarting = context.startRecordingOnCurrentTab();
        await vi.advanceTimersByTimeAsync(500);
        await restarting;
        mockBrowserContext.pages.mockReturnValue([firstPage, thirdPage]);
        sink.actionAdded(thirdPage, { name: 'click', signals: [] }, "await page2.getByText('const page2 = ').click();");

        stopping = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual([
          'const page2 = context.pages()[1];',
          "await page2.getByText('const page2 = ').click();",
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores empty signal code from an earlier tab', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        await context.startRecordingOnCurrentTab();
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];
        const firstPage = {} as any;
        const secondPage = {} as any;
        sink.actionAdded(firstPage, { name: 'click', signals: [] }, 'first action');
        sink.actionAdded(secondPage, { name: 'click', signals: [] }, 'second action');
        sink.signalAdded(firstPage, { name: 'popup', popupAlias: '1' }, '');

        const stopping = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual(['first action', 'second action']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not include an action buffered before a repeated start', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        await context.startRecordingOnCurrentTab();
        let stopping = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await stopping;

        const sink = mockBrowserContext._startRecording.mock.calls[0][1];
        const starting = context.startRecordingOnCurrentTab();
        await vi.advanceTimersByTimeAsync(499);
        sink.actionAdded({} as any, { action: { name: 'click' } }, 'before start');
        await vi.advanceTimersByTimeAsync(1);
        await starting;
        sink.actionAdded({} as any, { action: { name: 'click' } }, 'after start');

        stopping = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual(['after start']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a last-tab close action until recording is stopped', async () => {
      vi.useFakeTimers();
      try {
        const page = new EventEmitter() as any;
        page.setDefaultNavigationTimeout = vi.fn();
        page.setDefaultTimeout = vi.fn();
        page.bringToFront = vi.fn().mockResolvedValue(undefined);
        page.url = () => 'about:blank';
        mockBrowserContext.pages.mockReturnValue([page]);
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const close = vi.fn().mockResolvedValue(undefined);
        (mockBrowserContextFactory.createContext as any).mockResolvedValue({ browserContext: mockBrowserContext, close });
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        await context.startRecordingOnCurrentTab();
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];

        const stopping = context.stopRecording();
        page.emit('close');
        await vi.advanceTimersByTimeAsync(0);
        sink.actionAdded(page, { action: { name: 'closePage' } }, 'await page.close();');
        expect(close).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual(['await page.close();']);
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      } finally {
        vi.useRealTimers();
      }
    });

    it('waits for an in-flight recording stop before closing the browser', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const close = vi.fn().mockResolvedValue(undefined);
        (mockBrowserContextFactory.createContext as any).mockResolvedValue({ browserContext: mockBrowserContext, close });
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        await context.startRecordingOnCurrentTab();
        const sink = mockBrowserContext._startRecording.mock.calls[0][1];

        const stopping = context.stopRecording();
        const closing = context.closeBrowserContext();
        await vi.advanceTimersByTimeAsync(499);
        sink.actionAdded({} as any, { action: { name: 'click', button: 'left' } }, 'last action');
        expect(close).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await expect(stopping).resolves.toEqual(['last action']);
        await closing;
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('closes a last-tab context when recorder startup fails', async () => {
      const page = new EventEmitter() as any;
      page.setDefaultNavigationTimeout = vi.fn();
      page.setDefaultTimeout = vi.fn();
      page.bringToFront = vi.fn().mockResolvedValue(undefined);
      page.url = () => 'about:blank';
      mockBrowserContext.pages.mockReturnValue([page]);
      let rejectEnable: (error: Error) => void;
      mockBrowserContext._startRecording = vi.fn().mockImplementation(() => new Promise((_, reject) => { rejectEnable = reject; }));
      const close = vi.fn().mockResolvedValue(undefined);
      (mockBrowserContextFactory.createContext as any).mockResolvedValue({ browserContext: mockBrowserContext, close });
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      const starting = context.startRecordingOnCurrentTab();
      await vi.waitFor(() => expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1));
      page.emit('close');
      rejectEnable!(new Error('recorder unavailable'));

      await expect(starting).rejects.toThrow('recorder unavailable');
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    });

    it('rejects a second recording while one is active', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      await context.startRecordingOnCurrentTab();

      await expect(context.startRecordingOnCurrentTab()).rejects.toThrow('Recording is already in progress');
    });

    it('reserves a focused start and lets an overlapping stop wait for it', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });
        let releaseTab: () => void;
        const tabReady = new Promise<void>(resolve => releaseTab = resolve);
        const bringToFront = vi.fn().mockResolvedValue(undefined);
        vi.spyOn(context, 'ensureTab').mockImplementation(async () => {
          await tabReady;
          return { page: { bringToFront } } as any;
        });

        const first = context.startRecordingOnCurrentTab();
        await expect(context.startRecordingOnCurrentTab()).rejects.toThrow('Recording is already in progress');
        const stopping = context.stopRecording();
        expect(context.ensureTab).toHaveBeenCalledTimes(1);

        releaseTab!();
        await first;
        await vi.advanceTimersByTimeAsync(500);
        await expect(stopping).resolves.toEqual([]);
        expect(bringToFront).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('releases a focused start reservation when tab focus fails', async () => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });
      vi.spyOn(context, 'ensureTab')
          .mockResolvedValueOnce({ page: { bringToFront: vi.fn().mockRejectedValue(new Error('page closed')) } } as any)
          .mockResolvedValueOnce({ page: { bringToFront: vi.fn().mockResolvedValue(undefined) } } as any);

      const starting = context.startRecordingOnCurrentTab();
      const stopping = context.stopRecording();
      await expect(starting).rejects.toThrow('page closed');
      await expect(stopping).resolves.toBeUndefined();
      await expect(context.startRecordingOnCurrentTab()).resolves.toBeUndefined();
    });

    it('flushes only buffered clicks, closes and navigations during the final recorder window', async () => {
      vi.useFakeTimers();
      const event = fc.constantFrom('click', 'right-click', 'press', 'navigate', 'closePage');
      try {
        await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 12 }), fc.integer({ min: 0, max: 499 }), async (events, elapsed) => {
          mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
          const context = new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
          try {
            const start = context.startRecordingOnCurrentTab();
            await vi.advanceTimersByTimeAsync(501);
            await start;
            const sink = mockBrowserContext._startRecording.mock.calls[0][1];
            const stopping = context.stopRecording();
            await vi.advanceTimersByTimeAsync(elapsed);
            for (const [i, kind] of events.entries()) {
              const action = kind === 'right-click' ? { name: 'click', button: 'right' } : { name: kind, button: 'left' };
              sink.actionAdded({}, { action }, kind + i);
            }
            await vi.advanceTimersByTimeAsync(500 - elapsed);
            sink.actionAdded({}, { name: 'click', button: 'left' }, 'after flush');
            const accepted = events.flatMap((kind, i) => ['click', 'closePage', 'navigate'].includes(kind) ? [kind + i] : []);
            expect(await stopping).toEqual(accepted);
          } finally {
            await context.dispose();
          }
        }), { numRuns: 16, examples: [[['press', 'click'], 499]] });
      } finally {
        vi.useRealTimers();
      }
    });

    it('delivers each generation of a restarting recorder its own actions while previous stops flush', async () => {
      vi.useFakeTimers();
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
      try {
        await fc.assert(fc.asyncProperty(fc.array(fc.stringMatching(/^[a-z]{1,12}$/), { minLength: 2, maxLength: 5 }), async labels => {
          const context = new Context({
            tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {},
          });
          try {
            const started = context.startRecordingOnCurrentTab();
            await vi.advanceTimersByTimeAsync(500);
            await started;
            for (const [index, label] of labels.entries()) {
              const sink = mockBrowserContext._startRecording.mock.lastCall[1];
              sink.actionAdded({}, { action: { name: 'click' } }, `action-${index}-${label}`);
              const stopping = context.stopRecording();
              const restarting = index + 1 < labels.length ? context.startRecordingOnCurrentTab() : undefined;
              await vi.advanceTimersByTimeAsync(500);
              expect(await stopping).toEqual([`action-${index}-${label}`]);
              await restarting;
            }
          } finally {
            const disposed = context.dispose();
            await vi.advanceTimersByTimeAsync(500);
            await disposed;
          }
        }), { numRuns: 12 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not let an in-flight stop remove a replacement recording', async () => {
      vi.useFakeTimers();
      try {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const context = new Context({
          tools: [],
          config: { timeouts: {} } as any,
          browserContextFactory: mockBrowserContextFactory,
          sessionLog: undefined,
          clientInfo: {},
        });

        await context.startRecordingOnCurrentTab();
        const firstStop = context.stopRecording();
        const secondStart = context.startRecordingOnCurrentTab();
        await vi.advanceTimersByTimeAsync(500);
        await secondStart;
        await firstStop;

        const sink = mockBrowserContext._startRecording.mock.calls[0][1];
        sink.actionAdded({} as any, { action: { name: 'click' } }, 'replacement action');
        const secondStop = context.stopRecording();
        await vi.advanceTimersByTimeAsync(500);
        await expect(secondStop).resolves.toEqual(['replacement action']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('requires a browser session for recording in a stateless default context', async () => {
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
        browserSession: true,
      });

      await expect(context.startRecordingOnCurrentTab()).rejects.toThrow(/browserSessionId/);
      await expect(context.stopRecording()).rejects.toThrow(/browserSessionId/);
      expect(mockBrowserContextFactory.createContext).not.toHaveBeenCalled();
    });

    it('rejects a context missing the stop hook before starting a recording', async () => {
      mockBrowserContext._startRecording = vi.fn();
      delete mockBrowserContext._stopRecording;
      const context = new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: async () => ({ logUserAction: vi.fn() }) as any,
        clientInfo: {},
      });

      await expect(context.newTab()).rejects.toThrow('does not support input recording');
      expect(mockBrowserContext._startRecording).not.toHaveBeenCalled();
    });

    it('makes a joining session wait for the in-flight recorder enablement and share its failure', async () => {
      // The first session stores the hub before _startRecording resolves; a
      // session joining meanwhile must not report recording ready while the
      // one enablement is still in flight — and must fail with it, not run
      // unrecorded.
      let rejectEnable: (error: Error) => void;
      mockBrowserContext._startRecording = vi.fn().mockImplementation(() => new Promise((_, reject) => { rejectEnable = reject; }));
      const makeContext = () => new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: async () => ({ logUserAction: vi.fn() }) as any,
        clientInfo: {},
      });
      const pending1 = makeContext().newTab();
      const pending2 = makeContext().newTab();

      await vi.waitFor(() => expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1));
      rejectEnable!(new Error('recorder unavailable'));

      await expect(pending1).rejects.toThrow('recorder unavailable');
      await expect(pending2).rejects.toThrow('recorder unavailable');
    });

    it('retries recorder enablement after a failed one instead of caching the dead hub', async () => {
      // A failed _startRecording left the hub cached: every later session
      // skipped enablement and silently produced no user-action recording.
      mockBrowserContext._startRecording = vi.fn()
          .mockRejectedValueOnce(new Error('recorder unavailable'))
          .mockResolvedValueOnce(undefined);
      const makeContext = () => new Context({
        tools: [],
        config: { timeouts: {} } as any,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: async () => ({ logUserAction: vi.fn() }) as any,
        clientInfo: {},
      });
      await expect(makeContext().newTab()).rejects.toThrow('recorder unavailable');

      await makeContext().newTab();

      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);
    });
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

    it.each(['ensureTab', 'newTab'] as const)('%s does not open a page once disposal began during attachment', async method => {
      const attached = Promise.withResolvers<{ browserContext: any, close: () => Promise<void> }>();
      const close = vi.fn().mockResolvedValue(undefined);
      vi.mocked(mockBrowserContextFactory.createContext).mockReturnValue(attached.promise);
      const context = createContext();
      const pending = context[method]();
      const disposed = context.dispose();
      attached.resolve({ browserContext: mockBrowserContext, close });
      await expect(pending).rejects.toThrow('closed while a tab was being opened');
      await disposed;
      expect(mockBrowserContext.newPage).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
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
          const calls = contexts.map(context => context.beginToolCall('browser_click'));
          for (const i of order.map((_, i) => i).sort((a, b) => order[a] - order[b])) {
            await vi.advanceTimersByTimeAsync(2 * timeout);
            expect(close).not.toHaveBeenCalled();
            calls[i]();
            calls[i]();
          }
          await vi.advanceTimersByTimeAsync(timeout - 1);
          expect(close).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(close).toHaveBeenCalledTimes(contexts.length);
          expect(mockBrowserContext.listenerCount('page')).toBe(0);
        } finally {
          await Promise.all(contexts.map(context => context.dispose()));
        }
      }), { numRuns: 12, examples: [[[2, 1], 1000]] });
    });

    it('keeps shared clients alive through overlapping tools and waits one idle window after the final completion', async () => {
      const first = await createContext();
      const second = await createContext();
      await first.ensureTab();
      await second.ensureTab();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(900);
      const endFirst = second.beginToolCall('browser_click');
      const endSecond = second.beginToolCall('browser_click');
      await vi.advanceTimersByTimeAsync(10_000);
      endSecond();
      endSecond();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).not.toHaveBeenCalled();
      endFirst();
      await vi.advanceTimersByTimeAsync(999);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      expect(mockBrowserContext.listenerCount('page')).toBe(0);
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

  describe('isRunningTool', () => {
    it('should return false initially', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      expect(context.isRunningTool()).toBe(false);
    });

    it('should return true when tool is running', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      context.beginToolCall('test_tool');
      expect(context.isRunningTool()).toBe(true);
    });

    it('should return false after tool completes', () => {
      const context = new Context({
        tools: [],
        config: defaultConfig,
        browserContextFactory: mockBrowserContextFactory,
        sessionLog: undefined,
        clientInfo: {},
      });

      const endToolCall = context.beginToolCall('test_tool');
      endToolCall();
      expect(context.isRunningTool()).toBe(false);
    });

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
        const tool = allTools.find(candidate => candidate.schema.name === name)!;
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
          claim.release();
          await update();
          for (const page of pages)
            expect(page[setter]).toHaveBeenCalledWith(timeout);
        } finally {
          await Promise.all([owner.dispose(), other.dispose()]);
        }
      }), { numRuns: 16, examples: [[[2, 1], 65000, true]] });
    });

    it('rejects timeout updates when any shared tab is claimed without mutating earlier tabs', async () => {
      const [{ default: tabsTools }, { Response }] = await Promise.all([
        import('../src/tools/tabs.js'),
        import('../src/response.js'),
      ]);
      const navTimeoutTool = tabsTools.find(t => t.schema.name === 'browser_navigation_timeout')!;
      const defaultTimeoutTool = tabsTools.find(t => t.schema.name === 'browser_default_timeout')!;
      const unclaimedPage = createMockPage();
      const claimedPage = createMockPage();
      mockBrowserContext.pages.mockReturnValue([unclaimedPage, claimedPage]);
      const createContext = () => new Context({ tools: [], config: defaultConfig, browserContextFactory: mockBrowserContextFactory, sessionLog: undefined, clientInfo: {} });
      const owner = createContext();
      const other = createContext();
      await owner.ensureTab();
      await other.ensureTab();
      unclaimedPage.setDefaultNavigationTimeout = vi.fn();
      unclaimedPage.setDefaultTimeout = vi.fn();
      claimedPage.setDefaultNavigationTimeout = vi.fn();
      claimedPage.setDefaultTimeout = vi.fn();
      const inCall = <T>(context: Context, name: string, work: () => Promise<T>) => {
        const end = context.beginToolCall(name);
        return context.runToolCall(end, work).finally(end);
      };

      const claim = owner.claimPage('scan_page_matrix', claimedPage);
      expect(other.tabs().map(tab => tab.page)).toEqual([unclaimedPage, claimedPage]);
      await expect(inCall(other, 'browser_navigation_timeout', async () => {
        await navTimeoutTool.handle(other, { timeout: 65000 }, new Response(other, 'browser_navigation_timeout', { timeout: 65000 }));
      })).rejects.toThrow('Tool "browser_navigation_timeout" is busy because "scan_page_matrix", started by another client sharing this browser, requires exclusive access to this page');
      await expect(inCall(other, 'browser_default_timeout', async () => {
        await defaultTimeoutTool.handle(other, { timeout: 65000 }, new Response(other, 'browser_default_timeout', { timeout: 65000 }));
      })).rejects.toThrow('Tool "browser_default_timeout" is busy because "scan_page_matrix", started by another client sharing this browser, requires exclusive access to this page');
      expect(unclaimedPage.setDefaultNavigationTimeout).not.toHaveBeenCalled();
      expect(claimedPage.setDefaultNavigationTimeout).not.toHaveBeenCalled();
      expect(unclaimedPage.setDefaultTimeout).not.toHaveBeenCalled();
      expect(claimedPage.setDefaultTimeout).not.toHaveBeenCalled();
      await inCall(other, 'browser_emulate_media', async () => other.currentTabOrDie());

      claim.release();
      await inCall(other, 'browser_navigation_timeout', async () => {
        await navTimeoutTool.handle(other, { timeout: 65000 }, new Response(other, 'browser_navigation_timeout', { timeout: 65000 }));
      });
      await inCall(other, 'browser_default_timeout', async () => {
        await defaultTimeoutTool.handle(other, { timeout: 65000 }, new Response(other, 'browser_default_timeout', { timeout: 65000 }));
      });
      expect(unclaimedPage.setDefaultNavigationTimeout).toHaveBeenCalledWith(65000);
      expect(claimedPage.setDefaultNavigationTimeout).toHaveBeenCalledWith(65000);
      expect(unclaimedPage.setDefaultTimeout).toHaveBeenCalledWith(65000);
      expect(claimedPage.setDefaultTimeout).toHaveBeenCalledWith(65000);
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
