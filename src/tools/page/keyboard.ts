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
import { defineTabTool, elementSchema, fieldTypeSchema, resolveLocator, withCheckedValue } from '@/tools/tool';
import * as javascript from '@/utils/codegen';

export default [
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_press_key', title: 'Press a key', description: 'Press a key on the keyboard', type: 'destructive',
      inputSchema: z.object({ key: z.string().describe('Name of the key to press or a character to generate, such as `ArrowLeft` or `a`') }),
    },
    handle: async (tab, params, response) => {
      response.setIncludeSnapshot();
      response.addCode(`await page.keyboard.press(${javascript.quote(params.key)});`);
      await tab.waitForCompletion(async () => {
        const { keyboard } = tab.page;
        try {
          await keyboard.press(params.key);
        } catch (error) {
          // Playwright before 1.67 leaves the keys ahead of an unknown key held down (microsoft/playwright#45030).
          // Releasing in press order stops at that unknown key, so no key that was never pressed gets a keyup.
          try {
            for (const [, heldKey] of params.key.matchAll(/(.[^+]*)\+?/gs))
              await keyboard.up(heldKey);
          } catch {}
          throw error;
        }
      });
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_type', title: 'Type text', description: 'Type text into editable element', type: 'destructive',
      inputSchema: elementSchema.extend({
        text: z.string().describe('Text to type into the element'),
        submit: z.boolean().optional().describe('Whether to submit entered text (press Enter after)'),
        slowly: z.boolean().optional().describe('Whether to type one character at a time. Useful for triggering key handlers in the page. By default entire text is filled in at once.'),
      }),
    },
    handle: async (tab, params, response) => {
      const { locator, code } = await resolveLocator(tab, params);
      const locatorSource = `await ${code}`;
      let callerStoppedWaiting = false;
      await tab.waitForCompletion(async () => {
        const method = params.slowly ? 'pressSequentially' : 'fill';
        if (params.slowly)
          response.setIncludeSnapshot();
        response.addCode(`${locatorSource}.${method}(${javascript.quote(params.text)});`);
        await locator[method](params.text);
        if (params.submit && !callerStoppedWaiting && !tab.modalStates().length) {
          response.setIncludeSnapshot();
          response.addCode(`${locatorSource}.press('Enter');`);
          await locator.press('Enter');
        }
      });
      callerStoppedWaiting = true;
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_fill_form', title: 'Fill form', description: 'Fill multiple form fields', type: 'destructive',
      inputSchema: z.object({
        fields: z.array(withCheckedValue(z.object({
          name: z.string().describe('Human-readable field name'),
          type: fieldTypeSchema.describe('Type of the field'),
          ref: z.string().describe('Exact target field reference from the page snapshot'),
          value: z.string().describe('Value to fill in the field. For a checkbox or radio, use "true" or "false". For a combobox, use the text of the option.'),
        }))).describe('Fields to fill in'),
      }),
    },
    handle: async (tab, params, response) => {
      let callerStoppedWaiting = false;
      let attempted = 0;
      const mustStop = () => callerStoppedWaiting || tab.modalStates().length > 0;
      await tab.waitForCompletion(async () => {
        for (const field of params.fields) {
          if (mustStop())
            break;
          const { locator, code } = await resolveLocator(tab, { element: field.name, ref: field.ref });
          if (mustStop())
            break;
          attempted++;
          const src = `await ${code}`;
          if (field.type === 'textbox' || field.type === 'slider') {
            response.addCode(`${src}.fill(${javascript.quote(field.value)});`);
            await locator.fill(field.value);
          } else if (field.type === 'checkbox' || field.type === 'radio') {
            const checked = field.value === 'true';
            response.addCode(`${src}.setChecked(${checked});`);
            await locator.setChecked(checked);
          } else {
            response.addCode(`${src}.selectOption({ label: ${javascript.quote(field.value)} });`);
            await locator.selectOption({ label: field.value });
          }
        }
      });
      callerStoppedWaiting = true;
      if (tab.modalStates().length) {
        response.setIncludeSnapshot();
        const remaining = params.fields.length - attempted;
        if (remaining)
          response.addResult(`Form stopped because a modal opened; ${remaining} remaining field(s) were not filled. Handle the modal, then retry the remaining fields.`);
      }
    },
  }),
];
