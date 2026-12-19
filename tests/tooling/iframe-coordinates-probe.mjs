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
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import playwright from 'playwright-core/package.json' with { type: 'json' };

for (const host of ['main.test', 'inner.test']) {
  await test(`nested iframe on ${host}`, async context => {
    const browser = await chromium.launch({ args: ['--site-per-process'] });
    context.after(() => browser.close());
    context.diagnostic(`playwright-core ${playwright.version}, Chromium ${browser.version()}`);
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const documents = {
      '/': '<iframe src="/outer" style="position:absolute;left:200px;top:100px;width:400px;height:300px;border:5px solid;padding:7px"></iframe>',
      '/outer': `<iframe src="https://${host}/inner" style="position:absolute;left:40px;top:30px;width:200px;height:120px;border:6px solid;padding:10px"></iframe>`,
      '/inner': '<button style="position:absolute;left:20px;top:10px;width:80px;height:40px" onclick="this.dataset.hit = [event.clientX, event.clientY]">Target</button>',
    };
    await page.route('**/*', route => route.fulfill({
      contentType: 'text/html', body: documents[new URL(route.request().url()).pathname],
    }));
    await page.goto('https://main.test/');
    const frame = page.frameLocator('iframe').locator('iframe');
    const target = frame.contentFrame().locator('button');
    const options = { mode: 'ai', boxes: true };

    await context.test('snapshot center clicks the button in main viewport coordinates', async () => {
      const snapshot = await page.ariaSnapshot(options);
      const match = snapshot.match(/button "Target".*?\[box=([^\]]+)\]/);
      assert.ok(match, snapshot);
      const box = match[1].split(',').map(Number);
      const [x, y, width, height] = box;
      await page.mouse.click(x + width / 2, y + height / 2);
      assert.deepEqual({ box, hit: await target.getAttribute('data-hit') }, { box: [288, 168, 80, 40], hit: '60,30' });
    });

    await context.test('bounding box and locator click include border and padding', async () => {
      await target.evaluate(button => button.removeAttribute('data-hit'));
      const box = await target.boundingBox();
      await target.click();
      assert.deepEqual({ box, hit: await target.getAttribute('data-hit') }, {
        box: { x: 288, y: 168, width: 80, height: 40 }, hit: '60,30',
      });
    });

    await context.test('hiding the iframe removes the target from the page snapshot', async () => {
      await frame.evaluate(iframe => iframe.style.display = 'none');
      assert.equal(await frame.boundingBox(), null);
      assert.equal(await target.boundingBox(), null);
      assert.doesNotMatch(await page.ariaSnapshot(options), /button "Target"/);
      assert.equal(await target.ariaSnapshot(options), await target.ariaSnapshot({ mode: 'ai' }));
    });
  });
}
