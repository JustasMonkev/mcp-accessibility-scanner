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
import auditKeyboardTools from '@/tools/audits/auditKeyboard';
import { Response } from '@/response';
import { Tab } from '@/browser/tab';
import type { FocusPoint } from '@/tools/audits/auditKeyboard';
import { makeTempDir } from '@tests/helpers/fixtures';
import { focusPointFactory } from '@tests/tools/audits/keyboard/focusPoint';

const focusPoint = focusPointFactory(40);

function createHarness(sequence: FocusPoint[], requestContext?: any) {
  let index = 0;
  const focusState = {
    dispose: vi.fn(async () => undefined),
  };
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
    evaluateHandle: vi.fn(async (): Promise<typeof focusState | typeof documentState> => documentState).mockResolvedValueOnce(focusState),
    waitForURL: vi.fn(async () => undefined),
    keyboard: {
      press: vi.fn(async (_key: string) => undefined),
    },
    url: vi.fn(() => 'https://example.com/'),
    screenshot: vi.fn(async (_options: { path: string; fullPage: boolean }) => undefined),
  };

  const outputFile = vi.fn(async (name: string) => `/tmp/${name}`);
  const tab: any = {
    modalStates: vi.fn(() => []),
    waitForCompletion: vi.fn(async (callback: () => Promise<void>) => await callback()),
    page,
    context: { outputFile },
    url: Tab.prototype.url,
    saveFullPageScreenshot: Tab.prototype.saveFullPageScreenshot,
  };

  const context: any = {
    currentTabOrDie: vi.fn(() => tab),
    config: {},
  };

  const response = new Response(context, 'audit_keyboard', {}, requestContext);
  return { context, page, outputFile, response, documentState };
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

  it('deletes a partly written issue screenshot when the capture fails', async () => {
    const dir = await makeTempDir();
    const { context, page, outputFile, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false }),
    ]);
    outputFile.mockImplementation(async name => path.join(dir, name));
    page.screenshot.mockImplementation(async options => {
      fs.writeFileSync(options.path, 'partial');
      throw new Error('ENOSPC: no space left on device');
    });

    await expect(tool.handle(context, tool.schema.inputSchema.parse({ maxTabs: 1, screenshotOnIssue: true }), response)).rejects.toThrow('ENOSPC');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('deletes its auto-named report and issue screenshots when the report write fails', async () => {
    const dir = await makeTempDir();
    const { context, page, outputFile, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false }),
    ]);
    outputFile.mockImplementation(async name => path.join(dir, name));
    page.screenshot.mockImplementation(async options => { fs.writeFileSync(options.path, 'png'); });
    writeFileSpy.mockImplementation(async (file: string) => {
      fs.writeFileSync(file, '{"partial":');
      throw new Error('ENOSPC: no space left on device');
    });

    await expect(tool.handle(context, tool.schema.inputSchema.parse({ maxTabs: 1, screenshotOnIssue: true }), response)).rejects.toThrow('ENOSPC');
    expect(fs.readdirSync(dir)).toHaveLength(2);
    await response.cleanupFilesOnError();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each([undefined, 'relative', 'absolute'] as const)('renders issue screenshots with policy %s and respects maxIssueScreenshots', async filePaths => {
    const { context, page, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false, boundingBox: null, inViewport: false }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false, boundingBox: null, inViewport: false }),
    ]);

    context.config.filePaths = filePaths;

    await tool.handle(context, tool.schema.inputSchema.parse({
      maxTabs: 2,
      stopOnCycle: false,
      checkSkipLink: false,
      checkFocusTrap: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 10,
      screenshotOnIssue: true,
      maxIssueScreenshots: 1,
    }), response);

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

    await tool.handle(context, tool.schema.inputSchema.parse({
      maxTabs: 3,
      stopOnCycle: false,
      checkSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
    }), response);

    const text = response.result();
    expect(text).toContain('Target size below 24x24 CSS px');
    expect(text).toContain('Tiny link is 12x12 CSS px');
    expect(text).toContain('Buried hidden behind div#sticky-footer');
    expect(text).not.toContain('Compliant');
    const report = JSON.parse(writeFileSpy.mock.calls[0]?.[1] as string);
    expect(report.targetSizeIssues).toHaveLength(1);
    expect(report.focusObscuredIssues).toHaveLength(1);
    expect(response.structuredContent()?.summary).toMatchObject({
      targetSizeIssueCount: 1,
      focusObscuredIssueCount: 1,
    });
  });

  it('does not attribute unmeasurable target geometry to budget exhaustion', async () => {
    const { context, response } = createHarness([
      focusPoint({ tagName: 'BODY' }),
      focusPoint({ tagName: 'BUTTON', isPointerTarget: true, targetBox: null, targetSpacing: 'inconclusive' }),
    ]);
    await tool.handle(context, tool.schema.inputSchema.parse({ maxTabs: 1 }), response);
    expect(response.result()).toContain('Target size inconclusive (unmeasurable geometry or spacing search limit');
    expect(response.structuredContent()).toMatchObject({ summary: { targetSizeInconclusiveCount: 1 } });
  });

  it('distinguishes disabled checks from negative results', async () => {
    const { context, response } = createHarness([
      focusPoint({ tagName: 'BODY' }),
      focusPoint({ tagName: 'A', name: 'Skip to content', href: '#main' }),
    ]);
    await tool.handle(context, tool.schema.inputSchema.parse({
      maxTabs: 1, checkSkipLink: false, checkFocusVisibility: false, checkFocusJumps: false,
      checkTargetSize: false, checkFocusObscured: false,
    }), response);
    const text = response.result();
    expect(text).toContain('Skip link: not checked');
    expect(text).toContain('No visible focus indicator: not checked');
    expect(text).toContain('Focus jumps: not checked');
    expect(text).toMatch(/Target size below .*: not checked/);
    expect(text).toMatch(/Focus entirely obscured .*: not checked/);
    expect(text).not.toContain('- None');
    expect(response.structuredContent()).toMatchObject({ summary: {
      skipLinkFound: false, focusVisibilityIssueCount: 0, focusJumpIssueCount: 0, targetSizeIssueCount: 0, focusObscuredIssueCount: 0,
    } });
  });

  it('emits progress notifications for each keyboard step', async () => {
    const sendNotification = vi.fn(async () => undefined);
    const { context, response } = createHarness([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
    ], {
      _meta: { progressToken: 'progress-keyboard' },
      sendNotification,
      signal: new AbortController().signal,
    });

    await tool.handle(context, tool.schema.inputSchema.parse({
      maxTabs: 2,
      stopOnCycle: false,
      checkSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
    }), response);

    expect(sendNotification).toHaveBeenCalledTimes(2);
    for (const step of [1, 2]) {
      expect(sendNotification).toHaveBeenNthCalledWith(step, expect.objectContaining({
        method: 'notifications/progress',
        params: expect.objectContaining({
          progressToken: 'progress-keyboard',
          progress: step,
          total: 2,
          message: expect.stringContaining(`${step}/2`),
        }),
      }));
    }
  });

  it('labels keyboard focus cycles as possible focus traps', async () => {
    const args = (extra = {}) => tool.schema.inputSchema.parse({ maxTabs: 3, checkSkipLink: false, checkTargetSize: false, checkFocusObscured: false, ...extra });
    const button = (name: string, id: string) => focusPoint({ role: 'button', name, tagName: 'BUTTON', id });
    const body = focusPoint({ role: 'document', tagName: 'BODY' });

    const clean = createHarness([body, button('One', 'one'), button('Two', 'two'), button('Three', 'three')]);
    await tool.handle(clean.context, args(), clean.response);
    expect(clean.response.result()).toContain('Possible focus trap (heuristic focus cycle): no (within tested stops)');
    expect(clean.response.result()).toContain('Browser evidence only:');

    const flagged = createHarness([body, button('Trapped', 'trapped'), button('Trapped', 'trapped')]);
    await tool.handle(flagged.context, args(), flagged.response);
    expect(flagged.response.result()).toContain('Possible focus trap (heuristic focus cycle): yes (step 2; verify keyboard escape manually)');
    expect(flagged.response.structuredContent()?.summary).toMatchObject({ focusTrapDetected: true, focusTrapStep: 2 });

    const unchecked = createHarness([body, button('One', 'one')]);
    await tool.handle(unchecked.context, args({ maxTabs: 1, checkFocusTrap: false }), unchecked.response);
    expect(unchecked.response.result()).toContain('Possible focus trap (heuristic focus cycle): not checked');
  });
});
