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

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveCLIConfig } from '../src/config.js';

let backend: BrowserServerBackend;
let directory: string;

beforeAll(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-screen-reader-refs-'));
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, timeoutSettle: 0, outputDir: directory });
  backend = new BrowserServerBackend(config, contextFactory(config));
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'test', version: '1' });
});

afterAll(async () => {
  backend?.serverClosed();
  await fs.rm(directory, { recursive: true, force: true });
});

it('shows a ref only next to the element that owns it when a reading-order container has none', async () => {
  const html = '<main aria-label="toolbar" style="pointer-events:none"><button id="a" style="pointer-events:auto;position:absolute;left:200px">One</button><button id="b" style="pointer-events:auto;position:absolute;left:0">Two</button></main>';
  const navigate = await backend.callTool('browser_navigate', { url: 'data:text/html,' + encodeURIComponent(html) });
  const snapshot = (navigate.content[0] as { text: string }).text;
  expect(snapshot).toContain('- main "toolbar":\n');
  expect(snapshot).toContain('- button "One" [ref=e2]');
  expect(snapshot).toContain('- button "Two" [ref=e3]');

  const audit = await backend.callTool('audit_screen_reader', { checkNames: false, checkReadingOrder: true });
  const detail = 'snapshot order [button "One" (button#a) [ref=e2] -> button "Two" (button#b) [ref=e3]]; visual order [button "Two" (button#b) [ref=e3] -> button "One" (button#a) [ref=e2]]';
  expect((audit.structuredContent as any).findings).toEqual([
    { check: 'reading-order-mismatch', ref: null, role: 'main', name: 'toolbar', selector: null, detail },
  ]);
  expect((audit.content[0] as { text: string }).text.split('\n')).toContain(`- main "toolbar": ${detail}`);
});
