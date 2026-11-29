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

import fs from 'fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import auditKeyboardTools from '../src/tools/auditKeyboard.js';
import { Response } from '../src/response.js';
import type { FocusPoint } from '../src/tools/auditKeyboard.js';

function focusPoint(overrides: Partial<FocusPoint>): FocusPoint {
  return {
    role: null,
    name: null,
    tagName: 'DIV',
    id: null,
    href: null,
    text: null,
    boundingBox: { x: 0, y: 0, width: 40, height: 20 },
    inViewport: true,
    hasVisibleIndicator: true,
    isPointerTarget: false,
    inlineTarget: false,
    neighborTargets: [],
    targetSpacing: null,
    obstruction: null,
    scrollX: 0,
    scrollY: 0,
    ...overrides,
  };
}

function createHarness(sequence: FocusPoint[], requestContext?: any) {
  let index = 0;
  const documentState = {
    evaluate: vi.fn(async () => 1),
    dispose: vi.fn(async () => undefined),
  };
  const page = {
    evaluate: vi.fn(async (_callback: unknown, _argument?: unknown): Promise<FocusPoint | boolean | number | undefined> => {
      const point = sequence[index];
      index++;
      return point;
    }),
    evaluateHandle: vi.fn(async () => documentState).mockResolvedValueOnce({
      evaluate: vi.fn(async () => true),
      dispose: vi.fn(async () => undefined),
    }),
    waitForURL: vi.fn(async () => undefined),
    keyboard: {
      press: vi.fn(async (_key: string) => undefined),
    },
    url: vi.fn(() => 'https://example.com/'),
    goBack: vi.fn(async () => undefined),
    screenshot: vi.fn(async (_options: { path: string; fullPage: boolean }) => undefined),
  };

  const outputFile = vi.fn(async (name: string) => `/tmp/${name}`);
  const tab: any = {
    modalStates: vi.fn(() => []),
    waitForCompletion: vi.fn(async (callback: () => Promise<void>) => await callback()),
    page,
    context: { outputFile },
  };

  const context: any = {
    currentTabOrDie: vi.fn(() => tab),
    config: {},
  };

  const response = new Response(context, 'audit_keyboard', {}, requestContext);
  return { context, tab, page, outputFile, response, documentState };
}

describe('audit_keyboard tool', () => {
  const tool = auditKeyboardTools.find(entry => entry.schema.name === 'audit_keyboard')!;
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    writeFileSpy = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  it('reserves an explicit report before pressing a key', async () => {
    const { page, outputFile, response } = createHarness([]);
    outputFile.mockRejectedValue(new Error('Output file already exists'));

    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ reportFile: 'taken.json' }), response))
        .rejects.toThrow('Output file already exists');

    expect(page.keyboard.press).not.toHaveBeenCalled();
  });

  it.each(['history capture', 'keypress', 'document comparison'])(
    'preserves a skip-link %s failure and releases its document handle', async failure => {
      const { context, page, response, documentState } = createHarness([
        focusPoint({ role: 'document', tagName: 'BODY' }),
        focusPoint({ role: 'link', tagName: 'A', name: 'Skip to content', href: '#main' }),
      ]);
      const error = new Error(`Failed ${failure}`);
      if (failure === 'history capture') {
        documentState.evaluate.mockRejectedValueOnce(error);
      } else if (failure === 'keypress') {
        page.keyboard.press.mockImplementation(async key => {
          if (key === 'Enter')
            throw error;
        });
      } else {
        page.evaluate
            .mockResolvedValueOnce(focusPoint({ role: 'document', tagName: 'BODY' }))
            .mockResolvedValueOnce(focusPoint({ role: 'link', tagName: 'A', name: 'Skip to content', href: '#main' }))
            .mockRejectedValueOnce(error);
      }
      await expect(tool.handle(context, tool.schema.inputSchema.parse({ maxTabs: 1, activateSkipLink: true }), response))
          .rejects.toBe(error);
      expect(documentState.dispose).toHaveBeenCalledOnce();
    }
  );

  it('propagates restoration failure without continuing keyboard traversal or writing a report', async () => {
    const initial = focusPoint({ role: 'document', tagName: 'BODY' });
    const skip = focusPoint({ role: 'link', tagName: 'A', name: 'Skip to content', href: 'https://example.com/target#main' });
    const { context, page, response } = createHarness([initial, skip]);
    const error = new Error('Restored document did not load');
    page.url.mockReturnValueOnce('https://example.com/start').mockReturnValue('https://example.com/target#main');
    page.waitForURL.mockRejectedValueOnce(error);
    page.evaluate
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(skip)
        .mockRejectedValueOnce(new Error('JSHandles can be evaluated only in the context they were created!'))
        .mockResolvedValueOnce(focusPoint({ role: 'document', tagName: 'BODY', id: 'target' }))
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(undefined);

    await expect(tool.handle(context, tool.schema.inputSchema.parse({ maxTabs: 2, activateSkipLink: true }), response))
        .rejects.toBe(error);
    expect(page.keyboard.press.mock.calls.map(([key]) => key)).toEqual(['Tab', 'Enter']);
    const focusReads = page.evaluate.mock.calls.filter(([, argument]) =>
      typeof argument === 'object' && argument !== null && 'checkTargetSize' in argument);
    expect(focusReads).toHaveLength(3);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('writes report with custom reportFile name', async () => {
    const { context, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
    ]);

    await tool.handle(context, {
      maxTabs: 1,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 10,
      checkSkipLink: true,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: true,
      checkFocusVisibility: true,
      checkFocusJumps: true,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
      reportFile: 'my-keyboard-audit.json',
    }, response);

    expect(writeFileSpy).toHaveBeenCalledWith('/tmp/my-keyboard-audit.json', expect.any(String), 'utf-8');
    expect(response.result()).toContain('JSON report: /tmp/my-keyboard-audit.json');
  });

  it.each([undefined, 'relative', 'absolute'] as const)('renders issue screenshots with policy %s and respects maxIssueScreenshots', async filePaths => {
    const { context, page, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false, boundingBox: null, inViewport: false }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false, boundingBox: null, inViewport: false }),
      focusPoint({ role: 'button', name: 'Two', tagName: 'BUTTON', id: 'two', hasVisibleIndicator: false, boundingBox: null, inViewport: false }),
    ]);

    context.config.filePaths = filePaths;

    await tool.handle(context, {
      maxTabs: 2,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: true,
      checkFocusJumps: true,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 10,
      screenshotOnIssue: true,
      maxIssueScreenshots: 1,
    }, response);

    expect(page.screenshot).toHaveBeenCalledTimes(1);
    expect(response.result()).toContain('Issue screenshots:');
    const storedPath = page.screenshot.mock.calls[0][0].path;
    const displayPath = filePaths === 'relative' ? path.relative(process.cwd(), storedPath) : storedPath;
    expect(response.result().split('\n')).toContain(`- ${displayPath}`);
    expect(response.structuredContent()).toMatchObject({
      screenshots: [{ path: displayPath, uri: pathToFileURL(storedPath).href }],
    });
    expect(JSON.parse(String(writeFileSpy.mock.calls[0][1])).screenshots).toEqual([storedPath]);
  });

  it('reports WCAG 2.2 target size and obscured focus findings without flagging compliant stops', async () => {
    const { context, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({
        role: 'link', tagName: 'A', name: 'Tiny link', isPointerTarget: true,
        boundingBox: { x: 0, y: 0, width: 12, height: 12 }, targetSpacing: 'crowded',
        neighborTargets: [{ x: 14, y: 0, width: 12, height: 12 }],
      }),
      focusPoint({
        role: 'button', tagName: 'BUTTON', name: 'Compliant', isPointerTarget: true,
        boundingBox: { x: 0, y: 100, width: 24, height: 24 },
        obstruction: { sampled: 5, blocked: 2, blockedBy: 'div.sticky' },
      }),
      focusPoint({
        role: 'link', tagName: 'A', name: 'Buried', isPointerTarget: true,
        boundingBox: { x: 0, y: 400, width: 80, height: 30 },
        obstruction: { sampled: 5, blocked: 5, blockedBy: 'div#sticky-footer' },
      }),
    ]);

    await tool.handle(context, {
      maxTabs: 3,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: true,
      checkFocusObscured: true,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, response);

    const text = response.result();
    expect(text).toContain('Target size below 24x24 CSS px');
    expect(text).toContain('Tiny link is 12x12 CSS px');
    expect(text).toContain('Buried hidden behind div#sticky-footer');
    expect(text).not.toContain('Compliant');
    const report = JSON.parse(writeFileSpy.mock.calls[0]?.[1] as string);
    expect(report.targetSizeIssues).toHaveLength(1);
    expect(report.focusObscuredIssues).toHaveLength(1);
    expect((response.structuredContent() as any).summary).toMatchObject({
      targetSizeIssueCount: 1,
      focusObscuredIssueCount: 1,
    });
  });

  it('reports an obscured non-pointer-target and keeps inline-block and disabled-neighbour stops clean', async () => {
    const { context, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      // Inline-level link inside a sentence: crowded, but exempt.
      focusPoint({
        role: 'link', tagName: 'A', name: 'Inline block terms', isPointerTarget: true, inlineTarget: true,
        boundingBox: { x: 0, y: 340, width: 12, height: 18 }, targetSpacing: 'crowded',
        neighborTargets: [{ x: 16, y: 340, width: 12, height: 18 }],
      }),
      // Only neighbour is a disabled button, which measurement no longer collects.
      focusPoint({
        role: 'link', tagName: 'A', name: 'Isolated link', isPointerTarget: true,
        boundingBox: { x: 0, y: 400, width: 18, height: 18 }, targetSpacing: 'clear',
      }),
      // Transparent click-catcher: hit-tested but paints nothing.
      focusPoint({
        role: 'button', tagName: 'BUTTON', name: 'Covered control', isPointerTarget: true,
        boundingBox: { x: 300, y: 400, width: 40, height: 30 },
        obstruction: { sampled: 5, blocked: 0, blockedBy: null },
      }),
      // Focusable but not a pointer target, fully hidden by an opaque sticky panel.
      focusPoint({
        role: 'div', tagName: 'DIV', name: 'Editable region', isPointerTarget: false,
        boundingBox: { x: 0, y: 460, width: 200, height: 40 },
        obstruction: { sampled: 5, blocked: 5, blockedBy: 'div#panel' },
      }),
    ]);

    await tool.handle(context, {
      maxTabs: 4,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: true,
      checkFocusObscured: true,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, response);

    const text = response.result();
    expect(text).toContain('Editable region hidden behind div#panel');
    expect(text).not.toContain('Inline block terms is');
    expect(text).not.toContain('Isolated link is');
    expect(text).not.toContain('Covered control');
    expect((response.structuredContent() as any).summary).toMatchObject({
      targetSizeIssueCount: 0,
      focusObscuredIssueCount: 1,
    });
  });

  it('applies SC 2.5.8 to a crowded contenteditable region but not to a roomy one', async () => {
    const { context, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      // Measurement now matches contenteditable as a pointer target, so a crowded
      // 12x12 editable region is a real target-size failure.
      focusPoint({
        role: 'div', tagName: 'DIV', name: 'Tiny editor', isPointerTarget: true,
        boundingBox: { x: 450, y: 20, width: 12, height: 12 }, targetSpacing: 'crowded',
        neighborTargets: [{ x: 464, y: 20, width: 40, height: 30 }],
      }),
      focusPoint({
        role: 'div', tagName: 'DIV', name: 'Editable region', isPointerTarget: true,
        boundingBox: { x: 0, y: 460, width: 200, height: 40 },
      }),
    ]);

    await tool.handle(context, {
      maxTabs: 2,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: true,
      checkFocusObscured: true,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, response);

    const text = response.result();
    expect(text).toContain('Tiny editor is 12x12 CSS px');
    expect(text).not.toContain('Editable region is');
    expect((response.structuredContent() as any).summary).toMatchObject({ targetSizeIssueCount: 1 });
  });

  it('emits progress notifications for each keyboard step', async () => {
    const sendNotification = vi.fn(async () => undefined);
    const { context, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
      focusPoint({ role: 'button', name: 'Two', tagName: 'BUTTON', id: 'two' }),
    ], {
      _meta: { progressToken: 'progress-keyboard' },
      sendNotification,
      signal: new AbortController().signal,
      requestId: 1,
    });

    await tool.handle(context, {
      maxTabs: 2,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, response);

    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(sendNotification).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({
        progressToken: 'progress-keyboard',
        progress: 1,
        total: 2,
        message: expect.stringContaining('1/2'),
      }),
    }));
    expect(sendNotification).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({
        progressToken: 'progress-keyboard',
        progress: 2,
        total: 2,
        message: expect.stringContaining('2/2'),
      }),
    }));
  });

  it('labels keyboard focus cycles as possible focus traps across clean, flagged, and unchecked summaries', async () => {
    const baseArgs = {
      maxTabs: 3,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: true,
      checkFocusVisibility: true,
      checkFocusJumps: true,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    };

    // Clean run (distinct focus stops, no cycle)
    const clean = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
      focusPoint({ role: 'button', name: 'Two', tagName: 'BUTTON', id: 'two' }),
      focusPoint({ role: 'button', name: 'Three', tagName: 'BUTTON', id: 'three' }),
    ]);
    await tool.handle(clean.context, baseArgs, clean.response);
    expect(clean.response.result()).toContain('Possible focus trap (heuristic focus cycle): no (within tested stops)');
    expect(clean.response.result()).toContain('Browser evidence only: heuristic Tab-order checks cover only the reached focus stops; keyboard operability, escape paths, and assistive-technology behavior require manual verification.');
    expect(clean.response.result()).not.toContain('Focus trap detected:');
    expect((clean.response.structuredContent() as any).summary).toMatchObject({ focusTrapDetected: false, focusTrapStep: null });

    // Flagged focus cycle
    const flagged = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'Trapped', tagName: 'BUTTON', id: 'trapped' }),
      focusPoint({ role: 'button', name: 'Trapped', tagName: 'BUTTON', id: 'trapped' }),
    ]);
    await tool.handle(flagged.context, baseArgs, flagged.response);
    expect(flagged.response.result()).toContain('Possible focus trap (heuristic focus cycle): yes (step 2; verify keyboard escape manually)');
    expect(flagged.response.result()).not.toContain('Focus trap detected:');
    expect((flagged.response.structuredContent() as any).summary).toMatchObject({ focusTrapDetected: true, focusTrapStep: 2 });
    const flaggedReport = JSON.parse(writeFileSpy.mock.calls[1]?.[1] as string);
    expect(flaggedReport.focusTrap).toMatchObject({ detected: true, step: 2 });
    expect(flaggedReport.stops[1].issues).toContain('possible-focus-trap');

    // Partial / focus-trap check disabled
    const unchecked = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
    ]);
    await tool.handle(unchecked.context, { ...baseArgs, maxTabs: 1, checkFocusTrap: false }, unchecked.response);
    expect(unchecked.response.result()).toContain('Possible focus trap (heuristic focus cycle): not checked');
  });
});
