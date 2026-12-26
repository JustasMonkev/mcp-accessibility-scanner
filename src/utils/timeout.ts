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

async function raceTimeout<T>(work: Promise<T>, timeoutMs: number, onTimeout: (resolve: (value: T) => void, reject: (error: Error) => void) => void, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    void work.catch(() => {});
    throw signal.reason;
  }
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => onTimeout(resolve, reject), timeoutMs);
  timer.unref?.();
  const onAbort = signal ? () => reject(signal.reason) : undefined;
  if (signal && onAbort) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted)
      onAbort();
  }
  try {
    return await Promise.race([work, promise]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort)
      signal.removeEventListener('abort', onAbort);
  }
}

export const settleWithin = (work: Promise<unknown>, timeoutMs: number): Promise<void> =>
  raceTimeout(work.then(() => {}, () => {}), timeoutMs, resolve => resolve());

export const rejectAfterTimeout = <T>(work: Promise<T>, timeoutMs: number, message: string, signal?: AbortSignal): Promise<T> =>
  raceTimeout(work, timeoutMs, (_resolve, reject) => reject(new Error(message)), signal);

export async function rejectOnAbort<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const work = run();
  if (!signal)
    return work;
  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted)
    onAbort();
  try {
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, milliseconds);
  return signal ? rejectOnAbort(() => promise, signal).finally(() => clearTimeout(timer)) : promise;
}

export async function withConcurrency<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  let next = 0;
  const results: R[] = [];
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  }));
  return results;
}
