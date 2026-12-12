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
import type * as playwright from 'playwright-core';
import type { Context } from '../browser/context.js';
import type { ToolCapability } from '../../config.js';
import type { ModalState, Tab } from '../browser/tab.js';
import type { Response } from '../response.js';
import type { ToolSchema } from '../mcp/tool.js';

type ToolInputSchema = z.Schema<Record<string, unknown>>;

export type Tool<Input extends ToolInputSchema = ToolInputSchema, Name extends string = string> = {
  capability: ToolCapability;
  schema: ToolSchema<Input, Name>;
  clearsModalState?: ModalState['type'];
  exclusive?: boolean;
  browserless?: boolean;
  handle: (context: Context, params: z.output<Input>, response: Response, signal?: AbortSignal) => Promise<void>;
};

type PreparedCall = {
  params: Record<string, unknown>;
  run: (context: Context, response: Response, signal?: AbortSignal) => Promise<void>;
};

// Keep validation and invocation paired before tools with different inputs
// enter the same registry. Dispatch can inspect params, but cannot swap them.
export function defineTool<Input extends ToolInputSchema, Name extends string>(tool: Tool<Input, Name>) {
  return {
    ...tool,
    prepare(rawArguments: unknown): PreparedCall {
      const result = this.schema.inputSchema.safeParse(rawArguments ?? {});
      if (!result.success)
        throw new Error(`Invalid input for tool "${this.schema.name}":\n${z.prettifyError(result.error)}`, { cause: result.error });
      return {
        params: result.data,
        run: (context, response, signal) => this.handle(context, result.data, response, signal),
      };
    },
  };
}

export type TabTool<Input extends ToolInputSchema = ToolInputSchema, Name extends string = string> = Omit<Tool<Input, Name>, 'handle'> & {
  handle: (tab: Tab, params: z.output<Input>, response: Response, signal?: AbortSignal) => Promise<void>;
};

export function defineTabTool<Input extends ToolInputSchema, Name extends string>(tool: TabTool<Input, Name>) {
  return defineTool({
    ...tool,
    handle: async (context, params, response, signal) => {
      const tab = context.currentTabOrDie();
      const modalError = modalStateMismatchError(tool, tab);
      if (modalError)
        response.addError(`${modalError}\n${tab.modalStatesMarkdown().join('\n')}`);
      else
        await tool.handle(tab, params, response, signal);
    },
  });
}

function modalStateMismatchError<Input extends ToolInputSchema>(tool: TabTool<Input>, tab: Tab): string | undefined {
  const openModalTypes = tab.modalStates().map(state => state.type);
  if (tool.clearsModalState && !openModalTypes.includes(tool.clearsModalState))
    return `Error: The tool "${tool.schema.name}" can only be used when there is related modal state present.`;
  // A tool is blocked by the modal states it does not clear. The dialog tool is the
  // exception: an open dialog blocks the page, so it must be answered first.
  if (tool.clearsModalState !== 'dialog' && openModalTypes.some(type => type !== tool.clearsModalState))
    return `Error: Tool "${tool.schema.name}" does not handle the modal state.`;
  return undefined;
}

export async function generateLocator(locator: playwright.Locator): Promise<string> {
  try {
    return (await locator.normalize()).toString();
  } catch {
    const locatorText = String(locator);
    return locatorText === '[object Object]' ? `locator('<unresolved>')` : locatorText;
  }
}

export async function resolveLocator(tab: Tab, target: { element: string; ref: string }): Promise<{ locator: playwright.Locator; code: string }> {
  const locator = await tab.refLocator(target);
  return { locator, code: `page.${await generateLocator(locator)}` };
}

export const fieldTypeSchema = z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']);
export const mouseButtonSchema = z.enum(['left', 'right', 'middle']).optional().describe('Button to click, defaults to left');

export function withElementRefPair<S extends z.ZodType<{ element?: string; ref?: string }>>(schema: S) {
  return schema.refine(data => !!data.element === !!data.ref, {
    message: 'Both element and ref must be provided or neither.',
    path: ['ref', 'element'],
  });
}
