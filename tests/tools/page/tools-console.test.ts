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

import { describe, it, expect, vi } from 'vitest';
import { toolByName } from '../../helpers/tool.js';
import consoleTools from '../../../src/tools/page/network.js';
import { Response } from '../../../src/response.js';
import type { Context } from '../../../src/browser/context.js';

describe('browser_console_messages tool', () => {
  const consoleTool = toolByName(consoleTools, 'browser_console_messages');
  const defaultMessages = [
    { type: 'log', text: 'Info message', toString: () => '[LOG] Info message @ test.js:10' },
    { type: 'error', text: 'Error occurred', toString: () => '[ERROR] Error occurred @ app.js:25' },
    { type: 'warning', text: 'Warning message', toString: () => '[WARNING] Warning message @ util.js:5' },
  ];
  const payload = Buffer.from('<p>hello</p>').toString('base64');

  it.each([
    {
      name: 'formats all console messages',
      messages: defaultMessages, omitted: 0,
      contains: ['[LOG]', 'Info message', '[ERROR]', 'Error occurred', '[WARNING]', 'Warning message'],
    },
    {
      name: 'reports omitted console message count',
      messages: defaultMessages, omitted: 12,
      firstLine: '12 earlier console messages were omitted; only the most recent 3 are kept.',
      contains: ['Info message'],
    },
    { name: 'handles empty console messages', messages: [], omitted: 0, exact: '' },
    {
      name: 'truncates data URL payloads in console messages',
      messages: [{ type: 'log', text: 'Data URL', toString: () => `[LOG] data:text/html;base64,${payload}` }],
      omitted: 0,
      contains: ['data:text/html;base64,...'],
      notContains: [payload],
    },
  ])('$name', async ({ messages, omitted, exact, firstLine, contains = [], notContains = [] }) => {
    const tab = { consoleMessages: vi.fn().mockReturnValue(messages), omittedConsoleMessages: vi.fn().mockReturnValue(omitted), modalStates: vi.fn().mockReturnValue([]) };
    const context = { currentTabOrDie: () => tab, config: {} } as unknown as Context;
    const response = new Response(context, 'browser_console_messages', {});
    await consoleTool.handle(context, {}, response);
    expect(tab.consoleMessages).toHaveBeenCalled();
    if (exact !== undefined)
      expect(response.result()).toBe(exact);
    if (firstLine !== undefined)
      expect(response.result().split('\n')[0]).toBe(firstLine);
    for (const text of contains)
      expect(response.result()).toContain(text);
    for (const text of notContains)
      expect(response.result()).not.toContain(text);
  });
});
