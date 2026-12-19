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

import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, firefox, webkit } from 'playwright-core';

for (const engine of [chromium, firefox, webkit]) {
  await test(`${engine.name()} aria-labelledby fallback`, async context => {
    const browser = await engine.launch();
    context.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`
      <button aria-labelledby="label1" aria-label="Save">x</button>
      <span id="label1"> <span style="visibility:hidden">hidden</span> </span>
      <input aria-labelledby="label2" aria-label="Email">
      <span id="label2"> </span>
      <a href="#" aria-labelledby="label3" aria-label="Ignored">x</a>
      <span id="label3">Publish</span>
    `);

    const snapshot = await page.ariaSnapshot({ mode: 'ai' });
    for (const [role, name] of [['button', 'Save'], ['textbox', 'Email'], ['link', 'Publish']]) {
      await context.test(`snapshot: ${role} "${name}"`, () => {
        assert.ok(snapshot.includes(`- ${role} "${name}"`), snapshot);
      });
      await context.test(`getByRole: ${role} "${name}"`, async () => {
        assert.equal(await page.getByRole(role, { name }).count(), 1);
      });
    }
  });
}
