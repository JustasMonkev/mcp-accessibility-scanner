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

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { toolByName } from '@tests/helpers/tool';
import navigateTools from '@/tools/session/common';
import { Response } from '@/response';
import type { Context } from '@/browser/context';
import type { Tab } from '@/browser/tab';

describe('Navigate Tools', () => {
  const navigateTool = toolByName(navigateTools, 'browser_navigate');
  const backTool = toolByName(navigateTools, 'browser_navigate_back');
  let mockContext: Context;
  let mockTab: Tab;
  let mockPage: any;
  let response: Response;

  beforeEach(() => {
    mockPage = { url: () => 'https://example.com', goBack: vi.fn().mockResolvedValue(null) };
    mockTab = {
      page: mockPage,
      navigate: vi.fn().mockResolvedValue(undefined),
      goBackReturningOnDialog: vi.fn(async options => { await mockPage.goBack(options); return []; }),
      modalStates: vi.fn().mockReturnValue([]),
    } as any;
    mockContext = { currentTabOrDie: () => mockTab, ensureTab: vi.fn().mockResolvedValue(mockTab), config: {} } as any;
    response = new Response(mockContext, 'test_tool', {});
  });

  it('browser_navigate navigates with returnOnDialog, includes snapshot, and exposes schema/capability', async () => {
    expect(navigateTool.capability).toBe('core');
    expect(navigateTool.schema).toMatchObject({ title: 'Navigate to a URL', type: 'destructive' });
    const snapshotSpy = vi.spyOn(response, 'setIncludeSnapshot');
    await navigateTool.handle(mockContext, navigateTool.schema.inputSchema.parse({ url: 'https://example.com' }), response);
    expect(mockContext.ensureTab).toHaveBeenCalled();
    expect(mockTab.navigate).toHaveBeenCalledWith('https://example.com', { returnOnDialog: true, waitUntil: 'load' });
    expect(response.code()).toBe(`await page.goto('https://example.com');`);
    expect(snapshotSpy).toHaveBeenCalled();
  });

  it('replays the chosen navigation milestone and rejects unknown milestones', async () => {
    const url = 'https://example.com';
    expect(navigateTool.schema.inputSchema.safeParse({ url, waitUntil: 'commit' }).success).toBe(false);
    await navigateTool.handle(mockContext, { url, waitUntil: 'domcontentloaded' }, response);
    expect(mockTab.navigate).toHaveBeenCalledWith(url, { returnOnDialog: true, waitUntil: 'domcontentloaded' });
    expect(response.code()).toBe(`await page.goto('https://example.com', { waitUntil: 'domcontentloaded' });`);
  });

  it('browser_navigate_back waits for commit, emits code, includes snapshot, and exposes schema/capability', async () => {
    expect(backTool.capability).toBe('core');
    expect(backTool.schema).toMatchObject({ title: 'Go back', type: 'readOnly' });
    const snapshotSpy = vi.spyOn(response, 'setIncludeSnapshot');
    await backTool.handle(mockContext, {}, response);
    expect(mockPage.goBack).toHaveBeenCalledWith({ waitUntil: 'commit' });
    expect(snapshotSpy).toHaveBeenCalled();
    expect(response.code()).toContain('page.goBack');
  });
});
