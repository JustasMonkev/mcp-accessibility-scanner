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
import { quote } from '@/utils/codegen';
import type { Locator } from 'playwright-core';
import type { Context } from '@/browser/context';
import type { ToolCapability } from '@root/config';
import type { ModalState, Tab } from '@/browser/tab';
import type { Response } from '@/response';
import type { ToolSchema } from '@/mcp/tool';

type ToolInputSchema = z.Schema<Record<string, unknown>>;

export type Tool<Input extends ToolInputSchema = ToolInputSchema, Name extends string = string> = {
  capability: ToolCapability;
  schema: ToolSchema<Input, Name>;
  clearsModalState?: ModalState['type'];
  exclusive?: boolean;
  browserless?: boolean;
  needsTab?: boolean;
  /** Opens a tab when there is none, instead of failing. */
  opensTab?: boolean;
  handle: (context: Context, params: z.output<Input>, response: Response, signal?: AbortSignal) => Promise<void>;
};

export type TabTool<Input extends ToolInputSchema = ToolInputSchema, Name extends string = string> = Omit<Tool<Input, Name>, 'handle'> & {
  handle: (tab: Tab, params: z.output<Input>, response: Response, signal?: AbortSignal) => Promise<void>;
};

// Keep validation and invocation paired before tools with different inputs enter the registry.
export function defineTool<Input extends ToolInputSchema, Name extends string>(tool: Tool<Input, Name>) {
  return {
    ...tool,
    prepare(rawArguments: unknown) {
      const result = this.schema.inputSchema.safeParse(rawArguments ?? {});
      if (!result.success)
        throw new Error(`Invalid input for tool "${this.schema.name}":\n${z.prettifyError(result.error)}`, { cause: result.error });
      return {
        params: result.data as Record<string, unknown>,
        run: (context: Context, response: Response, signal?: AbortSignal) => this.handle(context, result.data, response, signal),
      };
    },
  };
}

export function defineTabTool<Input extends ToolInputSchema, Name extends string>(tool: TabTool<Input, Name>) {
  return defineTool({
    ...tool,
    needsTab: true,
    handle: async (context, params, response, signal) => {
      const tab = tool.opensTab ? await context.ensureTab(signal) : context.currentTabOrDie();
      const openModalTypes = tab.modalStates().map(state => state.type);
      let modalError: string | undefined;
      if (tool.clearsModalState && !openModalTypes.includes(tool.clearsModalState))
        modalError = `Error: The tool "${tool.schema.name}" can only be used when there is related modal state present.`;
      else if (tool.clearsModalState !== 'dialog' && openModalTypes.some(type => type !== tool.clearsModalState))
        modalError = `Error: Tool "${tool.schema.name}" does not handle the modal state.`;
      if (modalError)
        response.addError(`${modalError}\n${tab.modalStatesMarkdown().join('\n')}`);
      else
        await tool.handle(tab, params, response, signal);
    },
  });
}

export async function generateLocator(locator: Locator, ref: string): Promise<string> {
  try {
    return (await locator.normalize()).toString();
  } catch {
    // The original locator's toString() may be the caller's human-readable description.
    return `getByRef(${quote(ref)})`;
  }
}

export async function resolveLocator(tab: Tab, target: { element: string; ref: string }): Promise<{ locator: Locator; code: string }> {
  const locator = await tab.refLocator(target);
  return { locator, code: `page.${await generateLocator(locator, target.ref)}` };
}

export const navigationWaitUntil = z.enum(['load', 'domcontentloaded']).default('load').describe('Wait for load (default) or proceed at DOMContentLoaded without waiting for images and subframes. The earlier snapshot or audit may miss late content.');
export const emptySchema = z.object({});
export const elementSchema = z.object({
  element: z.string().describe('Human-readable element description used to obtain permission to interact with the element'),
  ref: z.string().describe('Exact target element reference from the page snapshot'),
});
export const fieldTypeSchema = z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']);
export const mouseButtonSchema = z.enum(['left', 'right', 'middle']).optional().describe('Button to click, defaults to left');

export function withCheckedValue<S extends z.ZodType<{ type: string; value: string }>>(schema: S) {
  return schema.refine(field => (field.type !== 'checkbox' && field.type !== 'radio') || field.value === 'true' || field.value === 'false', {
    message: 'Checkbox and radio values must be "true" or "false".',
    path: ['value'],
  });
}

export function withElementRefPair<S extends z.ZodType<{ element?: string; ref?: string }>>(schema: S) {
  return schema.refine(data => !!data.element === !!data.ref, {
    message: 'Both element and ref must be provided or neither.',
    path: ['ref', 'element'],
  });
}
