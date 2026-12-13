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

import { inspect } from 'util';
import { z } from 'zod';
import { defineTabTool, resolveLocator, withElementRefPair } from '../tool.js';
import { quote } from '../../utils/codegen.js';
import { isFunctionSource } from '../../utils/jsSource.js';

function canFormatAsJSON(value: unknown, parents: readonly object[] = []): boolean {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null)
    return true;
  if (typeof value === 'number')
    return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object')
    return false;
  return (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)
    && !parents.includes(value)
    && Object.values(value).every(child => canFormatAsJSON(child, [...parents, value]));
}

/** @public */
export function toFunctionSource(source: string, onElement: boolean): string {
  if (isFunctionSource(source))
    return source;
  const expression = source.replace(/[\s;]+$/, '');
  if (!expression.trim())
    throw new Error('The "function" argument is empty. Pass a function such as `() => document.title`, or an expression such as `document.title`.');
  return `${onElement ? '(element)' : '()'} => (\n${expression}\n)`;
}

export default [
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_evaluate', title: 'Evaluate JavaScript', description: 'Evaluate JavaScript expression on page or element', type: 'destructive',
      inputSchema: withElementRefPair(z.object({
        function: z.string().describe('() => { /* code */ } or (element) => { /* code */ } when element is provided. A bare expression such as document.title, or element.textContent when element is provided, is also accepted.'),
        element: z.string().optional().describe('Human-readable element description used to obtain permission to interact with the element'),
        ref: z.string().optional().describe('Exact target element reference from the page snapshot'),
      })),
    },
    handle: async (tab, params, response) => {
      response.setIncludeSnapshot();
      const resolved = params.ref && params.element ? await resolveLocator(tab, { ref: params.ref, element: params.element }) : undefined;
      // The newline keeps a trailing line comment from swallowing the closing parenthesis.
      const expression = `(${toFunctionSource(params.function, !!resolved)}\n)`;
      response.addCode(`await ${resolved ? resolved.code : 'page'}.evaluate(Object.assign(() => {}, { toString: () => ${quote(expression)} }));`);
      await tab.waitForCompletion(async () => {
        const func = Object.assign(() => {}, { toString: () => expression });
        const result = resolved ? await resolved.locator.evaluate(func) : await tab.page.evaluate(func);
        response.addResult(canFormatAsJSON(result)
          ? JSON.stringify(result, null, 2)
          : inspect(result, { depth: null, maxArrayLength: null, maxStringLength: null, compact: false, colors: false, customInspect: false }));
      });
    },
  }),
];
