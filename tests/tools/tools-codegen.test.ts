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
import { describe, expect, it, vi } from 'vitest';
import { toolByName } from '../helpers/tool.js';
import keyboardTools from '../../src/tools/page/keyboard.js';
import navigateTools from '../../src/tools/session/navigate.js';
import { Response } from '../../src/response.js';

describe('tool code generation', () => {
  it('replays navigation URLs and keyboard input as one unchanged argument', async () => {
    const token = fc.string({ unit: fc.constantFrom('a', 'ø', "'", '"', '\\', '\n', '\r', '`', '$', ' ') });
    const navigate = toolByName(navigateTools, 'browser_navigate');
    const pressKey = toolByName(keyboardTools, 'browser_press_key');
    await fc.assert(fc.asyncProperty(token.map(text => 'https://example.com/' + text), token, async (url, key) => {
      const tab = {
        modalStates: () => [], navigate: vi.fn(),
        page: { keyboard: { press: vi.fn() } },
        waitForCompletion: async (run: () => Promise<void>) => run(),
      };
      const context = { config: {}, ensureTab: async () => tab, currentTabOrDie: () => tab };
      for (const [tool, args, expectedCall] of [
        [navigate, { url }, ['goto', url]],
        [pressKey, { key }, ['press', key]],
      ] as const) {
        const response = new Response(context as any, tool.schema.name, args);
        await tool.handle(context as any, args as any, response);
        const calls: unknown[][] = [];
        const page = {
          goto: (...values: unknown[]) => calls.push(['goto', ...values]),
          keyboard: { press: (...values: unknown[]) => calls.push(['press', ...values]) },
        };
        await new Function('page', `return (async () => {\n${response.code()}\n})();`)(page);
        expect(calls).toStrictEqual([expectedCall]);
      }
    }), { examples: [
      ['https://example.com', "'"],
      ["https://example.com/it's", "it's"],
      ['https://example.com/\n', '\n'],
      ['https://example.com/\\', '\\'],
      ['https://example.com/', '\ninvalid javascript }'],
    ] });
  });
});
