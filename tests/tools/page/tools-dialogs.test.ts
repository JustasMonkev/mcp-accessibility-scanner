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

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserContext } from 'playwright-core';
import { canLaunchBundledChromium } from '../../helpers/chromium.js';
import { textOf, useChromiumBrowser } from '../../helpers/fixtures.js';
import dialogTools from '../../../src/tools/page/dialogs.js';
import { Response } from '../../../src/response.js';
import { BrowserServerBackend } from '../../../src/browserServerBackend.js';
import { resolveConfig } from '../../../src/config.js';
import type { Context } from '../../../src/browser/context.js';
import type { Tab } from '../../../src/browser/tab.js';

const handleDialogTool = dialogTools.find(t => t.schema.name === 'browser_handle_dialog')!;
const hasBundledChromium = await canLaunchBundledChromium();

describe('browser_handle_dialog', () => {
  let mockContext: Context;
  let mockTab: Tab;
  let response: Response;
  let dialogState: any;
  let dialog: { accept: ReturnType<typeof vi.fn>; dismiss: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    dialog = { accept: vi.fn().mockResolvedValue(undefined), dismiss: vi.fn().mockResolvedValue(undefined) };
    dialogState = { type: 'dialog' as const, description: '"confirm" dialog with message "Proceed?"', dialog };
    mockTab = {
      modalStates: vi.fn().mockReturnValue([dialogState]),
      modalStatesMarkdown: vi.fn().mockReturnValue([]),
      clearModalState: vi.fn(),
      waitForCompletionWithModalOpen: vi.fn(async (cb: () => Promise<void>) => await cb()),
    } as any;
    mockContext = { currentTabOrDie: () => mockTab, config: {} } as any;
    response = new Response(mockContext, 'browser_handle_dialog', {});
  });

  it('accepts a live dialog and clears its state', async () => {
    await handleDialogTool.handle(mockContext, { accept: true, promptText: 'hi' }, response);
    expect(dialog.accept).toHaveBeenCalledWith('hi');
    expect(mockTab.clearModalState).toHaveBeenCalledWith(dialogState);
    expect(response.isError()).not.toBe(true);
    expect(response.result()).not.toContain('already closed');
  });

  it.each([
    { name: 'accept protocol error', accept: true, error: 'dialog.accept: Protocol error (Page.handleJavaScriptDialog): No dialog is showing' },
    { name: 'dismiss client guard', accept: false, error: 'Cannot dismiss dialog which is already handled!' },
  ])('recovers when $name indicates out-of-band close', async ({ accept, error }) => {
    (accept ? dialog.accept : dialog.dismiss).mockRejectedValue(new Error(error));
    await handleDialogTool.handle(mockContext, { accept }, response);
    expect(mockTab.clearModalState).toHaveBeenCalledWith(dialogState);
    expect(response.isError()).not.toBe(true);
    expect(response.result()).toContain('already closed out of band');
  });

  it.each([
    ['timeout error', 'dialog.accept: Timeout 5000ms exceeded', 'Timeout 5000ms exceeded'],
    ['ordinary error mentioning dialog', 'page crashed while a dialog was open', 'page crashed'],
  ])('rethrows %s while clearing state', async (_name, error, expected) => {
    dialog.accept.mockRejectedValue(new Error(error));
    await expect(handleDialogTool.handle(mockContext, { accept: true }, response)).rejects.toThrow(expected);
    expect(mockTab.clearModalState).toHaveBeenCalledWith(dialogState);
  });
});

describe.skipIf(!hasBundledChromium)('out-of-band dialog close in a real browser', () => {
  const browser = useChromiumBrowser();
  let browserContext: BrowserContext | undefined;
  let backend: BrowserServerBackend | undefined;

  afterEach(async () => {
    backend?.serverClosed();
    await browserContext?.close().catch(() => undefined);
    browserContext = backend = undefined;
  });

  it('unblocks the session when a dialog is closed through a CDP side-channel', async () => {
    const config = await resolveConfig({
      browser: { browserName: 'chromium', isolated: true, launchOptions: { headless: true, chromiumSandbox: false } },
      timeouts: { navigationTimeout: 15000, defaultTimeout: 5000 },
    });
    backend = new BrowserServerBackend(config, {
      createContext: async () => {
        browserContext = await browser.get().newContext();
        await browserContext.route('http://fixture.local/**', route => route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html lang="en"><head><title>Dialogs</title></head><body><button type="button">Ok</button></body></html>',
        }));
        return { browserContext, close: async () => { await browserContext?.close(); } };
      },
    });
    await backend.initialize({} as any, { name: 'vitest', version: 'dialogs' });

    expect((await backend.callTool('browser_navigate', { url: 'http://fixture.local/' })).isError).not.toBe(true);
    const page = browserContext!.pages()[0];
    const cdp = await browserContext!.newCDPSession(page);
    await cdp.send('Page.enable');

    const evaluateResult = await backend.callTool('browser_evaluate', { function: '() => confirm("out of band?")' });
    expect(textOf(evaluateResult)).toContain('"confirm" dialog with message "out of band?"');

    await cdp.send('Page.handleJavaScriptDialog', { accept: false });
    let snapshotText = '';
    await vi.waitFor(async () => {
      const snapshotResult = await backend!.callTool('browser_snapshot', {});
      expect(snapshotResult.isError).not.toBe(true);
      snapshotText = textOf(snapshotResult);
      expect(snapshotText).toContain('button "Ok"');
    });
    expect(snapshotText).not.toContain('"confirm" dialog');
  });
});
