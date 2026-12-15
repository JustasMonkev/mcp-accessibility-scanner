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
import { textOf } from '../../helpers/fixtures.js';
import { toolByName } from '../../helpers/tool.js';
import tabsTools from '../../../src/tools/session/tabs.js';
import { Response } from '../../../src/response.js';
import { Context } from '../../../src/browser/context.js';
import type { Tab } from '../../../src/browser/tab.js';

describe('Tabs Tools', () => {
  const tabsTool = toolByName(tabsTools, 'browser_tabs');
  const navTimeoutTool = toolByName(tabsTools, 'browser_navigation_timeout');
  const defaultTimeoutTool = toolByName(tabsTools, 'browser_default_timeout');
  let mockContext: Context;
  let mockTab1: Tab;
  let mockTab2: Tab;
  let response: Response;

  beforeEach(() => {
    const makeTab = (url: string, title: string, current: boolean) => ({
      page: { url: () => url, setDefaultNavigationTimeout: vi.fn() },
      setDefaultTimeout: vi.fn(),
      lastTitle: () => title,
      isCurrentTab: () => current,
    }) as any;
    mockTab1 = makeTab('https://example.com', 'Example Page', true);
    mockTab2 = makeTab('https://other.com', 'Other Page', false);
    mockContext = {
      currentTab: () => mockTab1,
      currentTabOrDie: () => mockTab1,
      _tabs: [mockTab1, mockTab2],
      tabListing: Context.prototype.tabListing,
      useTabs: vi.fn(() => [mockTab1, mockTab2]),
      newTab: vi.fn().mockResolvedValue(mockTab2),
      manageExistingTab: vi.fn().mockResolvedValue(undefined),
      ensureTab: vi.fn().mockResolvedValue(mockTab1),
      takeDownloadErrors: vi.fn().mockReturnValue([]),
      config: { imageResponses: 'allow' },
    } as any;
    response = new Response(mockContext, 'test_tool', {});
  });

  it('lists tabs, handles new/select/close actions, validates indices, and exposes core-tabs capability', async () => {
    expect(tabsTools.every(t => t.capability === 'core-tabs')).toBe(true);
    for (const index of [-1, 0.5])
      expect(tabsTool.schema.inputSchema.safeParse({ action: 'select', index }).success).toBe(false);

    await tabsTool.handle(mockContext, { action: 'list' }, response);
    expect(mockContext.ensureTab).toHaveBeenCalled();
    expect(textOf(response.serialize())).toContain([
      '### Open tabs',
      '- 0: (current) [Example Page] (https://example.com)',
      '- 1: [Other Page] (https://other.com)',
    ].join('\n'));

    await tabsTool.handle(mockContext, { action: 'new', isolatedContext: 'default' }, response);
    expect(mockContext.newTab).toHaveBeenCalled();

    await tabsTool.handle(mockContext, { action: 'select', index: 1 }, response);
    expect(mockContext.manageExistingTab).toHaveBeenCalledWith('select', 1, undefined);

    await tabsTool.handle(mockContext, { action: 'close', index: 1 }, response);
    expect(mockContext.manageExistingTab).toHaveBeenCalledWith('close', 1, undefined);

    await tabsTool.handle(mockContext, { action: 'close' }, response);
    expect(mockContext.manageExistingTab).toHaveBeenCalledWith('close', undefined, undefined);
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

  it('sets navigation and default timeouts for all tabs', async () => {
    await navTimeoutTool.handle(mockContext, { timeout: 60000 }, response);
    expect(mockTab1.page.setDefaultNavigationTimeout).toHaveBeenCalledWith(60000);
    expect(mockTab2.page.setDefaultNavigationTimeout).toHaveBeenCalledWith(60000);
    expect(response.result()).toContain('60000ms');

    const defaultResp = new Response(mockContext, 'browser_default_timeout', {});
    await defaultTimeoutTool.handle(mockContext, { timeout: 30000 }, defaultResp);
    expect(mockTab1.setDefaultTimeout).toHaveBeenCalledWith(30000);
    expect(mockTab2.setDefaultTimeout).toHaveBeenCalledWith(30000);
    expect(defaultResp.result()).toContain('30000ms');
  });
});
