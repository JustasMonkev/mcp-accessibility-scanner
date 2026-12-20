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

import { expect } from 'vitest';

export async function settlesWithin<T>(timeout: number, operation: Promise<T>, assert: typeof expect = expect): Promise<T> {
  let settled = false;
  const tracked = operation.finally(() => {
    settled = true;
  });
  tracked.catch(() => {});
  await assert.poll(() => settled, { timeout, message: `Expected the operation to settle within ${timeout}ms` }).toBe(true);
  return tracked;
}
