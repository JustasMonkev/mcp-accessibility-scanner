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

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it, onTestFinished } from 'vitest';
import fc from 'fast-check';
import { chromium } from 'playwright-core';
import { connectInProcessClient, makeTempDir, startHttpServer, textOf } from '../../helpers/fixtures.js';
import { BrowserServerBackend } from '../../../src/browserServerBackend.js';
import { contextFactory } from '../../../src/browser/browserContextFactory.js';
import { resolveCLIConfig } from '../../../src/config.js';

const requestedBrowser = process.env.MCP_TEST_BROWSER_NAME;
const browser = requestedBrowser || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(browser))
  throw new Error(`MCP_TEST_BROWSER_NAME must be chromium, firefox or webkit; got ${JSON.stringify(browser)}`);
const canRun = !!requestedBrowser || existsSync(chromium.executablePath());
const require = createRequire(import.meta.url);
const playwrightCore = require('playwright-core/package.json').version;
const summary = (index: number) => ['Outer section', 'Inner section'][index] ?? `Section ${index}`;

it.skipIf(!canRun)(`hides an open details nested in a closed details from snapshots, find and verify (${browser}) #246`, async () => {
  process.stdout.write(JSON.stringify({ platform: process.platform, browser, node: process.version, playwrightCore }) + '\n');
  const { origin } = await startHttpServer((request, response) => {
    const states = /^\/([01]{1,6})$/.exec(request.url ?? '')?.[1] ?? '01';
    const details = [...states].reduceRight(
        (content, bit, index) => `<details${bit === '1' ? ' open' : ''}><summary>${summary(index)}</summary>${content}</details>`,
        '<button>Hidden action</button>',
    );
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<title>Nested details</title>' + details);
  });
  const directory = await makeTempDir('mcp-details-visibility-');
  const config = await resolveCLIConfig({ browser, caps: ['verify'], headless: true, isolated: true, outputDir: directory });
  const { client } = await connectInProcessClient(new BrowserServerBackend(config, contextFactory(config)), { name: 'details-visibility-test', version: '1' });
  onTestFinished(async () => { await client.callTool({ name: 'browser_close', arguments: {} }).catch(() => {}); });

  const call = async (name: string, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { text: textOf(result), isError: result.isError === true };
  };
  const ok = async (name: string, args = {}) => {
    const result = await call(name, args);
    expect(result.isError, result.text).toBe(false);
    return result.text;
  };

  const closed = await ok('browser_navigate', { url: `${origin}/` });
  const outerRef = closed.match(/"Outer section" \[ref=([^\]]+)\]/)?.[1];
  expect(outerRef, closed).toBeDefined();

  expect(closed).not.toContain('Inner section');
  expect(closed).not.toContain('Hidden action');
  expect(await ok('browser_find', { text: 'Hidden action' })).toContain('No matches found for "Hidden action".');
  const verify = await call('browser_verify_element_visible', { role: 'button', accessibleName: 'Hidden action' });
  expect(verify.isError, verify.text).toBe(true);
  expect(verify.text).toContain('Element with role "button" and accessible name "Hidden action" not found');
  const verifyText = await call('browser_verify_text_visible', { text: 'Hidden action' });
  expect(verifyText.isError, verifyText.text).toBe(true);
  expect(verifyText.text).toContain('Text not found');

  const opened = await ok('browser_click', { element: 'Outer section', ref: outerRef });
  expect(opened).toContain('Outer section');
  expect(opened).toContain('Inner section');
  expect(opened).toMatch(/button "Hidden action" \[ref=/);
  expect(await ok('browser_find', { text: 'Hidden action' })).toMatch(/button "Hidden action" \[ref=/);
  expect(await ok('browser_verify_element_visible', { role: 'button', accessibleName: 'Hidden action' })).toContain('Done');
  expect(await ok('browser_verify_text_visible', { text: 'Hidden action' })).toContain('Done');

  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async states => {
    const snapshot = await ok('browser_navigate', { url: `${origin}/${states.map(Number).join('')}` });
    for (const [depth] of states.entries())
      expect(snapshot.includes(summary(depth))).toBe(states.slice(0, depth).every(Boolean));
    const exposed = states.every(Boolean);
    expect(snapshot.includes('button "Hidden action"')).toBe(exposed);
    expect((await ok('browser_find', { text: 'Hidden action' })).includes('button "Hidden action"')).toBe(exposed);
    expect((await call('browser_verify_element_visible', { role: 'button', accessibleName: 'Hidden action' })).isError).toBe(!exposed);
  }), { examples: [[[true, false, true]], [[true, true]]], numRuns: 6 });
});
