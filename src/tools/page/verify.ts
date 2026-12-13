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
import { defineTabTool, fieldTypeSchema, resolveLocator } from '../tool.js';
import * as javascript from '../../utils/codegen.js';
import type { Page } from 'playwright-core';

type AriaRole = Parameters<Page['getByRole']>[0];

export default [
  defineTabTool({
    capability: 'verify',
    schema: {
      name: 'browser_verify_element_visible', title: 'Verify element visible', description: 'Verify element is visible on the page', type: 'readOnly',
      inputSchema: z.object({
        role: z.string().describe('ROLE of the element. Can be found in the snapshot like this: `- {ROLE} "Accessible Name":`'),
        accessibleName: z.string().describe('ACCESSIBLE_NAME of the element. Can be found in the snapshot like this: `- role "{ACCESSIBLE_NAME}"`'),
      }),
    },
    handle: async (tab, params, response) => {
      if (await tab.page.getByRole(params.role as AriaRole, { name: params.accessibleName }).count() === 0) {
        response.addError(`Element with role "${params.role}" and accessible name "${params.accessibleName}" not found`);
        return;
      }
      response.addCode(`await expect(page.getByRole(${javascript.quote(params.role)}, { name: ${javascript.quote(params.accessibleName)} })).toBeVisible();`);
      response.addResult('Done');
    },
  }),
  defineTabTool({
    capability: 'verify',
    schema: {
      name: 'browser_verify_text_visible', title: 'Verify text visible', description: 'Verify text is visible on the page. Prefer browser_verify_element_visible if possible.', type: 'readOnly',
      inputSchema: z.object({ text: z.string().describe('TEXT to verify. Can be found in the snapshot like this: `- role "Accessible Name": {TEXT}` or like this: `- text: {TEXT}`') }),
    },
    handle: async (tab, params, response) => {
      if (await tab.page.getByText(params.text).filter({ visible: true }).count() === 0) {
        response.addError('Text not found');
        return;
      }
      response.addCode(`await expect(page.getByText(${javascript.quote(params.text)})).toBeVisible();`);
      response.addResult('Done');
    },
  }),
  defineTabTool({
    capability: 'verify',
    schema: {
      name: 'browser_verify_list_visible', title: 'Verify list visible', description: 'Verify list is visible on the page', type: 'readOnly',
      inputSchema: z.object({
        element: z.string().describe('Human-readable list description'),
        ref: z.string().describe('Exact target element reference that points to the list'),
        items: z.array(z.string()).describe('Items to verify'),
      }),
    },
    handle: async (tab, params, response) => {
      const locator = await tab.refLocator({ ref: params.ref, element: params.element });
      const itemTexts: string[] = [];
      for (const item of params.items) {
        const itemLocator = locator.getByText(item);
        if (await itemLocator.count() === 0) {
          response.addError(`Item "${item}" not found`);
          return;
        }
        itemTexts.push(await itemLocator.textContent() ?? '');
      }
      response.addCode(`await expect(page.locator('body')).toMatchAriaSnapshot(\`\n- list:\n${itemTexts.map(text => `  - listitem: ${JSON.stringify(text)}`).join('\n')}\n\`);`);
      response.addResult('Done');
    },
  }),
  defineTabTool({
    capability: 'verify',
    schema: {
      name: 'browser_verify_value', title: 'Verify value', description: 'Verify element value', type: 'readOnly',
      inputSchema: z.object({
        type: fieldTypeSchema.describe('Type of the element'),
        element: z.string().describe('Human-readable element description'),
        ref: z.string().describe('Exact target element reference that points to the element'),
        value: z.string().describe('Value to verify. For checkbox, use "true" or "false".'),
      }),
    },
    handle: async (tab, params, response) => {
      const { locator, code: locatorSource } = await resolveLocator(tab, { ref: params.ref, element: params.element });
      const isCheckable = params.type === 'checkbox' || params.type === 'radio';
      const value = isCheckable ? await locator.isChecked() : await locator.inputValue();
      const expected = isCheckable ? params.value === 'true' : params.value;
      if (value !== expected) {
        response.addError(`Expected value "${params.value}", but got "${value}"`);
        return;
      }
      const assertion = isCheckable ? `${value ? 'toBeChecked' : 'not.toBeChecked'}()` : `toHaveValue(${javascript.quote(params.value)})`;
      response.addCode(`await expect(${locatorSource}).${assertion};`);
      response.addResult('Done');
    },
  }),
];
