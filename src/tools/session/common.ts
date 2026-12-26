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
import { measure } from '@/utils/telemetry';
import { defineTabTool, defineTool, emptySchema, navigationWaitUntil } from '@/tools/tool';
import * as javascript from '@/utils/codegen';
import type { Page } from 'playwright-core';

type EmulateMediaOptions = NonNullable<Parameters<Page['emulateMedia']>[0]>;

export default [
  defineTool({
    capability: 'core',
    schema: { name: 'browser_close', title: 'Close browser', description: 'Close the browser and all open tabs. For non-isolated CDP attachments, disconnect from the browser and leave the existing context’s tabs open. In extension mode, disconnect from the browser; session tabs stay open unless --close-tabs-on-disconnect is set.', inputSchema: emptySchema, type: 'destructive' },
    handle: async (context, _params, response) => {
      await context.closeBrowserContext();
      if (context.disconnectsOnClose())
        response.addResult('Disconnected from the browser. Tabs may remain open.');
      else
        response.setIncludeTabs();
      response.addCode(`await page.context().close();`);
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_resize', title: 'Resize browser window', description: 'Resize the browser window', type: 'stateChanging',
      inputSchema: z.object({ width: z.number().describe('Width of the browser window'), height: z.number().describe('Height of the browser window') }),
    },
    handle: async (tab, params, response) => {
      response.addCode(`await page.setViewportSize({ width: ${params.width}, height: ${params.height} });`);
      await tab.waitForCompletion(() => tab.page.setViewportSize({ width: params.width, height: params.height }));
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_emulate_media', title: 'Emulate media features', description: 'Emulate CSS media features for the page. Omitted parameters keep their current state.', type: 'stateChanging', idempotent: true,
      inputSchema: z.object({
        colorScheme: z.enum(['light', 'dark']).optional().describe('Emulates prefers-color-scheme'),
        reducedMotion: z.enum(['reduce', 'no-preference']).optional().describe('Emulates prefers-reduced-motion'),
        forcedColors: z.enum(['active', 'none']).optional().describe('Emulates forced-colors'),
        contrast: z.enum(['more', 'no-preference']).optional().describe('Emulates prefers-contrast'),
        media: z.enum(['screen', 'print']).optional().describe('Changes the CSS media type'),
      }),
    },
    handle: async (tab, params, response) => {
      const { colorScheme, contrast, forcedColors, media, reducedMotion } = params;
      const options: EmulateMediaOptions = Object.fromEntries(Object.entries({ colorScheme, contrast, forcedColors, media, reducedMotion }).filter(([, value]) => value !== undefined));
      if (!Object.keys(options).length) {
        response.addError('Specify at least one media feature to emulate.');
        return;
      }
      response.addCode(`await page.emulateMedia(${javascript.formatObject(options)});`);
      await tab.waitForCompletion(() => tab.page.emulateMedia(options));
    },
  }),
  defineTool({
    capability: 'core',
    schema: { name: 'browser_navigate', title: 'Navigate to a URL', description: 'Navigate to a URL', inputSchema: z.object({ url: z.string().describe('The URL to navigate to'), waitUntil: navigationWaitUntil }), type: 'destructive' },
    handle: async (context, params, response) => {
      const tab = await context.ensureTab();
      await measure('page.navigate', () => tab.navigate(params.url, { returnOnDialog: true, waitUntil: params.waitUntil }));
      response.setIncludeSnapshot();
      if (!tab.modalStates().length) {
        const options = params.waitUntil === 'domcontentloaded' ? `, { waitUntil: '${params.waitUntil}' }` : '';
        response.addCode(`await page.goto(${javascript.quote(params.url)}${options});`);
      }
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: { name: 'browser_navigate_back', title: 'Go back', description: 'Go back to the previous page', inputSchema: emptySchema, type: 'destructive' },
    handle: async (tab, _params, response) => {
      await tab.goBackReturningOnDialog({ waitUntil: 'commit' });
      response.setIncludeSnapshot();
      if (!tab.modalStates().length)
        response.addCode(`await page.goBack();`);
    },
  }),
  defineTool({
    capability: 'devtools',
    schema: { name: 'browser_start_recording', title: 'Start recording user actions', description: 'Start recording actions that the user performs in the browser as Playwright code. Call browser_stop_recording when the user is done.', inputSchema: emptySchema, type: 'stateChanging' },
    handle: async (context, _params, response) => {
      await context.startRecordingOnCurrentTab();
      response.addResult('Recording started. Call browser_stop_recording to retrieve the recorded actions.');
    },
  }),
  defineTool({
    capability: 'devtools',
    schema: { name: 'browser_stop_recording', title: 'Stop recording user actions', description: 'Stop the recording started with browser_start_recording and return the recorded actions as Playwright code.', inputSchema: emptySchema, type: 'destructive' },
    handle: async (context, _params, response) => {
      const actions = await context.stopRecording();
      if (!actions)
        throw new Error('No recording in progress, use browser_start_recording to start one.');
      response.addResult(actions.length ? `Recording stopped. Recorded actions:\n\n~~~js\n${actions.join('\n')}\n~~~` : 'Recording stopped. No actions were recorded.');
      response.setIncludeSnapshot();
    },
  }),
  defineTool({
    capability: 'core',
    schema: { name: 'browser_session_open', title: 'Open browser session', description: 'Open a separate browser session — its own browser context with its own tabs, cookies and storage — and return its browserSessionId. Pass that id as the optional browserSessionId argument of the non-session browser tools to run them in this session instead of the default one. Unavailable in modes that share one live browser context (non-isolated CDP attach, extension); such modes reject the call instead of handing out a session that is not separate. Idle sessions expire automatically, so close the session with browser_session_close when done.', inputSchema: emptySchema, type: 'stateChanging' },
    handle: async (context, _params, response) => {
      const browserSessionId = await context.browserSessions().open();
      response.addResult(`Opened browser session "${browserSessionId}". Pass browserSessionId: "${browserSessionId}" to other browser tools to use it.`, { browserSessionId });
    },
  }),
  defineTool({
    capability: 'core',
    schema: { name: 'browser_session_close', title: 'Close browser session', description: 'Close a browser session previously opened with browser_session_open and release its browser resources. The default session cannot be closed this way.', inputSchema: z.object({ browserSessionId: z.string().describe('The browser session handle to close, as returned by browser_session_open') }), type: 'destructive' },
    handle: async (context, params, response) => {
      await context.browserSessions().close(params.browserSessionId);
      response.addResult(`Closed browser session "${params.browserSessionId}".`);
    },
  }),
];
