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
import { createMockBrowserContext, createMockPage, mockContextHandle } from './contextHarness.js';

describe('closePage', () => {
  type CloseablePage = { url: () => string; close: () => Promise<void>; isClosed: () => boolean };
  const browserContextFactory: BrowserContextFactory = {
    createContext: async () => { throw new Error('Not used by closeTab tests.'); },
  };
  const contextFor = async (page: CloseablePage, timeout = 5000) => {
    const context = new Context({ tools: [], config: await resolveConfig({}), browserContextFactory, sessionLog: undefined, clientInfo: {} });
    const tab = { page, operationTimeout: () => timeout };
    Object.assign(context, { _tabs: [tab], _currentTab: tab });
    return context;
  };

  it('retries when Chromium acknowledges a close but leaves the target alive', async () => {
    let closed = false;
    const page = {
      url: () => 'https://example.com',
      close: vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { closed = true; }),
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
  let openContext: Awaited<ReturnType<typeof createMockBrowserContext>>['openContext'];
  let defaultConfig: Awaited<ReturnType<typeof resolveConfig>>;

  const mockFactoryHandle = (extra: Partial<ContextHandle> = {}) => {
    const close = vi.fn().mockResolvedValue(undefined);
    vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close, ...extra });
    return close;
  };
  const drainMicrotasks = async () => {
    for (let i = 0; i < 10; i++)
      await Promise.resolve();
  };

  beforeEach(async () => {
    ({ openContext, defaultConfig, mockBrowserContext, mockBrowserContextFactory } = await createMockBrowserContext());
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Context.disposeAll();
  });

  it('starts with configured options and no open tabs, and rejects unregistered newPage', async () => {
    const context = openContext();
    expect(context.tools).toEqual([]);
    expect(context.config).toBeDefined();
    expect(context.tabs()).toEqual([]);
    expect(context.currentTab()).toBeUndefined();
    expect(() => context.currentTabOrDie()).toThrow('No open pages available');

    mockBrowserContext.newPage = vi.fn().mockResolvedValue({});
    await expect(context.newTab()).rejects.toThrow('Failed to register the newly opened tab.');
    expect(context.currentTab()).toBeUndefined();
  });

  describe('browser context tracing lifecycle', () => {
    it.each([
      { label: 'unwritable traces dir', error: 'traces dir is not writable' },
      { label: 'externally started trace', error: 'Tracing has been already started' },
    ])('closes factory-owned context without stopping external trace when setup fails ($label)', async ({ error }) => {
      const close = mockFactoryHandle();
      mockBrowserContext.tracing.start.mockRejectedValue(new Error(error));
      const context = openContext({ config: { ...defaultConfig, saveTrace: true } });

      await expect(context.newTab()).rejects.toThrow(error);
      expect(close).toHaveBeenCalledTimes(1);
      expect(mockBrowserContext.tracing.stop).not.toHaveBeenCalled();
    });

    it('keeps each shared trace until the final owner closes, then recovers from a failed save', async () => {
      const group = fc.array(fc.nat(10), { minLength: 1, maxLength: 4 });
      await fc.assert(fc.asyncProperty(group, fc.boolean(), async (priorities, failSave) => {
        const { start, stop } = mockBrowserContext.tracing;
        start.mockClear();
        stop.mockClear();
        const open = () => openContext({ config: { ...defaultConfig, saveTrace: true } });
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

    it('gives each context a distinct trace name and closes factory context even if tracing.stop fails', async () => {
      const [first, second] = [mockContextHandle(), mockContextHandle()];
      const closeFirst = vi.fn().mockResolvedValue(undefined);
      first.tracing.stop.mockRejectedValue(new Error('browser disconnected'));
      vi.mocked(mockBrowserContextFactory.createContext)
          .mockResolvedValueOnce({ browserContext: first, close: closeFirst })
          .mockResolvedValueOnce({ browserContext: second, close: vi.fn().mockResolvedValue(undefined) });
      const ctx1 = openContext({ config: { ...defaultConfig, saveTrace: true } });
      const ctx2 = openContext({ config: { ...defaultConfig, saveTrace: true } });

      await ctx1.newTab();
      await ctx2.newTab();
      const [name1, name2] = [first.tracing.start.mock.calls[0][0].name, second.tracing.start.mock.calls[0][0].name];
      expect(name1).toMatch(/^trace-/);
      expect(name2).toMatch(/^trace-/);
      expect(name1).not.toBe(name2);

      await ctx1.closeBrowserContext();
      expect(closeFirst).toHaveBeenCalledTimes(1);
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
        const context = openContext();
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

    it.each([
      { label: 'missing select index', isolated: false, args: { action: 'select' }, expected: 'Tab index is required' },
      { label: 'cold isolated select', isolated: true, args: { action: 'select', index: 0 }, expected: 'Tab 0 not found' },
      { label: 'cold isolated close', isolated: true, args: { action: 'close', index: 0 }, expected: 'Tab 0 not found' },
    ])('rejects $label without running the factory', async ({ isolated, args, expected }) => {
      const config = isolated ? await resolveConfig({ browser: { isolated: true } }) : defaultConfig;
      const factory = isolated ? contextFactory(config) : { createContext: vi.fn().mockRejectedValue(new Error('attachment failed')) };
      const createContext = isolated
        ? vi.spyOn(factory, 'createContext').mockResolvedValue({ browserContext: mockBrowserContext, close: async () => {} })
        : factory.createContext;
      const backend = new BrowserServerBackend(config, factory);
      await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });

      const result = await backend.callTool('browser_tabs', args);
      expect(result).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining(expected) })] });
      expect(createContext).not.toHaveBeenCalled();
    });

    it.each(['cancel', 'disconnect', 'browser_close'])('does not close a live page after %s during attachment', async stop => {
      const attaching = Promise.withResolvers<ContextHandle>();
      const started = Promise.withResolvers<void>();
      const page = createMockPage();
      page.close = vi.fn(async () => { page.isClosed = () => true; page.emit('close', page); });
      page.isClosed = () => false;
      mockBrowserContext.pages.mockReturnValue([page]);
      const close = vi.fn().mockResolvedValue(undefined);
      const backend = new BrowserServerBackend(defaultConfig, {
        createContext: () => { started.resolve(); return attaching.promise; },
      });
      await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
      const controller = new AbortController();
      const closing = backend.callTool('browser_tabs', { action: 'close', index: 0 }, {
        signal: controller.signal, requestId: 1, sendNotification: async () => {},
      });

      await started.promise;
      let releasing: ReturnType<BrowserServerBackend['callTool']> | undefined;
      if (stop === 'cancel')
        controller.abort(new Error('test cancelled tab lookup'));
      else if (stop === 'disconnect')
        backend.serverClosed();
      else
        releasing = backend.callTool('browser_close', {});
      attaching.resolve({ browserContext: mockBrowserContext, close });

      expect(await closing).toMatchObject({ isError: true });
      await releasing;
      await Context.disposeAll();
      expect(page.close).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  describe('pending downloads', () => {
    it('signals closeStarting, holds close and rejects mid-drain calls until download finishes, then allows fresh contexts', async () => {
      const closeStarting = vi.fn();
      const close = mockFactoryHandle({ closeStarting });
      const context = openContext();
      await context.newTab();

      const download = Promise.withResolvers<void>();
      context.trackPendingDownload(download.promise);
      expect(context.hasPendingDownloads()).toBe(true);

      const closing = context.closeBrowserContext();
      await drainMicrotasks();
      expect(closeStarting).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      await expect(context.newTab()).rejects.toThrow('Another browser context is being closed');

      download.resolve();
      await closing;
      expect(close).toHaveBeenCalledTimes(1);
      expect(context.hasPendingDownloads()).toBe(false);

      await context.newTab();
      expect(mockBrowserContextFactory.createContext).toHaveBeenCalledTimes(2);
    });

    it.each(['settles', 'stalled'] as const)('drains pending downloads on dispose (%s)', async mode => {
      if (mode === 'stalled')
        vi.useFakeTimers();
      const close = mockFactoryHandle();
      const context = openContext();
      await context.newTab();

      const download = Promise.withResolvers<void>();
      context.trackPendingDownload(download.promise);
      const disposing = context.dispose();
      if (mode === 'settles') {
        await drainMicrotasks();
        expect(close).not.toHaveBeenCalled();
        download.resolve();
      } else {
        await vi.advanceTimersByTimeAsync(30_000);
      }
      await disposing;
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('records and bounds failed download saves and surfaces them on error responses even after tab close', async () => {
      const context = openContext();
      context.trackPendingDownload(Promise.reject(new Error('canceled')));
      await new Promise(resolve => setImmediate(resolve));
      expect(context.hasPendingDownloads()).toBe(false);
      expect(context.takeDownloadErrors()).toEqual(['Failed to save download: canceled']);
      expect(context.takeDownloadErrors()).toEqual([]);

      // Truncates oversized messages and caps retained failure count at 20 + omission summary.
      for (let i = 0; i < 23; i++)
        context.trackPendingDownload(Promise.reject(new Error('ė'.repeat(5000))), 'report.txt');
      await vi.waitFor(() => expect(context.hasPendingDownloads()).toBe(false));
      const errors = context.takeDownloadErrors();
      expect(errors).toHaveLength(21);
      expect(errors[0]).toContain('[truncated]');
      expect(Buffer.byteLength(errors[0])).toBeLessThan(2048);
      expect(errors[20]).toBe('Omitted 3 additional download failure(s).');
      expect(context.takeDownloadErrors()).toEqual([]);

      // Reports a failed save on an error response even after its tab closed.
      const page = Object.assign(new EventEmitter(), {
        setDefaultNavigationTimeout: vi.fn(), setDefaultTimeout: vi.fn(), url: () => 'https://fixture.local/',
      });
      mockBrowserContext.newPage = vi.fn(async () => { mockBrowserContext.emit('page', page); return page; });
      await context.newTab();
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
      expect(() => context.currentTabOrDie()).toThrow('No open pages');
      response.addError('No open pages available');
      const result = response.serialize();
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Failed to save download "report.txt": Target page, context or browser has been closed') });
      expect(result.content[0]).toMatchObject({ type: 'text', text: expect.not.stringContaining('/tmp/not-created.txt') });
      expect(context.takeDownloadErrors()).toEqual([]);
    });
  });

  describe('shared context observers', () => {
    it('removes its page observers and tab wrappers from the context on close', async () => {
      const context = openContext({ config: { timeouts: {} } as any });
      const page = createMockPage();
      mockBrowserContext.newPage = vi.fn(async () => { mockBrowserContext.emit('page', page); return page; });
      await context.newTab();
      expect(context.tabs()).toHaveLength(1);
      expect(page.listenerCount('console')).toBeGreaterThan(0);

      await context.closeBrowserContext();
      expect(context.tabs()).toHaveLength(0);
      expect(page.listenerCount('console')).toBe(0);
      expect(mockBrowserContext.listenerCount('page')).toBe(0);
      mockBrowserContext.emit('page', createMockPage());
      expect(context.tabs()).toHaveLength(0);
    });
  });
});
