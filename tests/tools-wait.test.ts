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
import waitTools from '../src/tools/wait.js';
import { Response } from '../src/response.js';
import type { Context } from '../src/context.js';

describe('browser_wait_for', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const waitFor = vi.fn().mockResolvedValue(undefined);
    const getByText = vi.fn(() => ({ first: () => ({ waitFor }) }));
    // SAFETY: the handler and Response only read this page stub and snapshot config.
    const context = { config: { snapshot: {} }, currentTabOrDie: () => ({ page: { getByText } }) } as Context;
    return { context, waitFor, response: new Response(context, 'browser_wait_for', {}) };
  }

  it.each([false, true])('cancels timed waits and removes their timer (already aborted: %s)', async alreadyAborted => {
    const { context, response } = setup();
    const controller = new AbortController();
    if (alreadyAborted)
      controller.abort(new Error('Cancelled by caller'));
    const outcome = waitTools[0].handle(context, { time: 30 }, response, controller.signal)
        .then(() => undefined, error => error);
    if (!alreadyAborted)
      controller.abort(new Error('Cancelled by caller'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(await outcome).toBeInstanceOf(Error);
    expect(response.result()).toBe('');
  });

  it('live and replayed races use the same bounded timeout and abort every loser whichever condition finishes', async () => {
    const text = fc.string({ minLength: 1 });
    await fc.assert(fc.asyncProperty(text, text, fc.integer({ min: 0, max: 65 }), fc.boolean(), fc.boolean(), async (ready, gone, seconds, hiddenWins, fail) => {
      const { context, response, waitFor } = setup();
      const winner = hiddenWins ? 'hidden' : 'visible';
      const observed: { state: string, timeout?: number, signal: AbortSignal }[] = [];
      const runWait = (options: typeof observed[number]) => {
        observed.push(options);
        if (options.state === winner)
          return fail ? Promise.reject(new Error('condition failed')) : Promise.resolve();
        return new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
      };
      waitFor.mockImplementation(runWait);
      const run = waitTools[0].handle(context, { text: ready, textGone: gone, time: seconds }, response);
      if (fail) {
        await expect(run).rejects.toThrow('condition failed');
      } else {
        await run;
        expect(response.result()).toBe('Waited for ' + (hiddenWins ? gone : ready));
      }
      const getByText = vi.fn(() => ({ first: () => ({ waitFor: runWait }) }));
      const replay = new Function('page', 'return (async () => {\n' + response.code() + '\n})();')({ getByText });
      if (fail)
        await expect(replay).rejects.toThrow('condition failed');
      else
        await replay;
      expect(getByText.mock.calls).toEqual([[ready], [gone]]);
      expect(observed.map(o => o.state)).toEqual(['visible', 'hidden', 'visible', 'hidden']);
      for (const { signal, timeout } of observed) {
        expect(signal.aborted).toBe(true);
        expect(timeout).toBe(seconds ? Math.min(seconds, 30) * 1000 : undefined);
      }
    }), { numRuns: 40, examples: [['Ready', 'Loading', 0, true, false], ['Ready', 'Loading', 31, false, true]] });
  });

  it('cancels all pending text conditions', async () => {
    const { context, response, waitFor } = setup();
    const controller = new AbortController();
    waitFor.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out')), 1000);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    }));
    const outcome = waitTools[0].handle(context, { text: 'Ready', textGone: 'Loading' }, response, controller.signal)
        .then(() => undefined, error => error);
    controller.abort(new Error('Cancelled by caller'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(await outcome).toMatchObject({ message: 'Cancelled by caller' });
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
      // Node truncates the converted fractional millisecond interval.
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

  // Strip the per-call AbortSignal so option objects can be compared exactly.
  function waitOptions(waitFor: ReturnType<typeof vi.fn>) {
    return waitFor.mock.calls.map(([{ signal, ...options }]) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      return options;
    });
  }

  it.each([undefined, 0, 70])('races text and textGone, using time %s as their timeout', async time => {
    const { context, response, waitFor } = setup();
    const pending = waitTools[0].handle(context, { time, text: 'Ready', textGone: 'Loading' }, response);
    await vi.runAllTimersAsync();
    await pending;
    // A clamped time becomes the waitFor timeout; a missing/zero time leaves the default.
    const timeout = time ? { timeout: 30000 } : {};
    expect(waitOptions(waitFor)).toEqual([{ state: 'visible', ...timeout }, { state: 'hidden', ...timeout }]);
    // Both stubs resolve immediately, so the appearance wait (first in the race) wins.
    expect(response.result()).toBe('Waited for Ready');
    // The generated code replays the same cancelling race with the effective (capped) timeout.
    const options = time ? ', timeout: 30000' : '';
    expect(response.code()).toBe([
      '{',
      '  const abortController = new AbortController();',
      '  await Promise.race([',
      `    page.getByText("Ready").first().waitFor({ state: 'visible'${options}, signal: abortController.signal }),`,
      `    page.getByText("Loading").first().waitFor({ state: 'hidden'${options}, signal: abortController.signal }),`,
      '  ]).finally(() => abortController.abort());',
      '}',
    ].join('\n'));
  });

  it('generates a replayable race that cancels its loser', async () => {
    const { context, response } = setup();
    await waitTools[0].handle(context, { time: 2, text: 'Ready', textGone: 'Loading' }, response);
    const signals: AbortSignal[] = [];
    const page = { getByText: () => ({ first: () => ({
      waitFor: ({ signal }: { signal: AbortSignal }) => {
        signals.push(signal);
        return signals.length === 1 ? Promise.resolve() : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    }) }) };
    // SAFETY: the snippet is generated by the tool from fixed templates and JSON-quoted text.
    await new Function('page', `return (async () => { ${response.code()} })();`)(page);
    expect(signals).toHaveLength(2);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  it('aborts the losing wait once the race settles', async () => {
    const { context, response, waitFor } = setup();
    let lose: (error: Error) => void = () => {};
    waitFor
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
          lose = reject;
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }));
    await waitTools[0].handle(context, { text: 'Ready', textGone: 'Loading' }, response);
    const signals = waitFor.mock.calls.map(([{ signal }]) => signal as AbortSignal);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    lose(new Error('late failure'));
    expect(response.result()).toBe('Waited for Ready');
  });

  it('aborts the other wait when the race fails', async () => {
    const { context, response, waitFor } = setup();
    waitFor
        .mockImplementationOnce(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }))
        .mockRejectedValueOnce(new Error('Timeout 30000ms exceeded'));
    await expect(waitTools[0].handle(context, { time: 30, text: 'Ready', textGone: 'Loading' }, response))
        .rejects.toThrow('Timeout 30000ms exceeded');
    expect(waitFor.mock.calls.every(([{ signal }]) => (signal as AbortSignal).aborted)).toBe(true);
  });

  it('waits for text to appear', async () => {
    const { context, response, waitFor } = setup();
    await waitTools[0].handle(context, { text: 'Ready' }, response);
    expect(waitOptions(waitFor)).toEqual([{ state: 'visible' }]);
    expect(response.result()).toBe('Waited for Ready');
    expect(response.code()).toBe(`await page.getByText("Ready").first().waitFor({ state: 'visible' });`);
  });

  it('waits for text to disappear with a timeout', async () => {
    const { context, response, waitFor } = setup();
    await waitTools[0].handle(context, { time: 2, textGone: 'Loading' }, response);
    expect(waitOptions(waitFor)).toEqual([{ state: 'hidden', timeout: 2000 }]);
    expect(response.result()).toBe('Waited for Loading');
    expect(response.code()).toBe(`await page.getByText("Loading").first().waitFor({ state: 'hidden', timeout: 2000 });`);
  });

  it('rejects a negative time in the input schema', () => {
    const schema = waitTools[0].schema.inputSchema;
    expect(schema.safeParse({ time: -1, text: 'Ready' }).success).toBe(false);
    expect(schema.safeParse({ time: 0, text: 'Ready' }).success).toBe(true);
  });

  it.each([{}, { time: 0 }])('preserves missing-condition errors for %j', async params => {
    const { context, response } = setup();
    await expect(waitTools[0].handle(context, params, response)).rejects.toThrow('Either time, text or textGone must be provided');
    expect(vi.getTimerCount()).toBe(0);
  });
});
