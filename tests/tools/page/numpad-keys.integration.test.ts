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

import { expect, it, onTestFinished } from 'vitest';
import * as playwright from 'playwright-core';
import { testBrowserName } from '@tests/helpers/fixtures';
import { BrowserServerBackend } from '@/browserServerBackend';
import { resolveConfig } from '@/config';

const browserName = testBrowserName();

// Playwright's US layout: unshifted numpad keys act with NumLock off, Shift
// yields the digit or decimal point, and every event is at the numpad location.
const DOM_KEY_LOCATION_NUMPAD = 3;
const presses = [
  { press: 'NumpadSubtract', key: '-', code: 'NumpadSubtract', typed: '-' },
  { press: 'NumpadDecimal', key: 'Delete', code: 'NumpadDecimal', typed: '' },
  ...Array.from({ length: 10 }, (_, digit) => ({
    press: `Shift+Numpad${digit}`, key: String(digit), code: `Numpad${digit}`, typed: digit === 1 ? '1' : undefined,
  })),
  { press: 'Shift+NumpadDecimal', key: '.', code: 'NumpadDecimal', typed: '.' },
];

type RecordedEvent = { type: string, key: string, code: string, location: number, keyCode: number };

it(`records numpad key events delivered by browser_press_key (${browserName}, #244)`, async () => {
  const browser = await playwright[browserName].launch();
  onTestFinished(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent(`<textarea aria-label="Numpad target"></textarea><script>
    window.recorded = [];
    for (const type of ['keydown', 'keyup'])
      document.querySelector('textarea').addEventListener(type, event => window.recorded.push({
        type, key: event.key, code: event.code, location: event.location, keyCode: event.keyCode,
      }));
  </script>`);
  await page.focus('textarea');
  const config = await resolveConfig({ timeouts: { settle: 50 } });
  const backend = new BrowserServerBackend(config, {
    createContext: async () => ({ browserContext: context, close: async () => context.close() }),
  });
  onTestFinished(() => backend.serverClosed());
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
  // Adopts the prepared page as the current tab, as a client's first look would.
  const snapshot = await backend.callTool('browser_snapshot', {});
  expect(JSON.stringify(snapshot.content)).toContain('Numpad target');

  const found: string[] = [];
  for (const expected of presses) {
    await page.evaluate(() => {
      (window as any).recorded = [];
      document.querySelector('textarea')!.value = '';
    });
    const result = await backend.callTool('browser_press_key', { key: expected.press });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const events = (await page.evaluate(() => (window as any).recorded) as RecordedEvent[]).filter(event => event.key !== 'Shift');
    const typed = await page.locator('textarea').inputValue();
    for (const type of ['keydown', 'keyup']) {
      const event = events.find(event => event.type === type);
      if (!event) {
        found.push(`${expected.press} sent no ${type}`);
        continue;
      }
      if (event.key !== expected.key)
        found.push(`${expected.press} ${type} key ${JSON.stringify(event.key)}`);
      if (event.code !== expected.code)
        found.push(`${expected.press} ${type} code ${JSON.stringify(event.code)}`);
      if (event.location !== DOM_KEY_LOCATION_NUMPAD)
        found.push(`${expected.press} ${type} location is not numpad`);
    }
    // Keep the historical #244 controls strict. For additional digits the key
    // events are portable, but native text insertion can differ by engine.
    let expectedText = expected.typed;
    if (expectedText === undefined) {
      await page.locator('textarea').fill('');
      await page.keyboard.press(expected.press);
      expectedText = await page.locator('textarea').inputValue();
    }
    if (typed !== expectedText)
      found.push(`${expected.press} typed ${JSON.stringify(typed)}`);
  }
  expect(found).toEqual([]);
});

it(`releases the keys of a shortcut that ends in an unknown key (${browserName}, #503)`, async () => {
  const browser = await playwright[browserName].launch();
  onTestFinished(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent(`<input><script>
    window.recorded = [];
    for (const type of ['keydown', 'keyup'])
      addEventListener(type, event => window.recorded.push([type, event.key, event.shiftKey, event.altKey, event.repeat]));
  </script>`);
  await page.focus('input');
  const backend = new BrowserServerBackend(await resolveConfig({ timeouts: { settle: 50 } }), {
    createContext: async () => ({ browserContext: context, close: async () => context.close() }),
  });
  onTestFinished(() => backend.serverClosed());
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
  await backend.callTool('browser_tabs', { action: 'list' });

  const recordedAfter = async (key: string) => {
    await page.evaluate(() => { (window as any).recorded = []; });
    const result = await backend.callTool('browser_press_key', { key });
    return { result: JSON.stringify(result.content), recorded: await page.evaluate(() => (window as any).recorded) };
  };
  for (const key of ['Shift+Alt+NotARealKey', 'Shift+++NotARealKey', 'NotARealKey+Enter+a']) {
    const failed = await recordedAfter(key);
    expect(failed.result, key).toContain('Unknown key: \\"NotARealKey\\"');
    if (key.startsWith('NotARealKey'))
      expect(failed.recorded).toEqual([]);
    for (const next of ['a', '+'])
      expect((await recordedAfter(next)).recorded, key).toEqual([['keydown', next, false, false, false], ['keyup', next, false, false, false]]);
  }
});
