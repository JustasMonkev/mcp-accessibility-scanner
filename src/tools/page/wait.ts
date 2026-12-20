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
import { sleep } from '../../utils/timeout.js';

const maxWaitSeconds = 30;
type TextCondition = { text: string; state: 'visible' | 'hidden' };

async function frameHasText(frame: Frame, text: string) {
  try {
    return await frame.getByText(text).filter({ visible: true }).first().isVisible();
  } catch (error) {
    if (!frame.isDetached() || frame.page().isClosed())
      throw error;
    return false;
  }
}

function createFramePoll(page: Page, { text, state }: TextCondition, signal: AbortSignal) {
  const result = Promise.withResolvers<string>();
  const pending = new WeakSet<Frame>();
  const hidden = new WeakSet<Frame>();

  async function check(frame: Frame, snapshot: Set<Frame>) {
    pending.add(frame);
    const visible = await frameHasText(frame, text);
    pending.delete(frame);
    if (signal.aborted || frame.isDetached())
      return;
    if (page.isClosed())
      throw new Error('Page closed while waiting for text');
    if (state === 'visible') {
      if (visible)
        result.resolve(text);
      return;
    }
    if (visible) {
      hidden.delete(frame);
      return;
    }
    const current = page.frames();
    if (current.length !== snapshot.size || current.some(candidate => !snapshot.has(candidate))) {
      hidden.delete(frame);
      return;
    }
    hidden.add(frame);
    if (current.every(candidate => hidden.has(candidate) && !pending.has(candidate)))
      result.resolve(text);
  }

  function poll() {
    const frames = page.frames();
    const confirmingAbsence = frames.every(frame => hidden.has(frame)) && frames.some(frame => pending.has(frame));
    const snapshot = new Set(frames);
    for (const frame of frames) {
      if (pending.has(frame))
        hidden.delete(frame);
      else if (!confirmingAbsence)
        void check(frame, snapshot).catch(result.reject);
    }
  }
  return { poll, matched: result.promise };
}

function pollConditions(page: Page, conditions: TextCondition[], signal: AbortSignal) {
  const polls = conditions.map(condition => createFramePoll(page, condition, signal));
  const poll = () => {
    for (const condition of polls)
      condition.poll();
  };
  const timer = setInterval(poll, 50);
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  poll();
  return Promise.race(polls.map(condition => condition.matched));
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

async function waitForText(page: Page, conditions: TextCondition[], timeout: number | undefined, signal?: AbortSignal) {
  const stop = new AbortController();
  const waitSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const deadline = waitForPageClose(page, timeout, waitSignal);
  try {
    return await Promise.race([deadline, pollConditions(page, conditions, waitSignal)]);
  } finally {
    stop.abort();
    await Promise.allSettled([deadline]);
    signal?.throwIfAborted();
  }
}

function textWaitCode(conditions: TextCondition[], timeout?: number) {
  return [
    '{',
    frameHasText, createFramePoll, pollConditions, waitForPageClose, waitForText,
    `await waitForText(page, ${JSON.stringify(conditions)}, ${timeout});`,
    '}',
  ].join('\n');
}

export default [
  defineTool({
    capability: 'core',
    needsTab: true,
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
