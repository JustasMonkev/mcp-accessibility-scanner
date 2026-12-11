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
import { toolByName } from '../../helpers/tool.js';
import mouseTools from '../../../src/tools/page/mouse.js';
import { Response } from '../../../src/response.js';
import type { Context } from '../../../src/browser/context.js';
import type { Tab } from '../../../src/browser/tab.js';

describe('Mouse Tools', () => {
  let mockContext: Context;
  let mockClick: ReturnType<typeof vi.fn>;
  let response: Response;

  const clickTool = toolByName(mouseTools, 'browser_mouse_click_xy');

  beforeEach(() => {
    mockClick = vi.fn().mockResolvedValue(undefined);

    const mockTab = {
      modalStates: vi.fn().mockReturnValue([]),
      page: { mouse: { click: mockClick } },
      waitForCompletion: vi.fn(async (cb: () => Promise<void>) => cb()),
    } as unknown as Tab;

    mockContext = {
      currentTabOrDie: () => mockTab,
      config: {},
    } as unknown as Context;

    response = new Response(mockContext, 'browser_mouse_click_xy', {});
  });

  it('rejects invalid click counts and delays while replaying every supported combination of mouse options', async () => {
    const bounded = fc.option(fc.integer({ min: -3, max: 15 }), { nil: undefined });
    await fc.assert(fc.asyncProperty(bounded, bounded, fc.integer(), fc.integer(), fc.option(fc.constantFrom('left', 'middle', 'right'), { nil: undefined }),
        async (clickCount, delay, x, y, button) => {
          const params = clickTool.schema.inputSchema.safeParse({ element: 'target', x, y, clickCount, delay, button });
          expect(params.success).toBe((clickCount ?? 1) >= 1 && (delay ?? 0) >= 0);
          if (!params.success)
            return;
          const fresh = new Response(mockContext, 'browser_mouse_click_xy', {});
          mockClick.mockClear();
          await clickTool.handle(mockContext, params.data, fresh);
          const click = vi.fn();
          await new Function('page', 'return (async () => {\n' + fresh.code() + '\n})();')({ mouse: { click } });
          const options = Object.fromEntries(Object.entries({ button, clickCount, delay }).filter(([, value]) => value !== undefined));
          expect(click.mock.calls[0]).toEqual(Object.keys(options).length ? [x, y, options] : [x, y]);
          expect(mockClick).toHaveBeenCalledExactlyOnceWith(x, y, { button, clickCount, delay });
        }));
  });

  it('performs a default left click without emitting options', async () => {
    await clickTool.handle(mockContext, { element: 'target', x: 10, y: 20 }, response);

    expect(mockClick).toHaveBeenCalledWith(10, 20, {
      button: undefined,
      clickCount: undefined,
      delay: undefined,
    });
    expect(response.code()).toContain('await page.mouse.click(10, 20);');
  });

});
