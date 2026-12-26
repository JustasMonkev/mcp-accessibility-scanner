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
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { toolByName } from '@tests/helpers/tool';
import commonTools from '@/tools/session/common';
import { Response } from '@/response';
import { resolveConfig } from '@/config';
import { Context } from '@/browser/context';
import { ExtensionContextFactory } from '@/extension/extensionContextFactory';
import type { Tab } from '@/browser/tab';

describe('Common Tools', () => {
  const closeTool = toolByName(commonTools, 'browser_close');
  const resizeTool = toolByName(commonTools, 'browser_resize');
  const emulateMediaTool = toolByName(commonTools, 'browser_emulate_media');
  const browser = useChromiumBrowser();
  let mockContext: Context;
  let mockTab: Tab;
  let mockPage: any;
  let response: Response;

  beforeEach(() => {
    mockPage = {
      url: () => 'https://example.com',
      setViewportSize: vi.fn().mockResolvedValue(undefined),
      emulateMedia: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mockTab = { page: mockPage, modalStates: vi.fn().mockReturnValue([]), waitForCompletion: vi.fn(async cb => await cb()) } as any;
    mockContext = { currentTabOrDie: () => mockTab, currentTab: () => mockTab, closeBrowserContext: vi.fn().mockResolvedValue(undefined), disconnectsOnClose: () => false, config: {} } as any;
    response = new Response(mockContext, 'test_tool', {});
  });

  it('closes context, resizes viewport with code, emulates media features, and exposes core capability', async () => {
    for (const name of ['browser_close', 'browser_resize', 'browser_emulate_media'] as const)
      expect(toolByName(commonTools, name).capability).toBe('core');

    await closeTool.handle(mockContext, {}, response);
    expect(mockContext.closeBrowserContext).toHaveBeenCalled();

    const resizeResp = new Response(mockContext, 'browser_resize', {});
    await resizeTool.handle(mockContext, { width: 1920, height: 1080 }, resizeResp);
    expect(mockTab.waitForCompletion).toHaveBeenCalled();
    expect(mockPage.setViewportSize).toHaveBeenCalledWith({ width: 1920, height: 1080 });
    expect(resizeResp.code()).toContain('setViewportSize');
    expect(resizeResp.code()).toContain('1920');
    expect(resizeResp.code()).toContain('1080');

    expect(emulateMediaTool.schema.idempotent).toBe(true);
    const mediaResp = new Response(mockContext, 'browser_emulate_media', {});
    await emulateMediaTool.handle(mockContext, { colorScheme: 'dark', reducedMotion: 'reduce', browserSessionId: 'bs_test' } as any, mediaResp);
    expect(mockPage.emulateMedia).toHaveBeenCalledWith({ colorScheme: 'dark', reducedMotion: 'reduce' });
    expect(mediaResp.code()).toContain('page.emulateMedia');

    mockPage.emulateMedia.mockClear();
    const emptyMediaResp = new Response(mockContext, 'browser_emulate_media', {});
    await emulateMediaTool.handle(mockContext, {}, emptyMediaResp);
    expect(mockPage.emulateMedia).not.toHaveBeenCalled();
    expect(emptyMediaResp.result()).toContain('Specify at least one media feature to emulate.');
  });

  it.each([
    ['another factory', { createContext: vi.fn() }, '', 1],
    ['ExtensionContextFactory', new ExtensionContextFactory({ browserChannel: 'chrome' }), 'Disconnected from the browser. Tabs may remain open.', 0],
  ])('browser_close with %s', async (_name, browserContextFactory, result, tabListings) => {
    const context = new Context({ tools: [], config: await resolveConfig({}), browserContextFactory, sessionLog: undefined, clientInfo: {} });
    const closeBrowserContext = vi.spyOn(context, 'closeBrowserContext');
    const closeResponse = new Response(context, 'browser_close', {});
    const setIncludeTabs = vi.spyOn(closeResponse, 'setIncludeTabs');
    await closeTool.handle(context, {}, closeResponse);
    expect(closeBrowserContext).toHaveBeenCalled();
    expect(closeResponse.result()).toBe(result);
    expect(setIncludeTabs).toHaveBeenCalledTimes(tabListings);
  });

  it('replaying browser_close closes every tab of the owning context but leaves other contexts open', async () => {
    const other = await browser.newPage();
    const indices = fc.integer({ min: 1, max: 4 }).chain(count => fc.tuple(fc.constant(count), fc.integer({ min: 0, max: count - 1 })));
    await fc.assert(fc.asyncProperty(indices, async ([count, index]) => {
      const owned = await browser.get().newContext();
      try {
        const pages = await Promise.all(Array.from({ length: count }, () => owned.newPage()));
        const fresh = new Response(mockContext, 'browser_close', {});
        await closeTool.handle(mockContext, {}, fresh);
        await new Function('page', 'return (async () => { ' + fresh.code() + ' })();')(pages[index]);
        expect(pages.every(page => page.isClosed())).toBe(true);
        expect(other.isClosed()).toBe(false);
      } finally {
        await owned.close();
      }
    }), { numRuns: 5, examples: [[[3, 1]]] });
  });
});
