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

import { defineTabTool } from '../tool.js';
import { generateLocator } from '../utils.js';
import * as javascript from '../../utils/codegen.js';

import type { Locator } from 'playwright-core';
import type { Response } from '../../response.js';

const fillForm = defineTabTool({
  capability: 'core',

  schema: {
    name: 'browser_fill_form',
    title: 'Fill form',
    description: 'Fill multiple form fields',
    inputSchema: z.object({
      fields: z.array(z.object({
        name: z.string().describe('Human-readable field name'),
        type: z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']).describe('Type of the field'),
        ref: z.string().describe('Exact target field reference from the page snapshot'),
        value: z.string().describe('Value to fill in the field. If the field is a checkbox, the value should be `true` or `false`. If the field is a combobox, the value should be the text of the option.'),
      })).describe('Fields to fill in'),
    }),
    type: 'destructive',
  },

  handle: async (tab, params, response) => {
    let callerStoppedWaiting = false;
    let attempted = 0;
    const mustStop = () => callerStoppedWaiting || tab.modalStates().length > 0;
    await tab.waitForCompletion(async () => {
      for (const field of params.fields) {
        if (mustStop())
          break;
        const locator = await tab.refLocator({ element: field.name, ref: field.ref });
        const locatorSource = `await page.${await generateLocator(locator)}`;
        if (mustStop())
          break;
        attempted++;
        await fillField(locator, locatorSource, field, response);
      }
    });
    callerStoppedWaiting = true;
    if (tab.modalStates().length) {
      response.setIncludeSnapshot();
      response.addResult(`Form stopped because a modal opened; ${params.fields.length - attempted} remaining field(s) were not filled. Handle the modal, then retry the remaining fields.`);
    }
  },
});

type FormField = z.output<typeof fillForm.schema.inputSchema>['fields'][number];

async function fillField(locator: Locator, locatorSource: string, field: FormField, response: Response): Promise<void> {
  switch (field.type) {
    case 'textbox':
    case 'slider':
      response.addCode(`${locatorSource}.fill(${javascript.quote(field.value)});`);
      await locator.fill(field.value);
      return;
    case 'checkbox':
    case 'radio':
      response.addCode(`${locatorSource}.setChecked(${field.value === 'true'});`);
      await locator.setChecked(field.value === 'true');
      return;
    case 'combobox':
      response.addCode(`${locatorSource}.selectOption({ label: ${javascript.quote(field.value)} });`);
      await locator.selectOption({ label: field.value });
      return;
  }
}

export default [
  fillForm,
];
