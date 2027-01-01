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
import { defineTabTool, elementSchema as refElementSchema, mouseButtonSchema } from '@/tools/tool';
import * as javascript from '@/utils/codegen';

const elementOnly = refElementSchema.pick({ element: true });
const positionSchema = elementOnly.extend({ x: z.number().describe('X coordinate'), y: z.number().describe('Y coordinate') });

export default [
  defineTabTool({
    capability: 'vision',
    schema: { name: 'browser_mouse_move_xy', title: 'Move mouse', description: 'Move mouse to a given position', inputSchema: positionSchema, type: 'readOnly' },
    handle: async (tab, params, response) => {
      response.addCode(`// Move mouse to (${params.x}, ${params.y})`);
      response.addCode(`await page.mouse.move(${params.x}, ${params.y});`);
      await tab.waitForCompletion(() => tab.page.mouse.move(params.x, params.y));
    },
  }),
  defineTabTool({
    capability: 'vision',
    schema: {
      name: 'browser_mouse_click_xy', title: 'Click', description: 'Click mouse button at a given position', type: 'destructive',
      inputSchema: positionSchema.extend({
        button: mouseButtonSchema,
        clickCount: z.number().int().min(1).max(100).optional().describe('Number of clicks (1–100), defaults to 1'),
        delay: z.number().min(0).optional().describe('Time to wait between mouse down and mouse up in milliseconds, defaults to 0'),
      }),
    },
    handle: async (tab, params, response) => {
      response.setIncludeSnapshot();
      const options = { button: params.button, clickCount: params.clickCount, delay: params.delay };
      const formatted = javascript.formatObject(options);
      response.addCode(`// Click mouse at coordinates (${params.x}, ${params.y})`);
      response.addCode(`await page.mouse.click(${params.x}, ${params.y}${formatted === '{}' ? '' : `, ${formatted}`});`);
      await tab.waitForCompletion(() => tab.page.mouse.click(params.x, params.y, options));
    },
  }),
  defineTabTool({
    capability: 'vision',
    schema: {
      name: 'browser_mouse_drag_xy', title: 'Drag mouse', description: 'Drag left mouse button to a given position', type: 'destructive',
      inputSchema: elementOnly.extend({
        startX: z.number().describe('Start X coordinate'), startY: z.number().describe('Start Y coordinate'),
        endX: z.number().describe('End X coordinate'), endY: z.number().describe('End Y coordinate'),
      }),
    },
    handle: async (tab, params, response) => {
      response.setIncludeSnapshot();
      response.addCode(`// Drag mouse from (${params.startX}, ${params.startY}) to (${params.endX}, ${params.endY})`);
      const { mouse } = tab.page;
      let pressed = false;
      let dragged = false;
      let callerStoppedWaiting = false;
      const mustStop = () => callerStoppedWaiting || tab.modalStates().length > 0;
      await tab.waitForCompletion(async () => {
        response.addCode(`await page.mouse.move(${params.startX}, ${params.startY});`);
        await mouse.move(params.startX, params.startY);
        if (mustStop())
          return;
        response.addCode(`await page.mouse.down();`);
        pressed = true;
        await mouse.down();
        if (!mustStop()) {
          response.addCode(`await page.mouse.move(${params.endX}, ${params.endY});`);
          dragged = true;
          await mouse.move(params.endX, params.endY);
        }
        await mouse.up();
      });
      callerStoppedWaiting = true;
      if (pressed)
        response.addCode(`await page.mouse.up();`);
      if (!dragged)
        response.addResult('Drag stopped because a modal opened; the pointer did not reach the end point. Handle the modal, then retry the drag.');
    },
  }),
];
