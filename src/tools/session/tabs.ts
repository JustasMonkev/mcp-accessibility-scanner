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

import { z } from 'zod';
import { defineTool } from '@/tools/tool';
import type { Tab } from '@/browser/tab';

const minTimeoutMs = 30_000;
const maxTimeoutMs = 1_200_000;

function timeoutTool<Name extends string>(name: Name, title: string, purpose: string, description: string, set: (tab: Tab, ms: number) => void) {
  return defineTool({
    capability: 'core-tabs',
    schema: {
      name, title, type: 'destructive',
      description: `${description} Only affects existing tabs and does not persist across browser context recreation.`,
      inputSchema: z.object({ timeout: z.number().min(minTimeoutMs).max(maxTimeoutMs).describe(`Timeout in milliseconds for ${purpose} (${minTimeoutMs}-${maxTimeoutMs}ms)`) }),
    },
    handle: async (context, params, response) => {
      for (const tab of context.useTabs())
        set(tab, params.timeout);
      response.addResult(`${title} set to ${params.timeout}ms for all tabs.`);
      response.setIncludeTabs();
    },
  });
}

export default [
  defineTool({
    capability: 'core-tabs',
    schema: {
      name: 'browser_tabs', title: 'Manage tabs', description: 'List, create, close, or select a browser tab.', type: 'destructive',
      inputSchema: z.object({
        action: z.enum(['list', 'new', 'close', 'select']).describe('Operation to perform'),
        index: z.int().nonnegative().optional().describe('Zero-based tab index. Required for select, or to close a tab when the session has no current tab.'),
        isolatedContext: z.string().optional().describe('Accepted only for upstream @playwright/mcp compatibility. Only "default" (or omitting it) is supported; for a separate browser context use browser_session_open and pass its browserSessionId.'),
      }),
    },
    handle: async (context, params, response, signal) => {
      if (params.isolatedContext !== undefined && params.isolatedContext !== 'default')
        throw new Error(`isolatedContext "${params.isolatedContext}" is not supported. Call browser_session_open and pass the returned browserSessionId to browser_tabs and every later browser tool call to use a separate browser context.`);
      if (params.action === 'list' || params.action === 'new') {
        await (params.action === 'list' ? context.attachForTabListing(signal) : context.newTab());
        response.setIncludeTabs();
        return;
      }
      const idleNotice = await context.manageExistingTab(params.action, params.index, signal);
      if (idleNotice)
        response.addNotice(idleNotice);
      response.setIncludeSnapshot();
    },
  }),
  timeoutTool('browser_navigation_timeout', 'Navigation timeout', 'navigation', 'Sets the timeout for navigation and page load actions.', (tab, ms) => tab.page.setDefaultNavigationTimeout(ms)),
  timeoutTool('browser_default_timeout', 'Default timeout', 'default operations', 'Sets the default timeout for all Playwright operations (clicks, fills, etc).', (tab, ms) => tab.setDefaultTimeout(ms)),
];
