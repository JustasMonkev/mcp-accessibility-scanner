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
import { Context } from '@/browser/context';
import { SessionLog } from '@/browser/sessionLog';
import type { BrowserContextFactory } from '@/browser/browserContextFactory';
import { createMockBrowserContext, createMockPage } from '@tests/browser/contextHarness';

function createMockSessionLog() {
  const log = new SessionLog('/unused');
  log.logUserAction = vi.fn<SessionLog['logUserAction']>();
  return log;
}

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

  describe('shared context recorder', () => {
    const makeContext = (sessionLog?: SessionLog) => openContext({ sessionLog: sessionLog ? async () => sessionLog : undefined });
    const getSink = () => mockBrowserContext._startRecording.mock.calls[0][1];
    const emitPage = (url?: string) => {
      const page = createMockPage();
      if (url)
        page.url = () => url;
      mockBrowserContext.emit('page', page);
      return page;
    };
    const startWithTimers = async (context: Context, ms = 500) => {
      const starting = context.startRecordingOnCurrentTab();
      await vi.advanceTimersByTimeAsync(ms);
      await starting;
    };
    const stopWithTimers = async (context: Context, ms = 500) => {
      const stopping = context.stopRecording();
      await vi.advanceTimersByTimeAsync(ms);
      return stopping;
    };

    beforeEach(() => {
      mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
    });

    it.each(['before', 'after'] as const)('keeps surviving session logging after sibling closes (page emitted %s sibling joined)', async order => {
      const [log1, log2] = [createMockSessionLog(), createMockSessionLog()];
      const context1 = makeContext(log1);
      await context1.newTab();
      const page = order === 'before' ? emitPage() : undefined;
      const context2 = makeContext(log2);
      await context2.newTab();
      const targetPage = page ?? emitPage();

      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1);
      await context2.closeBrowserContext();
      getSink().actionAdded(targetPage, { action: { name: 'click' } }, 'await page.click();');

      expect(log1.logUserAction).toHaveBeenCalledTimes(1);
      expect(log2.logUserAction).not.toHaveBeenCalled();
    });

    it('suppresses session-log events while a sibling runs a tool and resumes after cooldown', async () => {
      vi.useFakeTimers();
      const [log1, log2] = [createMockSessionLog(), createMockSessionLog()];
      const context1 = makeContext(log1);
      await context1.newTab();
      await makeContext(log2).newTab();
      const page = emitPage();
      const sink = getSink();

      const click = () => sink.actionAdded(page, { action: { name: 'click', button: 'left' } }, 'await page.click();');
      const endToolCall = context1.beginToolCall('browser_click');
      click();
      expect(log1.logUserAction).not.toHaveBeenCalled();
      expect(log2.logUserAction).not.toHaveBeenCalled();

      endToolCall();
      await vi.advanceTimersByTimeAsync(499);
      click();
      expect(log1.logUserAction).not.toHaveBeenCalled();
      expect(log2.logUserAction).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2);
      click();
      expect(log1.logUserAction).toHaveBeenCalledTimes(1);
      expect(log2.logUserAction).toHaveBeenCalledTimes(1);
    });

    it('attributes tool actions to the owning recording, excludes sibling tool actions through buffer, and ignores recording-control calls', async () => {
      vi.useFakeTimers();
      const context1 = makeContext();
      const context2 = makeContext();
      await startWithTimers(context1);
      await startWithTimers(context2);
      expect(mockBrowserContext._startRecording.mock.calls[0][0]).toEqual({ language: 'javascript' });
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1);
      const sink = getSink();

      // Context 1's own tool action is recorded by context1, not context2.
      const endOwn = context1.beginToolCall('browser_click');
      sink.actionAdded({} as any, { action: { name: 'click' } }, "await page.getByText('One').click();");
      endOwn();
      await vi.advanceTimersByTimeAsync(499);
      // Buffered click within sibling's 500ms cooldown is excluded from context2, but manual press is kept.
      sink.actionAdded({} as any, { action: { name: 'click', button: 'left' } }, 'sibling action');
      sink.actionAdded({} as any, { action: { name: 'press' } }, 'manual press');

      // Sibling calling recording-control tools does not suppress user actions once prior tool cooldown ends.
      await vi.advanceTimersByTimeAsync(2);
      const endControl = context1.beginToolCall('browser_start_recording');
      sink.actionAdded({} as any, { action: { name: 'click', button: 'left' } }, 'manual click');
      endControl();

      expect(await stopWithTimers(context1)).toEqual(["await page.getByText('One').click();", 'sibling action', 'manual press', 'manual click']);
      expect(mockBrowserContext._stopRecording).not.toHaveBeenCalled();
      expect(await stopWithTimers(context2)).toEqual(['manual press', 'manual click']);
      expect(mockBrowserContext._stopRecording).toHaveBeenCalledTimes(1);
    });

    it('keeps generated assertions executable and updates session-log actions with signal-generated code', async () => {
      vi.useFakeTimers();
      const sessionLog = createMockSessionLog();
      const context = makeContext(sessionLog);
      await startWithTimers(context);
      const page = emitPage();
      const sink = getSink();

      sink.actionAdded(page, { name: 'assertVisible', selector: 'text=Done', signals: [] }, "// await expect(page.getByText('Done')).toBeVisible();");
      expect(await stopWithTimers(context)).toEqual([
        "const { expect } = require('playwright/test');",
        "await expect(page.getByText('Done')).toBeVisible();",
      ]);
      expect(sessionLog.logUserAction).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'assertVisible' }),
          expect.anything(),
          "const { expect } = require('playwright/test');\nawait expect(page.getByText('Done')).toBeVisible();",
          false,
      );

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
      await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 35 }), async operations => {
        const recording = makeContext();
        const sibling = makeContext();
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        try {
          await startWithTimers(recording, 501);
          await expect(recording.startRecordingOnCurrentTab()).rejects.toThrow('already in progress');
          await sibling.newTab();
          const pages = Array.from({ length: 3 }, () => emitPage());
          const sink = getSink();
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
          expect(await stopWithTimers(recording, 501)).toEqual(expected);
          expect(await recording.stopRecording()).toBeUndefined();
        } finally {
          await recording.dispose();
          await sibling.dispose();
        }
      }), { numRuns: 20, examples: [[[
        { page: 0, kind: 'manual' }, { page: 1, kind: 'manual' }, { page: 0, kind: 'signal' },
        { page: 0, kind: 'sibling' }, { page: 1, kind: 'update' }, { page: 0, kind: 'update' },
      ]]] });
    });

    it('ignores signals whose initial action was suppressed', async () => {
      vi.useFakeTimers();
      const sessionLog = createMockSessionLog();
      const recordingContext = makeContext(sessionLog);
      const siblingContext = makeContext();
      await startWithTimers(recordingContext);
      await siblingContext.newTab();
      const page = emitPage();
      const sink = getSink();
      const manualAction = { name: 'fill', selector: '#query', text: 'manual' };
      sink.actionAdded(page, manualAction, 'manual fill');

      const endSiblingTool = siblingContext.beginToolCall('browser_fill_form');
      sink.actionAdded(page, { name: 'fill', selector: '#query', text: 'tool' }, 'suppressed fill');
      endSiblingTool();
      await vi.advanceTimersByTimeAsync(501);
      sink.signalAdded(page, { name: 'popup', popupAlias: '1' }, 'late suppressed popup');
      sink.signalAdded(page, { name: 'navigation', url: 'https://tool.example/' }, 'late suppressed navigation');
      const standalonePage = emitPage('https://standalone.example/');
      sink.signalAdded(standalonePage, { name: 'navigation', url: 'https://standalone.example/' }, '');

      await expect(stopWithTimers(recordingContext)).resolves.toEqual(['manual fill']);
      expect(sessionLog.logUserAction).toHaveBeenCalledTimes(2);
      expect(sessionLog.logUserAction).toHaveBeenNthCalledWith(1, manualAction, expect.anything(), 'manual fill', false);
      expect(sessionLog.logUserAction).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ name: 'navigate', url: 'https://standalone.example/' }),
          expect.anything(),
          "await page.goto('https://standalone.example/');",
          false,
      );
    });

    it('replaces coalesced fills in recordings and session logs', async () => {
      vi.useFakeTimers();
      const sessionLog = createMockSessionLog();
      const context = makeContext(sessionLog);
      await startWithTimers(context);
      const page = emitPage();
      const sink = getSink();
      const initial = { name: 'fill', selector: '#query', text: 'a', signals: [] };
      const updated = { ...initial, text: 'answer' };

      sink.actionAdded(page, initial, "await page.locator('#query').fill('a');");
      sink.actionAdded({} as any, { name: 'press', selector: '#other' }, "await page.locator('#other').press('Enter');");
      sink.actionUpdated(page, updated, "await page.locator('#query').fill('answer');");

      await expect(stopWithTimers(context)).resolves.toEqual([
        "await page.locator('#query').fill('answer');",
        "await page.locator('#other').press('Enter');",
      ]);
      expect(sessionLog.logUserAction).toHaveBeenLastCalledWith(updated, expect.anything(), "await page.locator('#query').fill('answer');", true);
    });

    it('starts a new row for a continued fill, not a prior signal or a suppressed sibling edit', async () => {
      vi.useFakeTimers();
      const context = makeContext(createMockSessionLog());
      const sibling = makeContext();
      await startWithTimers(context);
      await sibling.newTab();
      const page = emitPage();
      const sink = getSink();
      const fill = { name: 'fill', selector: '#name', text: 'old' };
      sink.actionAdded(page, fill, 'old');
      expect(await stopWithTimers(context)).toEqual(['old']);

      mockBrowserContext.pages.mockReturnValue([createMockPage(), page]);
      await startWithTimers(context);
      sink.signalAdded(page, { name: 'popup' }, 'stale popup');
      sink.actionUpdated(page, { ...fill, text: 'n' }, "await page1.fill('#name', 'n');");
      sink.actionUpdated(page, { ...fill, text: 'new' }, "await page1.fill('#name', 'new');");
      const release = sibling.beginToolCall('browser_fill_form');
      sink.actionAdded(page, { ...fill, selector: '#other' }, 'sibling');
      release();
      await vi.advanceTimersByTimeAsync(501);
      sink.actionUpdated(page, { ...fill, selector: '#other' }, 'late sibling edit');
      expect(await stopWithTimers(context)).toEqual(['const page1 = context.pages()[1];', "await page1.fill('#name', 'new');"]);
    });

    it('restarts cleanly after stop, re-arms for a session logger, and returns actions if standby fails', async () => {
      vi.useFakeTimers();
      const context = makeContext();
      await startWithTimers(context);
      getSink().actionAdded({} as any, { action: { name: 'click' } }, 'old code');
      expect(await stopWithTimers(context)).toEqual(['old code']);

      await startWithTimers(context);
      getSink().actionAdded({} as any, { action: { name: 'fill' } }, 'new code');
      expect(await stopWithTimers(context)).toEqual(['new code']);
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);
      expect(mockBrowserContext._stopRecording).toHaveBeenCalledTimes(2);

      mockBrowserContext._stopRecording.mockRejectedValueOnce(new Error('browser disconnected'));
      await startWithTimers(context);
      getSink().actionAdded({} as any, { name: 'press', signals: [] }, "await page.press('Enter');");
      await expect(stopWithTimers(context)).resolves.toEqual(["await page.press('Enter');"]);
      expect(mockBrowserContext._stopRecording).toHaveBeenCalledTimes(3);

      await makeContext(createMockSessionLog()).newTab();
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(4);
    });

    it('re-arms only after an idle recorder has reached standby and drops pre-start buffered actions', async () => {
      vi.useFakeTimers();
      const standby = Promise.withResolvers<void>();
      mockBrowserContext._stopRecording.mockReturnValueOnce(standby.promise);
      const context = makeContext();
      await context.startRecordingOnCurrentTab();
      const firstStop = context.stopRecording();
      await vi.advanceTimersByTimeAsync(500);
      expect(mockBrowserContext._stopRecording).toHaveBeenCalledTimes(1);

      const secondStart = context.startRecordingOnCurrentTab();
      await vi.advanceTimersByTimeAsync(500);
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1);
      standby.resolve();
      await firstStop;
      await secondStart;
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);
      await stopWithTimers(context);

      // Actions arriving during the startup window before start resolves are dropped.
      const thirdStart = context.startRecordingOnCurrentTab();
      await vi.advanceTimersByTimeAsync(499);
      getSink().actionAdded({} as any, { action: { name: 'click' } }, 'before start');
      await vi.advanceTimersByTimeAsync(1);
      await thirdStart;
      getSink().actionAdded({} as any, { action: { name: 'click' } }, 'after start');
      await expect(stopWithTimers(context)).resolves.toEqual(['after start']);
    });

    it('declares recorded aliases from their original page indices and replays wrapped assertions after an earlier tab closes', async () => {
      vi.useFakeTimers();
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 20 }), fc.string({ maxLength: 12 }), async (index, suffix, title) => {
        const pages = Array.from({ length: index + 1 }, createMockPage);
        mockBrowserContext.pages.mockReturnValue(pages);
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const context = makeContext();
        try {
          await startWithTimers(context, 501);
          const sink = getSink();
          const alias = 'page' + suffix;
          sink.actionAdded(pages[0], { name: 'fill' }, 'await page.fill(' + JSON.stringify('const ' + alias + ' =') + ');');
          sink.actionAdded(pages[0], { name: 'closePage' }, 'await page.close();');
          mockBrowserContext.pages.mockReturnValue(pages.slice(1));
          sink.actionAdded(pages[index], { name: 'assertTitle' }, '// await expect(' + alias + ').toHaveTitle(' + JSON.stringify(title) + ');');
          const replay = (await stopWithTimers(context))!.join('\n');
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
    });

    it('keeps page declarations when recording starts before or after a tab opens', async () => {
      vi.useFakeTimers();
      const context = makeContext();
      await context.startRecordingOnCurrentTab();
      const sink = getSink();
      const [firstPage, secondPage, thirdPage] = [{} as any, {} as any, {} as any];
      mockBrowserContext.pages.mockReturnValue([firstPage, secondPage]);
      sink.actionAdded(firstPage, { name: 'click', signals: [] }, "await page.getByText('page1.example').click();");
      sink.actionAdded(secondPage, { name: 'openPage', signals: [], url: 'about:blank' }, 'const page1 = await context.newPage();');
      sink.actionAdded(secondPage, { name: 'click', signals: [] }, "await page1.getByText('Next').click();");
      await expect(stopWithTimers(context)).resolves.toEqual([
        "await page.getByText('page1.example').click();",
        'const page1 = await context.newPage();',
        "await page1.getByText('Next').click();",
      ]);

      await startWithTimers(context);
      sink.actionAdded(firstPage, { name: 'closePage', signals: [] }, 'await page.close();');
      mockBrowserContext.pages.mockReturnValue([secondPage]);
      sink.actionAdded(secondPage, { name: 'assertTitle', signals: [] }, "await expect(page1).toHaveTitle('Still here');");
      await expect(stopWithTimers(context)).resolves.toEqual([
        'const page1 = context.pages()[1];',
        'await page.close();',
        "const { expect } = require('playwright/test');",
        "await expect(page1).toHaveTitle('Still here');",
      ]);

      await startWithTimers(context);
      mockBrowserContext.pages.mockReturnValue([firstPage, thirdPage]);
      sink.actionAdded(thirdPage, { name: 'click', signals: [] }, "await page2.getByText('const page2 = ').click();");
      await expect(stopWithTimers(context)).resolves.toEqual([
        'const page2 = context.pages()[1];',
        "await page2.getByText('const page2 = ').click();",
      ]);
    });

    it.each(['lastTabClose', 'explicitClose'] as const)('waits for an in-flight stop before closing context (%s)', async trigger => {
      vi.useFakeTimers();
      const page = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page]);
      const close = vi.fn().mockResolvedValue(undefined);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
      const context = makeContext();
      await context.startRecordingOnCurrentTab();

      const stopping = context.stopRecording();
      const closing = trigger === 'explicitClose' ? context.closeBrowserContext() : undefined;
      if (trigger === 'lastTabClose') {
        page.emit('close');
        await vi.advanceTimersByTimeAsync(0);
        getSink().actionAdded(page, { action: { name: 'closePage' } }, 'await page.close();');
      } else {
        await vi.advanceTimersByTimeAsync(499);
        getSink().actionAdded({} as any, { action: { name: 'click', button: 'left' } }, 'last action');
      }
      expect(close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(trigger === 'lastTabClose' ? 500 : 1);
      await expect(stopping).resolves.toEqual([trigger === 'lastTabClose' ? 'await page.close();' : 'last action']);
      await closing;
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    });

    it('closes a last-tab context when recorder startup fails', async () => {
      const page = createMockPage();
      mockBrowserContext.pages.mockReturnValue([page]);
      const enable = Promise.withResolvers<void>();
      mockBrowserContext._startRecording = vi.fn(() => enable.promise);
      const close = vi.fn().mockResolvedValue(undefined);
      vi.mocked(mockBrowserContextFactory.createContext).mockResolvedValue({ browserContext: mockBrowserContext, close });
      const context = makeContext();

      const starting = context.startRecordingOnCurrentTab();
      await vi.waitFor(() => expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1));
      page.emit('close');
      enable.reject(new Error('recorder unavailable'));
      await expect(starting).rejects.toThrow('recorder unavailable');
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    });

    it('reserves focused start across overlapping stop, and releases reservation when focus fails', async () => {
      vi.useFakeTimers();
      const context = makeContext();
      const tabReady = Promise.withResolvers<void>();
      const bringToFront = vi.fn().mockResolvedValue(undefined);
      const ensureTab = vi.spyOn(context, 'ensureTab').mockImplementationOnce(async () => {
        await tabReady.promise;
        return { page: { bringToFront } } as any;
      });

      const first = context.startRecordingOnCurrentTab();
      await expect(context.startRecordingOnCurrentTab()).rejects.toThrow('Recording is already in progress');
      const stopping = context.stopRecording();
      expect(ensureTab).toHaveBeenCalledTimes(1);
      tabReady.resolve();
      await first;
      await vi.advanceTimersByTimeAsync(500);
      await expect(stopping).resolves.toEqual([]);
      expect(bringToFront).toHaveBeenCalledTimes(1);

      // Focus failure releases the reservation so subsequent starts succeed.
      ensureTab
          .mockResolvedValueOnce({ page: { bringToFront: vi.fn().mockRejectedValue(new Error('page closed')) } } as any)
          .mockResolvedValueOnce({ page: createMockPage() } as any);
      const failingStart = context.startRecordingOnCurrentTab();
      const failingStop = context.stopRecording();
      await expect(failingStart).rejects.toThrow('page closed');
      await expect(failingStop).resolves.toBeUndefined();
      await startWithTimers(context);
      await expect(stopWithTimers(context)).resolves.toEqual([]);
    });

    it('flushes only buffered clicks, closes and navigations during the final recorder window', async () => {
      vi.useFakeTimers();
      const event = fc.constantFrom('click', 'right-click', 'press', 'navigate', 'closePage');
      await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 12 }), fc.integer({ min: 0, max: 499 }), async (events, elapsed) => {
        mockBrowserContext._startRecording = vi.fn().mockResolvedValue(undefined);
        const context = makeContext();
        try {
          await startWithTimers(context, 501);
          const sink = getSink();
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
    });

    it('delivers each generation of a restarting recorder its own actions while previous stops flush', async () => {
      vi.useFakeTimers();
      await fc.assert(fc.asyncProperty(fc.array(fc.stringMatching(/^[a-z]{1,12}$/), { minLength: 2, maxLength: 5 }), async labels => {
        const context = makeContext();
        try {
          await startWithTimers(context);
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
    });

    it('does not let an in-flight stop remove a replacement recording', async () => {
      vi.useFakeTimers();
      const context = makeContext();
      await context.startRecordingOnCurrentTab();
      const firstStop = context.stopRecording();
      const secondStart = context.startRecordingOnCurrentTab();
      await vi.advanceTimersByTimeAsync(500);
      await secondStart;
      await firstStop;

      getSink().actionAdded({} as any, { action: { name: 'click' } }, 'replacement action');
      await expect(stopWithTimers(context)).resolves.toEqual(['replacement action']);
    });

    it('enforces session requirement, stop hook presence, shared enablement failure, and retry after failure', async () => {
      const stateless = openContext({ browserSession: true });
      await expect(stateless.startRecordingOnCurrentTab()).rejects.toThrow(/browserSessionId/);
      await expect(stateless.stopRecording()).rejects.toThrow(/browserSessionId/);
      expect(mockBrowserContextFactory.createContext).not.toHaveBeenCalled();

      // Missing _stopRecording rejects before calling _startRecording.
      const savedStop = mockBrowserContext._stopRecording;
      delete mockBrowserContext._stopRecording;
      await expect(makeContext(createMockSessionLog()).newTab()).rejects.toThrow('does not support input recording');
      expect(mockBrowserContext._startRecording).not.toHaveBeenCalled();
      mockBrowserContext._stopRecording = savedStop;

      // Joining session awaits shared in-flight enablement and shares its failure; next session retries.
      const enable = Promise.withResolvers<void>();
      mockBrowserContext._startRecording = vi.fn().mockImplementationOnce(() => enable.promise).mockResolvedValueOnce(undefined);
      const pending1 = makeContext(createMockSessionLog()).newTab();
      const pending2 = makeContext(createMockSessionLog()).newTab();
      await vi.waitFor(() => expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(1));
      enable.reject(new Error('recorder unavailable'));
      await expect(pending1).rejects.toThrow('recorder unavailable');
      await expect(pending2).rejects.toThrow('recorder unavailable');

      await makeContext(createMockSessionLog()).newTab();
      expect(mockBrowserContext._startRecording).toHaveBeenCalledTimes(2);
    });
  });
});
