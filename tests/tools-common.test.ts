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
import commonTools from '../src/tools/common.js';
import { Response } from '../src/response.js';
import type { Context } from '../src/context.js';
import type { Tab } from '../src/tab.js';

describe('Common Tools', () => {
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

    mockTab = {
      page: mockPage,
      modalStates: vi.fn().mockReturnValue([]),
      waitForCompletion: vi.fn().mockImplementation(async cb => await cb()),
    } as any;

    mockContext = {
      currentTabOrDie: () => mockTab,
      currentTab: () => mockTab,
      closeBrowserContext: vi.fn().mockResolvedValue(undefined),
      config: {},
    } as any;

    response = new Response(mockContext, 'test_tool', {});
  });

  describe('browser_close tool', () => {
    const closeTool = commonTools.find(t => t.schema.name === 'browser_close')!;

    it('should have correct schema', () => {
      expect(closeTool.schema.title).toBe('Close browser');
      expect(closeTool.schema.type).toBe('readOnly');
    });

    it('should close browser context', async () => {
      await closeTool.handle(mockContext, {}, response);

      expect(mockContext.closeBrowserContext).toHaveBeenCalled();
    });

    it('replaying browser_close closes every tab of the owning context but leaves other contexts open', async () => {
      const { chromium } = await import('playwright');
      const browser = await chromium.launch();
      try {
        const other = await browser.newPage();
        const indices = fc.integer({ min: 1, max: 4 }).chain(count => fc.tuple(fc.constant(count), fc.integer({ min: 0, max: count - 1 })));
        await fc.assert(fc.asyncProperty(indices, async ([count, index]) => {
          const owned = await browser.newContext();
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
      } finally {
        await browser.close();
      }
    });

    it('should generate close code that replays with only the page binding', async () => {
      await closeTool.handle(mockContext, {}, response);

      const closeContext = vi.fn().mockResolvedValue(undefined);
      const page = { context: () => ({ close: closeContext }) };
      await new Function('page', `return (async () => { ${response.code()} })();`)(page);

      expect(closeContext).toHaveBeenCalledTimes(1);
    });
  });

  describe('browser_resize tool', () => {
    const resizeTool = commonTools.find(t => t.schema.name === 'browser_resize')!;

    it('should have correct schema', () => {
      expect(resizeTool.schema.title).toBe('Resize browser window');
      expect(resizeTool.schema.type).toBe('readOnly');
    });

    it('should resize viewport', async () => {
      await resizeTool.handle(mockContext, { width: 1920, height: 1080 }, response);

      expect(mockTab.waitForCompletion).toHaveBeenCalled();
      expect(mockPage.setViewportSize).toHaveBeenCalledWith({ width: 1920, height: 1080 });
    });

    it('should generate resize code', async () => {
      await resizeTool.handle(mockContext, { width: 800, height: 600 }, response);

      expect(response.code()).toContain('setViewportSize');
      expect(response.code()).toContain('800');
      expect(response.code()).toContain('600');
    });
  });

  describe('browser_emulate_media tool', () => {
    const emulateMediaTool = commonTools.find(t => t.schema.name === 'browser_emulate_media')!;

    it('emulates only the supplied media features', async () => {
      expect(emulateMediaTool.schema.idempotent).toBe(true);
      const params = { colorScheme: 'dark', reducedMotion: 'reduce', browserSessionId: 'bs_test' } as const;
      await emulateMediaTool.handle(mockContext, params, response);

      expect(mockPage.emulateMedia).toHaveBeenCalledWith({ colorScheme: 'dark', reducedMotion: 'reduce' });
      expect(mockTab.waitForCompletion).toHaveBeenCalledTimes(1);
      expect(response.code()).toContain('page.emulateMedia');
    });

    it('rejects a call with no media feature', async () => {
      await emulateMediaTool.handle(mockContext, {}, response);

      expect(mockPage.emulateMedia).not.toHaveBeenCalled();
      expect(response.result()).toContain('Specify at least one media feature to emulate.');
    });
  });

  describe('Tool capabilities', () => {
    it('should all have core capability', () => {
      commonTools.forEach(tool => {
        expect(tool.capability).toBe('core');
      });
    });
  });
});
