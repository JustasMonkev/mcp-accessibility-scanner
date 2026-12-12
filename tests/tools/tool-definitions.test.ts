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
import { defineTabTool, defineTool } from '../../src/tools/tool.js';
import { z } from 'zod';
import type { Response } from '../../src/response.js';
import type { Context } from '../../src/browser/context.js';

describe('Tool Definitions', () => {
  it('prepares distinct calls with their validated inputs before running either handler', async () => {
    const handle = vi.fn(async () => {});
    const tool = defineTool({
      capability: 'core',
      schema: {
        name: 'prepared_tool',
        title: 'Prepared tool',
        description: 'Testing input binding',
        inputSchema: z.object({ label: z.string().trim().default('untitled') }),
        type: 'readOnly',
      },
      handle,
    });
    const first = tool.prepare({ label: ' first ', extra: true });
    const second = tool.prepare(undefined);
    expect(first.params).toEqual({ label: 'first' });
    expect(second.params).toEqual({ label: 'untitled' });
    expect(() => tool.prepare({ label: 1 })).toThrow('Invalid input for tool "prepared_tool"');
    expect(handle).not.toHaveBeenCalled();

    const context = {} as Context;
    const response = {} as Response;
    const signal = new AbortController().signal;
    await second.run(context, response);
    await first.run(context, response, signal);
    expect(handle).toHaveBeenNthCalledWith(1, context, second.params, response, undefined);
    expect(handle).toHaveBeenNthCalledWith(2, context, first.params, response, signal);
  });

  it.each([
    { scenario: 'forwards the current tab and signal', dialog: false, clears: false, allowed: true },
    { scenario: 'blocks a tool that cannot handle an open dialog', dialog: true, clears: false, allowed: false },
    { scenario: 'requires an open dialog to clear it', dialog: false, clears: true, allowed: false },
    { scenario: 'allows a matching dialog handler', dialog: true, clears: true, allowed: true },
  ])('defineTabTool: $scenario', async ({ dialog, clears, allowed }) => {
    const tab = {
      modalStates: () => dialog ? [{ type: 'dialog' }] : [],
      modalStatesMarkdown: () => dialog ? ['Dialog present'] : [],
    };
    const context = { currentTabOrDie: vi.fn(() => tab) };
    const response = { addError: vi.fn() };
    const handle = vi.fn();
    const tool = defineTabTool({
      capability: 'core',
      schema: {
        name: 'tab_tool',
        title: 'Tab Tool',
        description: 'A tab tool',
        inputSchema: z.object({}),
        type: 'readOnly',
      },
      clearsModalState: clears ? 'dialog' : undefined,
      handle,
    });

    const signal = clears ? undefined : new AbortController().signal;
    await tool.handle(context as any, {}, response as any, signal);
    expect(context.currentTabOrDie).toHaveBeenCalledOnce();
    if (allowed) {
      expect(response.addError).not.toHaveBeenCalled();
      expect(handle).toHaveBeenCalledExactlyOnceWith(tab, {}, response, signal);
    } else {
      expect(response.addError).toHaveBeenCalledOnce();
      expect(handle).not.toHaveBeenCalled();
    }
  });
});
