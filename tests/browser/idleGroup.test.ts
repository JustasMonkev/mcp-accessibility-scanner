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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdleGroupRegistry, type IdleMember } from '@/browser/idleGroup';
import { logUnhandledError } from '@/utils/log';

vi.mock('@/utils/log', async importOriginal => {
  const actual = await importOriginal<typeof import('@/utils/log')>();
  return { ...actual, logUnhandledError: vi.fn(actual.logUnhandledError) };
});

function createMember(options: {
  deadline?: () => number | undefined;
  close?: () => Promise<void>;
  onClosing?: (closing: Promise<void>) => void;
} = {}): IdleMember & {
  idleDeadline: ReturnType<typeof vi.fn<() => number | undefined>>;
  closeForIdle: ReturnType<typeof vi.fn<() => Promise<void>>>;
  onIdleClosing: ReturnType<typeof vi.fn<(closing: Promise<void>) => void>>;
} {
  return {
    idleDeadline: vi.fn<() => number | undefined>(options.deadline ?? (() => undefined)),
    closeForIdle: vi.fn<() => Promise<void>>(options.close ?? (async () => {})),
    onIdleClosing: vi.fn<(closing: Promise<void>) => void>(options.onClosing ?? (() => {})),
  };
}

describe('IdleGroupRegistry and IdleGroup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(logUnhandledError).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('schedules one unreffed timer at the latest member deadline and clears it when any member returns undefined', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const unrefSpies: ReturnType<typeof vi.fn>[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      const handle: unknown = originalSetTimeout(handler, timeout, ...args);
      if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function')
        unrefSpies.push(vi.spyOn(handle as { unref: () => unknown }, 'unref'));
      return handle;
    }) as typeof setTimeout);

    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const now = Date.now();
    const shorter = createMember({ deadline: () => now + 500 });
    const longer = createMember({ deadline: () => now + 2000 });
    const blocker = createMember();

    const group = registry.join(key, shorter);
    expect(vi.getTimerCount()).toBe(1);
    expect(unrefSpies.at(-1)).toHaveBeenCalledOnce();

    registry.join(key, longer);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(shorter.closeForIdle).not.toHaveBeenCalled();
    expect(longer.closeForIdle).not.toHaveBeenCalled();

    registry.join(key, blocker);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shorter.closeForIdle).not.toHaveBeenCalled();
    expect(longer.closeForIdle).not.toHaveBeenCalled();
    expect(blocker.closeForIdle).not.toHaveBeenCalled();

    blocker.idleDeadline.mockReturnValue(Date.now() + 300);
    group.schedule();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(299);
    expect(shorter.closeForIdle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(shorter.closeForIdle).toHaveBeenCalledOnce();
    expect(longer.closeForIdle).toHaveBeenCalledOnce();
    expect(blocker.closeForIdle).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('deletes an empty group when the last member leaves outside closing and starts a fresh group on rejoin', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const now = Date.now();
    const firstMember = createMember({ deadline: () => now + 500 });
    const secondMember = createMember({ deadline: () => Date.now() + 500 });

    const firstGroup = registry.join(key, firstMember);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(499);

    firstGroup.leave(firstMember);
    expect(vi.getTimerCount()).toBe(0);
    expect(registry.closingFor(key)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1000);
    expect(firstMember.closeForIdle).not.toHaveBeenCalled();

    const replacementGroup = registry.join(key, secondMember);
    expect(replacementGroup).not.toBe(firstGroup);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('retains an empty group while closing and clears it once close promises settle', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const closingGate = Promise.withResolvers<void>();
    const member = createMember({
      deadline: () => Date.now() + 500,
      close: () => closingGate.promise,
    });

    const group = registry.join(key, member);
    await vi.advanceTimersByTimeAsync(500);
    const closing = registry.closingFor(key);
    expect(closing).toBeDefined();

    group.leave(member);
    expect(registry.closingFor(key)).toBe(closing);

    closingGate.resolve();
    await closing;
    expect(registry.closingFor(key)).toBeUndefined();

    const replacementGroup = registry.join(key, createMember());
    expect(replacementGroup).not.toBe(group);
  });

  it('keeps the closing group registered if closeForIdle leaves synchronously', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const closingGate = Promise.withResolvers<void>();
    const groupHolder: { current: ReturnType<IdleGroupRegistry<object>['join']> | undefined } = { current: undefined };
    const member = createMember({
      deadline: () => Date.now() + 500,
      close: () => {
        groupHolder.current?.leave(member);
        return closingGate.promise;
      },
    });

    groupHolder.current = registry.join(key, member);
    await vi.advanceTimersByTimeAsync(500);
    const closing = registry.closingFor(key);
    expect(closing).toBeDefined();
    expect(member.onIdleClosing).toHaveBeenCalledWith(closing);

    closingGate.resolve();
    await closing;
    expect(registry.closingFor(key)).toBeUndefined();
  });

  it('rearms immediately at 0ms when a blocked member leaves after a peer deadline has passed', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const now = Date.now();
    const expiredPeer = createMember({ deadline: () => now + 500 });
    const blockedMember = createMember({ deadline: () => undefined });

    const group = registry.join(key, expiredPeer);
    registry.join(key, blockedMember);
    await vi.advanceTimersByTimeAsync(2000);
    expect(expiredPeer.closeForIdle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    group.leave(blockedMember);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(expiredPeer.closeForIdle).toHaveBeenCalledOnce();
    expect(blockedMember.closeForIdle).not.toHaveBeenCalled();
  });

  it('rearms for the remaining peer deadline when a member with a later deadline leaves', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const now = Date.now();
    const shorterPeer = createMember({ deadline: () => now + 500 });
    const longerMember = createMember({ deadline: () => now + 2000 });

    const group = registry.join(key, shorterPeer);
    registry.join(key, longerMember);
    await vi.advanceTimersByTimeAsync(200);

    group.leave(longerMember);
    await vi.advanceTimersByTimeAsync(299);
    expect(shorterPeer.closeForIdle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(shorterPeer.closeForIdle).toHaveBeenCalledOnce();
    expect(longerMember.closeForIdle).not.toHaveBeenCalled();
  });

  it('calls closeForIdle synchronously before onIdleClosing with one shared promise and clears closingFor before waiters resume', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const events: string[] = [];
    const firstClosingGate = Promise.withResolvers<void>();
    const closingPromises: Promise<void>[] = [];

    const firstMember = createMember({
      deadline: () => Date.now() + 500,
      close: () => {
        events.push('close:first');
        return firstClosingGate.promise;
      },
      onClosing: closing => {
        events.push('closing:first');
        closingPromises.push(closing);
      },
    });
    const secondMember = createMember({
      deadline: () => Date.now() + 500,
      close: () => {
        events.push('close:second');
        return Promise.resolve();
      },
      onClosing: closing => {
        events.push('closing:second');
        closingPromises.push(closing);
      },
    });

    registry.join(key, firstMember);
    registry.join(key, secondMember);
    await vi.advanceTimersByTimeAsync(500);

    expect(events).toEqual(['close:first', 'close:second', 'closing:first', 'closing:second']);
    expect(closingPromises).toHaveLength(2);
    expect(closingPromises[0]).toBe(closingPromises[1]);
    expect(registry.closingFor(key)).toBe(closingPromises[0]);

    let closingDuringResume: Promise<void> | undefined = closingPromises[0];
    const waiter = closingPromises[0].then(() => {
      closingDuringResume = registry.closingFor(key);
    });
    firstClosingGate.resolve();
    await waiter;
    expect(closingDuringResume).toBeUndefined();
  });

  it('ignores repeated leave calls and leaving a member belonging to a replacement group', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const now = Date.now();
    const firstMember = createMember({ deadline: () => now + 500 });
    const replacementMember = createMember({ deadline: () => now + 500 });

    const firstGroup = registry.join(key, firstMember);
    firstGroup.leave(firstMember);
    firstGroup.leave(firstMember);

    const replacementGroup = registry.join(key, replacementMember);
    expect(replacementGroup).not.toBe(firstGroup);
    firstGroup.leave(firstMember);
    firstGroup.leave(replacementMember);

    await vi.advanceTimersByTimeAsync(500);
    expect(firstMember.closeForIdle).not.toHaveBeenCalled();
    expect(replacementMember.closeForIdle).toHaveBeenCalledOnce();
  });

  it('logs closeForIdle rejections without causing unhandled promise rejections', async () => {
    const registry = new IdleGroupRegistry<object>();
    const key = {};
    const failure = new Error('idle close boom');
    const member = createMember({
      deadline: () => Date.now() + 500,
      close: async () => { throw failure; },
    });

    registry.join(key, member);
    await vi.advanceTimersByTimeAsync(500);
    const closing = registry.closingFor(key);
    expect(closing).toBeDefined();
    await expect(closing).rejects.toThrow('idle close boom');
    expect(logUnhandledError).toHaveBeenCalledWith(failure);
    // Current behavior: _onClosed only runs on fulfillment, so closingFor stays pinned to the rejected promise.
    expect(registry.closingFor(key)).toBe(closing);
  });
});
