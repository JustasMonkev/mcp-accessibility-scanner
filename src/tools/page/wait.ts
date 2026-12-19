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

import type { Page } from 'playwright-core';
import { z } from 'zod';
import { defineTool } from '../tool.js';
import { sleep } from '../../utils/timeout.js';

const maxWaitSeconds = 30;
type TextCondition = { text: string; state: 'visible' | 'hidden' };

async function waitForText(page: Page, conditions: TextCondition[], timeout: number, signal?: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const onAbort = () => reject(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const deadline = timeout ? setTimeout(() => reject(new DOMException(`Timeout ${timeout}ms exceeded waiting for text`, 'TimeoutError')), timeout) : undefined;
  const timers = new Map<TextCondition, ReturnType<typeof setTimeout>>();
  let stopped = false;
  async function poll(condition: TextCondition) {
    const { text, state } = condition;
    const frames = new Set(page.frames());
    const visible = await Promise.all(Array.from(frames, async frame => {
      try {
        const matches = await frame.getByText(text).filter({ visible: true }).first().isVisible();
        if (matches && state === 'visible' && !frame.isDetached() && !page.isClosed())
          resolve(text);
        return matches;
      } catch (error) {
        if (!frame.isDetached() || page.isClosed())
          throw error;
        return false;
      }
    }));
    if (stopped)
      return;
    if (page.isClosed())
      throw new Error('Page closed while waiting for text');
    if (state === 'hidden' && !visible.some(Boolean)) {
      const current = page.frames();
      if (current.length === frames.size && current.every(frame => frames.has(frame))) {
        resolve(text);
        return;
      }
    }
    timers.set(condition, setTimeout(() => { void poll(condition).catch(reject); }, 50));
  }
  try {
    for (const condition of conditions)
      void poll(condition).catch(reject);
    return await promise;
  } finally {
    stopped = true;
    clearTimeout(deadline);
    for (const timer of timers.values())
      clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export default [
  defineTool({
    capability: 'core',
    schema: {
      name: 'browser_wait_for', title: 'Wait for', type: 'readOnly',
      description: 'Wait for text across all attached frames, including nested iframes, or for time to pass. The first of text and textGone wins.',
      inputSchema: z.object({
        time: z.number().min(0).optional().describe(`The time to wait in seconds, at most ${maxWaitSeconds}. When combined with text or textGone, serves as a timeout for them instead of the default action timeout. 0 is treated the same as omitting it`),
        text: z.string().optional().describe('Wait until any attached frame has a visible match'),
        textGone: z.string().optional().describe('Wait until no attached frame has a visible match'),
      }),
    },
    handle: async (context, params, response, signal) => {
      signal?.throwIfAborted();
      if (!params.text && !params.textGone && !params.time)
        throw new Error('Either time, text or textGone must be provided');
      const tab = context.currentTabOrDie();
      const seconds = params.time ? Math.min(maxWaitSeconds, params.time) : undefined;
      const conditions: TextCondition[] = [
        ...(params.text ? [{ text: params.text, state: 'visible' as const }] : []),
        ...(params.textGone ? [{ text: params.textGone, state: 'hidden' as const }] : []),
      ];
      if (conditions.length) {
        const timeout = seconds ? seconds * 1000 : tab.defaultTimeout();
        response.addCode(`await (${waitForText})(page, ${JSON.stringify(conditions)}, ${timeout});`);
        response.addResult(`Waited for ${await waitForText(tab.page, conditions, timeout, signal)}`);
      } else if (seconds) {
        response.addCode(`await new Promise(f => setTimeout(f, ${seconds} * 1000));`);
        await sleep(seconds * 1000, signal);
        response.addResult(seconds === params.time
          ? `Waited for ${seconds} seconds`
          : `Waited for ${seconds} seconds (requested ${params.time}, maximum is ${maxWaitSeconds})`);
      }
      response.setIncludeSnapshot();
    },
  }),
];
