/**
 * Copyright (c) MCP Accessibility Scanner contributors.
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
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { contextFactory } from '../src/browserContextFactory.js';
import { resolveCLIConfig } from '../src/config.js';
import { Tab } from '../src/tab.js';

const page = `<!doctype html><html lang="en"><title>Default settle</title><body><main><h1>Default settle</h1>
<button id="first">First</button><button id="second">Second</button></main>
<script>first.onclick = () => scheduler.postTask(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<a href="#more">click here</a>'), { delay: 1000 });</script></body></html>`;
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(page);
});
const backends: BrowserServerBackend[] = [];
let directory: string;
let origin: string;

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP fixture server');
  origin = `http://127.0.0.1:${address.port}`;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'settle-default-'));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    for (const backend of backends)
      backend.serverClosed();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory)
      await fs.rm(directory, { recursive: true, force: true });
  }
});

async function connect(timeoutSettle?: number) {
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory, timeoutSettle });
  const backend = new BrowserServerBackend(config, contextFactory(config));
  backends.push(backend);
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'settle-default', version: '1' });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await backend.callTool(name, args);
    const text = result.content.map(part => part.type === 'text' ? part.text : '').join('\n');
    if (result.isError)
      throw new Error(`${name} failed: ${text}`);
    return { text, structuredContent: result.structuredContent };
  };
  const { text } = await call('browser_navigate', { url: origin });
  const ref = (name: string) => text.match(new RegExp(`button "${name}" \\[ref=([^\\]]+)\\]`))?.[1];
  const click = (name: string) => call('browser_click', { ref: ref(name), element: name });
  return { call, click };
}

it('takes the full settle wait after an interactive action on a quiet page with no settle mode set, without probing the page or carrying a wait', async () => {
  const { call, click } = await connect(1500);
  const continueSettleWait = vi.spyOn(Tab.prototype, 'continueSettleWait');

  const startedAt = performance.now();
  await click('Second');

  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1500);
  expect(continueSettleWait).not.toHaveBeenCalled();
  const { text } = await call('browser_evaluate', { function: '() => { const id = setTimeout(() => {}); clearTimeout(id); return id; }' });
  expect(text).toMatch(/### Result\s+1\b/);
});

it('reports a link that the first of two clicks inserts 1000 ms later when audit_screen_reader runs right after them with no settle mode set', async () => {
  const { call, click } = await connect();
  await click('First');
  await click('Second');

  const { structuredContent } = await call('audit_screen_reader', { checkReadingOrder: false });

  expect((structuredContent as { findings: { name?: string }[] }).findings.some(finding => finding.name === 'click here')).toBe(true);
});
