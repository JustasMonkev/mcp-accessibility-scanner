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

import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import waitTools from '../../../src/tools/page/wait.js';
import { Response } from '../../../src/response.js';
import { rejectOnAbort, sleep } from '../../../src/utils/timeout.js';
import type { Locator, Page } from 'playwright-core';
import type { Context } from '../../../src/browser/context.js';

describe('browser_wait_for', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(defaultTimeout = 5000) {
    const isVisible = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    const locator: Pick<Locator, 'isVisible'> = { isVisible };
    const texts: (string | RegExp)[] = [];
    const isClosed = () => false;
    const frame = {
      page: () => ({ isClosed }),
      getByText(text: string | RegExp) {
        texts.push(text);
        return { filter: () => ({ first: () => locator }) };
      },
      isDetached: () => false,
    };
    const frames = [frame];
    const page = {
      frames: () => frames,
      isClosed,
      async waitForEvent(event: 'close', { timeout = defaultTimeout, signal }: { timeout?: number, signal: AbortSignal }): Promise<Page> {
        expect(event).toBe('close');
        if (!timeout)
          return rejectOnAbort(() => Promise.withResolvers<never>().promise, signal);
        await sleep(timeout, signal);
        throw new DOMException('Timed out', 'TimeoutError');
      },
    };
    const context = { config: {}, currentTabOrDie: () => ({ page }) } as Context;
    const response = new Response(context, 'browser_wait_for', {});
    const replay = () => new Function('page', 'return (async () => {\n' + response.code() + '\n})();')(page);
    return { context, response, replay, frames, texts, isVisible };
  }

  function stalledFrame() {
    const isVisible = vi.fn(() => Promise.withResolvers<boolean>().promise);
    const locator: Pick<Locator, 'isVisible'> = { isVisible };
    return {
      isVisible,
      getByText: () => ({ filter: () => ({ first: () => locator }) }),
    };
  }

  it.each([false, true])('cancels timed waits and removes their timer (already aborted: %s)', async alreadyAborted => {
    const { context, response } = setup();
    const controller = new AbortController();
    if (alreadyAborted)
      controller.abort(new Error('Cancelled by caller'));
    const outcome = waitTools[0].handle(context, { time: 30 }, response, controller.signal).then(() => undefined, error => error);
    if (!alreadyAborted)
      controller.abort(new Error('Cancelled by caller'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(await outcome).toBeInstanceOf(Error);
    expect(response.result()).toBe('');
  });

  it('stops both live and replayed polls on the first result or error', async () => {
    const text = fc.string({ minLength: 1 });
    await fc.assert(fc.asyncProperty(text, text, fc.integer({ min: 0, max: 65 }), fc.boolean(), fc.boolean(), async (ready, gone, seconds, hiddenWins, fail) => {
      const { context, response, replay, texts, isVisible } = setup();
      const error = new Error('condition failed');
      for (const live of [true, false]) {
        const winner = () => fail ? Promise.reject(error) : Promise.resolve(!hiddenWins);
        isVisible.mockImplementationOnce(hiddenWins ? async () => false : winner);
        isVisible.mockImplementationOnce(hiddenWins ? winner : async () => true);
        const run = live ? waitTools[0].handle(context, { text: ready, textGone: gone, time: seconds }, response) : replay();
        if (fail)
          await expect(run).rejects.toBe(error);
        else
          await run;
        expect(vi.getTimerCount()).toBe(0);
        expect(texts.splice(0)).toEqual([ready, gone]);
      }
      expect(response.result()).toBe(fail ? '' : 'Waited for ' + (hiddenWins ? gone : ready));
    }), { numRuns: 40, examples: [['Ready', 'Loading', 0, true, false], ['Ready', 'Loading', 31, false, true]] });
  });

  it('reports appearance when both conditions already hold', async () => {
    const { context, response, isVisible } = setup();
    isVisible.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await waitTools[0].handle(context, { text: 'Ready', textGone: 'Loading' }, response);
    expect(response.result()).toBe('Waited for Ready');
  });

  it('cancels pending frame reads without restarting either poll on late completion', async () => {
    const { context, response, isVisible } = setup(0);
    const controller = new AbortController();
    const pending = Promise.withResolvers<boolean>();
    isVisible.mockReturnValue(pending.promise);
    const outcome = waitTools[0].handle(context, { text: 'Ready', textGone: 'Loading' }, response, controller.signal);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(isVisible).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(new Error('Cancelled by caller'));
    await expect(outcome).rejects.toBe(controller.signal.reason);
    pending.resolve(true);
    await vi.runAllTimersAsync();
    expect(isVisible).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(response.result()).toBe('');
  });

  it('reports and replays the actual elapsed delay rather than the uncapped request', async () => {
    const milliseconds = fc.integer({ min: 1, max: 90000 });
    await fc.assert(fc.asyncProperty(milliseconds, async requestedMs => {
      const requested = requestedMs / 1000;
      const actual = Math.min(requested, 30);
      const { context, response } = setup();
      const done = vi.fn();
      const pending = waitTools[0].handle(context, { time: requested }, response).then(done);
      const elapsed = Math.floor(actual * 1000);
      await vi.advanceTimersByTimeAsync(elapsed - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(response.code()).toBe(`await new Promise(f => setTimeout(f, ${actual} * 1000));`);
      expect(response.result()).toBe(requested === actual
        ? `Waited for ${actual} seconds`
        : `Waited for ${actual} seconds (requested ${requested}, maximum is 30)`);
    }), { numRuns: 24, examples: [[500], [30000], [31000], [70000]] });
  });

  it.each([undefined, 0, 2, 70])('bounds live and replayed races with time %s even during a stalled frame read', async time => {
    const { context, response, replay, isVisible } = setup(750);
    isVisible.mockReturnValue(Promise.withResolvers<boolean>().promise);
    for (const live of [true, false]) {
      const run = live ? waitTools[0].handle(context, { time, text: 'Ready', textGone: 'Loading' }, response) : replay();
      const done = vi.fn();
      const outcome = run.catch(done);
      await vi.advanceTimersByTimeAsync((time ? Math.min(time, 30) * 1000 : 750) - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await outcome;
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(response.result()).toBe('');
  });

  it('finds a match without waiting for an unrelated stalled frame in live and replayed polls', async () => {
    const { context, response, replay, frames, isVisible } = setup();
    frames.push({ ...frames[0] });
    for (const live of [true, false]) {
      isVisible.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      isVisible.mockReturnValueOnce(Promise.withResolvers<boolean>().promise).mockResolvedValueOnce(true);
      const result = live ? waitTools[0].handle(context, { text: 'Ready' }, response) : replay();
      await Promise.all([result, vi.advanceTimersByTimeAsync(50)]);
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(response.result()).toBe('Waited for Ready');
  });

  it('keeps polling responsive frames while one read stalls, live and on replay', async () => {
    const { context, response, replay, frames, isVisible } = setup(200);
    const stalled = stalledFrame();
    frames.push({ ...frames[0], ...stalled });
    for (const live of [true, false]) {
      isVisible.mockResolvedValue(false);
      const pending = live ? waitTools[0].handle(context, { text: 'Ready' }, response) : replay();
      await vi.advanceTimersByTimeAsync(125);
      isVisible.mockResolvedValue(true);
      await Promise.all([pending, vi.advanceTimersByTimeAsync(75)]);
      expect(isVisible).toHaveBeenCalledTimes(4);
      expect(stalled.isVisible).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      isVisible.mockClear();
      stalled.isVisible.mockClear();
    }
    expect(response.result()).toBe('Waited for Ready');
  });

  it('discovers a newly attached frame even if all original reads are pending', async () => {
    const { context, response, frames, isVisible } = setup(200);
    const stalled = stalledFrame();
    const main = frames[0];
    frames[0] = { ...main, ...stalled };
    const pending = waitTools[0].handle(context, { text: 'Ready', textGone: 'Loading' }, response);
    await vi.advanceTimersByTimeAsync(75);
    frames.push({ ...main });
    isVisible.mockResolvedValue(true);
    await Promise.all([pending, vi.advanceTimersByTimeAsync(125)]);
    expect(response.result()).toBe('Waited for Ready');
    expect(stalled.isVisible).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks new frames and waits for a stalled frame to detach before reporting disappearance', async () => {
    const { context, response, frames, isVisible } = setup(300);
    const stalled = stalledFrame();
    frames.push({ ...frames[0], ...stalled });
    const pending = waitTools[0].handle(context, { textGone: 'Loading' }, response);
    await vi.advanceTimersByTimeAsync(75);
    expect(response.result()).toBe('');
    frames.splice(1, 1, { ...frames[0] });
    isVisible.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(response.result()).toBe('');
    isVisible.mockResolvedValue(false);
    await Promise.all([pending, vi.advanceTimersByTimeAsync(125)]);
    expect(response.result()).toBe('Waited for Loading');
    expect(stalled.isVisible).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rechecks the main frame after a stalled child detaches during an absence check', async () => {
    const { context, response, frames, isVisible } = setup(200);
    frames.push({ ...frames[0], ...stalledFrame() });
    const previous = Promise.withResolvers<boolean>();
    isVisible.mockReturnValueOnce(previous.promise).mockResolvedValue(true);
    const pending = waitTools[0].handle(context, { textGone: 'Loading' }, response);
    frames.pop();
    previous.resolve(false);
    await vi.advanceTimersByTimeAsync(75);
    expect(response.result()).toBe('');
    isVisible.mockResolvedValue(false);
    await Promise.all([pending, vi.advanceTimersByTimeAsync(125)]);
    expect(response.result()).toBe('Waited for Loading');
  });

  it('does not reuse a stale absence when a previously responsive frame stalls', async () => {
    const { context, response, frames, isVisible } = setup(500);
    frames.push({ ...frames[0] });
    const slow = Promise.withResolvers<boolean>();
    isVisible.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    isVisible.mockResolvedValueOnce(false).mockReturnValueOnce(slow.promise);
    const pending = waitTools[0].handle(context, { textGone: 'Loading' }, response);
    await vi.advanceTimersByTimeAsync(75);
    isVisible.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(175);
    slow.resolve(false);
    await vi.advanceTimersByTimeAsync(25);
    expect(response.result()).toBe('');
    isVisible.mockResolvedValue(false);
    await Promise.all([pending, vi.advanceTimersByTimeAsync(225)]);
    expect(response.result()).toBe('Waited for Loading');
  });

  it('rechecks every frame when text moves to a newly attached frame mid-read', async () => {
    const { context, response, frames, isVisible } = setup();
    const pending = waitTools[0].handle(context, { textGone: 'Loading' }, response);
    frames.push({ ...frames[0] });
    isVisible.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(response.result()).toBe('');
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(response.result()).toBe('Waited for Loading');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a detached frame error and keeps looking in newly attached frames', async () => {
    const { context, response, frames, isVisible } = setup();
    const child = { ...frames[0], isDetached: () => !frames.includes(child) };
    frames.push(child);
    isVisible.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Frame detached'));
    const pending = waitTools[0].handle(context, { text: 'Ready' }, response);
    frames.pop();
    frames.push({ ...frames[0] });
    isVisible.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(response.result()).toBe('Waited for Ready');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects negative time at the schema and missing conditions at runtime', async () => {
    const schema = waitTools[0].schema.inputSchema;
    expect(schema.safeParse({ time: -1, text: 'Ready' }).success).toBe(false);
    expect(schema.safeParse({ time: 0, text: 'Ready' }).success).toBe(true);
    for (const params of [{}, { time: 0 }]) {
      const { context, response } = setup();
      await expect(waitTools[0].handle(context, params, response)).rejects.toThrow('Either time, text or textGone must be provided');
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
