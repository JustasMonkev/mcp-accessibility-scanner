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
import { defineTool } from '../tool.js';
import type { Tab } from '../../browser/tab.js';

const minTimeoutMs = 30_000;
const maxTimeoutMs = 1_200_000;

const timeoutSchema = (purpose: string) => z.number().min(minTimeoutMs).max(maxTimeoutMs).describe(`Timeout in milliseconds for ${purpose} (${minTimeoutMs}-${maxTimeoutMs}ms)`);

const browserTabs = defineTool({
  capability: 'core-tabs',
  schema: {
    name: 'browser_tabs',
    title: 'Manage tabs',
    description: 'List, create, close, or select a browser tab.',
    inputSchema: z.object({
      action: z.enum(['list', 'new', 'close', 'select']).describe('Operation to perform'),
      index: z.int().nonnegative().optional().describe('Zero-based tab index. Required for select, or to close a tab when the session has no current tab.'),
      isolatedContext: z.string().optional().describe('Accepted only for upstream @playwright/mcp compatibility. Only "default" (or omitting it) is supported; for a separate browser context use browser_session_open and pass its browserSessionId.'),
    }),
    type: 'destructive',
  },
  handle: async (context, params, response, signal) => {
    if (params.isolatedContext !== undefined && params.isolatedContext !== 'default')
      throw new Error(`isolatedContext "${params.isolatedContext}" is not supported. Call browser_session_open and pass the returned browserSessionId to browser_tabs and every later browser tool call to use a separate browser context.`);
    switch (params.action) {
      case 'list':
        await context.ensureTab(signal);
        response.setIncludeTabs();
        return;
      case 'new':
        await context.newTab();
        response.setIncludeTabs();
        return;
      case 'close':
      case 'select': {
        const idleNotice = await context.manageExistingTab(params.action, params.index, signal);
        if (idleNotice)
          response.addNotice(idleNotice);
        response.setIncludeSnapshot();
        return;
      }
    }
  },
});

type TimeoutTool<Name extends string> = {
  name: Name;
  title: string;
  purpose: string;
  description: string;
  set: (tab: Tab, ms: number) => void;
};

function timeoutTool<Name extends string>({ name, title, purpose, description, set }: TimeoutTool<Name>) {
  return defineTool({
    capability: 'core-tabs',
    schema: {
      name,
      title,
      description: `${description} Only affects existing tabs and does not persist across browser context recreation.`,
      inputSchema: z.object({ timeout: timeoutSchema(purpose) }),
      type: 'destructive',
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
  browserTabs,
  timeoutTool({
    name: 'browser_navigation_timeout',
    title: 'Navigation timeout',
    purpose: 'navigation',
    description: 'Sets the timeout for navigation and page load actions.',
    set: (tab, ms) => tab.page.setDefaultNavigationTimeout(ms),
  }),
  timeoutTool({
    name: 'browser_default_timeout',
    title: 'Default timeout',
    purpose: 'default operations',
    description: 'Sets the default timeout for all Playwright operations (clicks, fills, etc).',
    set: (tab, ms) => tab.setDefaultTimeout(ms),
  }),
];
