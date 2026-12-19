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

import type { Frame, Page } from 'playwright-core';
import { z } from 'zod';
import { defineTool } from '../tool.js';
import { rejectOnAbort, sleep } from '../../utils/timeout.js';

const maxWaitSeconds = 30;
type TextCondition = { text: string; state: 'visible' | 'hidden' };

async function frameHasText(frame: Frame, text: string) {
  try {
    const visible = await frame.getByText(text).filter({ visible: true }).first().isVisible();
    return visible && !frame.isDetached();
  } catch (error) {
    if (!frame.isDetached() || frame.page().isClosed())
      throw error;
    return false;
  }
}

async function conditionMet(page: Page, { text, state }: TextCondition) {
  const frames = new Set(page.frames());
  const found = Promise.withResolvers<boolean>();
  const checks = Array.from(frames, async frame => {
    const visible = await frameHasText(frame, text);
    if (visible && state === 'visible')
      found.resolve(true);
    return visible;
  });
  const allChecked = Promise.all(checks).then(results => results.some(Boolean));
  const visible = await Promise.race([found.promise, allChecked]);
  if (page.isClosed())
    throw new Error('Page closed while waiting for text');
  if (state === 'visible')
    return visible;
  const current = page.frames();
  return !visible && current.length === frames.size && current.every(frame => frames.has(frame));
}

async function pollCondition(page: Page, condition: TextCondition, signal: AbortSignal, pause: typeof sleep) {
  while (!await conditionMet(page, condition)) {
    await pause(50, signal);
    signal.throwIfAborted();
  }
  return condition.text;
}

async function waitForPageClose(page: Page, timeout: number | undefined, signal: AbortSignal): Promise<never> {
  try {
    await page.waitForEvent('close', { timeout, signal });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new DOMException(timeout ? `Timeout ${timeout}ms exceeded waiting for text` : 'Timed out waiting for text', 'TimeoutError');
    throw error;
  }
  throw new Error('Page closed while waiting for text');
}

async function waitForText(page: Page, conditions: TextCondition[], timeout: number | undefined, pause: typeof sleep, signal?: AbortSignal) {
  const stop = new AbortController();
  const waitSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const deadline = waitForPageClose(page, timeout, waitSignal);
  const polls = conditions.map(condition => pollCondition(page, condition, waitSignal, pause));
  try {
    return await Promise.race([deadline, ...polls]);
  } finally {
    stop.abort();
    await Promise.allSettled([deadline]);
    signal?.throwIfAborted();
  }
}

function textWaitCode(conditions: TextCondition[], timeout?: number) {
  return [
    '{',
    frameHasText, conditionMet, pollCondition, waitForPageClose, waitForText,
    rejectOnAbort, sleep,
    `await waitForText(page, ${JSON.stringify(conditions)}, ${timeout}, sleep);`,
    '}',
  ].join('\n');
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
        const timeout = seconds ? seconds * 1000 : undefined;
        response.addCode(textWaitCode(conditions, timeout));
        response.addResult(`Waited for ${await waitForText(tab.page, conditions, timeout, sleep, signal)}`);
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
