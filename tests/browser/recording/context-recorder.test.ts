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
import { resolveConfig } from '../../../src/config.js';
import { Context } from '../../../src/browser/context.js';
import { SessionLog } from '../../../src/browser/sessionLog.js';
import type { BrowserContextFactory } from '../../../src/browser/browserContextFactory.js';
import { EventEmitter } from 'events';
import { createMockBrowserContext, createMockPage } from '../contextHarness.js';

function createMockSessionLog() {
  const log = new SessionLog('/unused');
  log.logUserAction = vi.fn<SessionLog['logUserAction']>();
  return log;
}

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
      const log1 = createMockSessionLog();
      const log2 = createMockSessionLog();
      const makeContext = (sessionLog: SessionLog) => new Context({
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
      const log1 = createMockSessionLog();
      const log2 = createMockSessionLog();
      const makeContext = (sessionLog: SessionLog) => new Context({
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
      const log1 = createMockSessionLog();
      const log2 = createMockSessionLog();
      const makeContext = (sessionLog: SessionLog) => new Context({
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
      const sessionLog = createMockSessionLog();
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
      const sessionLog = createMockSessionLog();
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
        const sessionLog = createMockSessionLog();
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
        const sessionLog = createMockSessionLog();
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
        sessionLog: () => Promise.resolve(createMockSessionLog()),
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
        sessionLog: async () => createMockSessionLog(),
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
        sessionLog: async () => createMockSessionLog(),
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
        sessionLog: async () => createMockSessionLog(),
        clientInfo: {},
      });
      await expect(makeContext().newTab()).rejects.toThrow('recorder unavailable');

      await makeContext().newTab();

      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);
    });
  });
});
