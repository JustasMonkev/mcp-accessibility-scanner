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
import tabsTools from '../src/tools/tabs.js';
import { Response } from '../src/response.js';
import type { Context } from '../src/context.js';
import type { Tab } from '../src/tab.js';

describe('Tabs Tools', () => {
  let mockContext: Context;
  let mockTab1: Tab;
  let mockTab2: Tab;
  let response: Response;

  beforeEach(() => {
    mockTab1 = {
      page: {
        url: () => 'https://example.com',
        setDefaultNavigationTimeout: vi.fn(),
        setDefaultTimeout: vi.fn(),
      },
      setDefaultTimeout: vi.fn((timeout: number) => mockTab1.page.setDefaultTimeout(timeout)),
      lastTitle: () => 'Example Page',
      isCurrentTab: () => true,
    } as any;

    mockTab2 = {
      page: {
        url: () => 'https://other.com',
        setDefaultNavigationTimeout: vi.fn(),
        setDefaultTimeout: vi.fn(),
      },
      setDefaultTimeout: vi.fn((timeout: number) => mockTab2.page.setDefaultTimeout(timeout)),
      lastTitle: () => 'Other Page',
      isCurrentTab: () => false,
    } as any;

    mockContext = {
      currentTabOrDie: () => mockTab1,
      tabs: () => [mockTab1, mockTab2],
      useTabs: vi.fn(() => [mockTab1, mockTab2]),
      newTab: vi.fn().mockResolvedValue(mockTab2),
      manageExistingTab: vi.fn().mockResolvedValue(undefined),
      ensureTab: vi.fn().mockResolvedValue(mockTab1),
      takeDownloadErrors: vi.fn().mockReturnValue([]),
      config: {
        imageResponses: 'allow',
      },
    } as any;

    response = new Response(mockContext, 'test_tool', {});
  });

  describe('browser_tabs tool', () => {
    const tabsTool = tabsTools.find(t => t.schema.name === 'browser_tabs')!;

    it('should have correct schema', () => {
      expect(tabsTool.schema.title).toBe('Manage tabs');
      expect(tabsTool.schema.type).toBe('destructive');
    });

    it('should list tabs', async () => {
      await tabsTool.handle(mockContext, { action: 'list' }, response);

      expect(mockContext.ensureTab).toHaveBeenCalled();
      const serialized = response.serialize();
      expect(serialized.content[0].text).toContain([
        '### Open tabs',
        '- 0: (current) [Example Page] (https://example.com)',
        '- 1: [Other Page] (https://other.com)',
      ].join('\n'));
    });

    it('should create new tab', async () => {
      await tabsTool.handle(mockContext, { action: 'new' }, response);

      expect(mockContext.newTab).toHaveBeenCalled();
    });

    it('rejects any unsupported isolation name before attaching, choosing or modifying any tab', async () => {
      const freshName = fc.string().filter(name => name !== 'default');
      await fc.assert(fc.asyncProperty(freshName, fc.constantFrom('list', 'select', 'close', 'new'), fc.nat(10), async (isolatedContext, action, index) => {
        await expect(tabsTool.handle(mockContext, { isolatedContext, action, index }, response)).rejects.toThrow('is not supported');
        expect(mockContext.ensureTab).not.toHaveBeenCalled();
        expect(mockContext.newTab).not.toHaveBeenCalled();
        expect(mockContext.manageExistingTab).not.toHaveBeenCalled();
      }), { examples: [['', 'new', 0]] });
    });

    it('should reject isolatedContext other than default without creating a tab', async () => {
      const params = tabsTool.schema.inputSchema.parse({ action: 'new', isolatedContext: 'signed-in' });
      await expect(
          tabsTool.handle(mockContext, params, response)
      ).rejects.toThrow('isolatedContext "signed-in" is not supported');
      expect(mockContext.newTab).not.toHaveBeenCalled();
    });

    it('should accept isolatedContext default and create new tab', async () => {
      await tabsTool.handle(mockContext, { action: 'new', isolatedContext: 'default' }, response);

      expect(mockContext.newTab).toHaveBeenCalled();
    });

    it('should select tab by index', async () => {
      await tabsTool.handle(mockContext, { action: 'select', index: 1 }, response);

      expect(mockContext.manageExistingTab).toHaveBeenCalledWith('select', 1, undefined);
    });

    it.each([-1, 0.5])('rejects an invalid tab index (%s)', index => {
      expect(tabsTool.schema.inputSchema.safeParse({ action: 'select', index }).success).toBe(false);
    });

    it('should close tab by index', async () => {
      await tabsTool.handle(mockContext, { action: 'close', index: 1 }, response);

      expect(mockContext.manageExistingTab).toHaveBeenCalledWith('close', 1, undefined);
    });

    it('should close current tab when no index provided', async () => {
      await tabsTool.handle(mockContext, { action: 'close' }, response);

      expect(mockContext.manageExistingTab).toHaveBeenCalledWith('close', undefined, undefined);
    });
  });

  describe('browser_navigation_timeout tool', () => {
    const navTimeoutTool = tabsTools.find(t => t.schema.name === 'browser_navigation_timeout')!;

    it('should set navigation timeout for all tabs', async () => {
      await navTimeoutTool.handle(mockContext, { timeout: 60000 }, response);

      expect(mockTab1.page.setDefaultNavigationTimeout).toHaveBeenCalledWith(60000);
      expect(mockTab2.page.setDefaultNavigationTimeout).toHaveBeenCalledWith(60000);
      expect(response.result()).toContain('60000ms');
    });
  });

  describe('browser_default_timeout tool', () => {
    const defaultTimeoutTool = tabsTools.find(t => t.schema.name === 'browser_default_timeout')!;

    it('should set default timeout for all tabs', async () => {
      await defaultTimeoutTool.handle(mockContext, { timeout: 30000 }, response);

      expect(mockTab1.setDefaultTimeout).toHaveBeenCalledWith(30000);
      expect(mockTab2.setDefaultTimeout).toHaveBeenCalledWith(30000);
      expect(mockTab1.page.setDefaultTimeout).toHaveBeenCalledWith(30000);
      expect(mockTab2.page.setDefaultTimeout).toHaveBeenCalledWith(30000);
      expect(response.result()).toContain('30000ms');
    });
  });

  it('should all have core-tabs capability', () => {
    tabsTools.forEach(tool => {
      expect(tool.capability).toBe('core-tabs');
    });
  });
});
