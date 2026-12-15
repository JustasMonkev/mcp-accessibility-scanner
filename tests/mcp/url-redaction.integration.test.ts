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
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { createConnection } from '../../src/index.js';
import { BrowserServerBackend } from '../../src/browserServerBackend.js';
import { Context } from '../../src/browser/context.js';
import { InProcessTransport } from '../../src/mcp/inProcessTransport.js';
import { makeTempDir, textOf, useChromiumBrowser } from '../helpers/fixtures.js';

const browser = useChromiumBrowser({ headless: true });
afterEach(() => vi.restoreAllMocks());

it.each([false, true])('renders URL parameters through real MCP without changing browser inputs (enabled: %s)', async enabled => {
  const folder = await makeTempDir('mcp-url-redaction-');
  const browserContext = await browser.get().newContext();
  onTestFinished(() => browserContext.close().catch(() => {}));
  const page = await browserContext.newPage();
  const seen: string[] = [];
  await browserContext.route('http://redaction.test/**', async route => {
    seen.push(route.request().url());
    await route.fulfill({ contentType: 'text/html', body: `<html lang="en"><title>Fixture</title><main><a href="/next?code=synthetic-link-secret&keep=visible">Next</a><input aria-label="URL"></main></html>` });
  });
  const server = await createConnection({
    redactUrlParams: enabled ? ['code', 'access_token'] : undefined,
    saveSession: enabled,
    outputDir: folder,
    timeouts: { settle: 0 },
  }, async () => browserContext);
  const client = new Client({ name: 'url-redaction-fixture', version: '1' });
  onTestFinished(() => client.close().catch(() => {}));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await client.connect(new InProcessTransport(server));
  const url = 'http://redaction.test/start?code=synthetic-query-secret&c%6Fde=synthetic-encoded-secret&keep=visible#ACCESS_TOKEN=synthetic-fragment-secret';

  const navigate = await client.callTool({ name: 'browser_navigate', arguments: { url } });
  expect(navigate.isError, JSON.stringify(navigate)).not.toBe(true);
  expect(page.url()).toBe(new URL(url).href);
  expect(new URL(page.url()).searchParams.get('code')).toBe('synthetic-query-secret');
  expect(seen[0]).toContain('code=synthetic-query-secret');
  expect(seen[0]).toContain('c%6Fde=synthetic-encoded-secret');
  const output = JSON.stringify(navigate);
  for (const secret of ['synthetic-query-secret', 'synthetic-fragment-secret', 'synthetic-link-secret']) {
    if (enabled)
      expect(output).not.toContain(secret);
    else
      expect(output).toContain(secret);
  }
  expect(output).toContain('keep=visible');
  expect(output).toContain('c%6Fde=synthetic-encoded-secret');

  const network = await client.callTool({ name: 'browser_network_requests', arguments: {} });
  const networkText = JSON.stringify(network);
  const networkPage = await client.callTool({ name: 'browser_network_requests', arguments: { afterId: 0, limit: 1 } });
  const index = Number(networkText.match(/\[(\d+)\] \[GET\] http:\/\/redaction\.test\/start\?/)![1]);
  const details = JSON.stringify(await client.callTool({ name: 'browser_network_request', arguments: { index } }));
  for (const text of [networkText, JSON.stringify(networkPage), details]) {
    if (enabled) {
      expect(text).not.toContain('synthetic-query-secret');
      expect(text).toContain('/start?code=REDACTED&');
    } else {
      expect(text).toContain('synthetic-query-secret');
    }
    expect(text).toContain('keep=visible');
  }

  if (enabled) {
    const audit = await client.callTool({ name: 'audit_keyboard', arguments: { maxTabs: 1, checkSkipLink: false, reportFile: 'redaction-audit.json' } });
    expect(audit.isError, JSON.stringify(audit)).not.toBe(true);
    expect(JSON.stringify(audit.structuredContent)).not.toContain('synthetic-query-secret');
    expect(JSON.stringify(audit.structuredContent)).toContain('REDACTED');
    const reportPath = path.join(folder, 'redaction-audit.json');
    expect(await fs.readFile(reportPath, 'utf8')).toContain('synthetic-query-secret');
    expect(JSON.stringify(audit)).toContain(pathToFileURL(reportPath).href);

    await vi.waitFor(async () => {
      const files = await fs.readdir(folder, { recursive: true });
      const sessionFiles = files.filter(file => file.endsWith('session.md') || file.endsWith('.snapshot.yml'));
      expect(sessionFiles.some(file => file.endsWith('.snapshot.yml'))).toBe(true);
      const text = (await Promise.all(sessionFiles.map(file => fs.readFile(path.join(folder, file), 'utf8')))).join('\n');
      expect(text).toContain('browser_navigate');
      expect(text).toContain('REDACTED');
      expect(text).toContain('c%6Fde=synthetic-encoded-secret');
      for (const secret of ['synthetic-query-secret', 'synthetic-fragment-secret', 'synthetic-link-secret'])
        expect(text).not.toContain(secret);
    }, { timeout: 5000 });
  }
});


it.each([false, true])('reports an externally closed current tab once even after cancellation (cancelled: %s)', async cancelled => {
  const browserContext = await browser.get().newContext();
  onTestFinished(() => browserContext.close().catch(() => {}));
  await browserContext.route('http://redaction.test/**', async route => {
    await route.fulfill({ contentType: 'text/html', body: '<title>Fixture</title><main>Tab contents</main>' });
  });
  const survivor = await browserContext.newPage();
  await survivor.goto('http://redaction.test/stays-open');
  const closedUrl = 'http://redaction.test/closed?code=synthetic-closed-tab-secret&keep=visible';
  const [popup] = await Promise.all([
    survivor.waitForEvent('popup'),
    survivor.evaluate(url => { window.open(url); }, closedUrl),
  ]);
  await popup.waitForURL(closedUrl);
  const server = await createConnection({ redactUrlParams: ['code'], timeouts: { settle: 0 } }, async () => browserContext);
  const client = new Client({ name: 'closed-tab-redaction-fixture', version: '1' });
  onTestFinished(() => client.close().catch(() => {}));
  await client.connect(new InProcessTransport(server));

  const selected = await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: browserContext.pages().indexOf(popup) } });
  expect(selected.isError).not.toBe(true);
  expect(textOf(selected)).toContain('Page URL: http://redaction.test/closed?code=REDACTED&keep=visible');
  const controller = new AbortController();
  const calls = vi.spyOn(BrowserServerBackend.prototype, 'callTool');
  const started = vi.spyOn(Context.prototype, 'beginToolCall');
  const pending = cancelled
    ? client.callTool({ name: 'browser_wait_for', arguments: { time: 10 } }, { signal: controller.signal })
        .then(() => undefined, error => error)
    : undefined;
  if (pending)
    await vi.waitFor(() => expect(started.mock.calls.some(([name]) => name === 'browser_wait_for')).toBe(true));

  await Promise.all([
    popup.waitForEvent('close'),
    popup.evaluate(() => { setTimeout(() => window.close(), 0); }),
  ]);
  if (pending) {
    controller.abort(new Error('Cancelled by caller'));
    expect(await pending).toBeInstanceOf(Error);
    const waitCall = calls.mock.calls.findIndex(([name]) => name === 'browser_wait_for');
    expect(waitCall).toBeGreaterThanOrEqual(0);
    await calls.mock.results[waitCall].value;
  }

  const next = await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
  expect(textOf(next)).toContain('- Current tab was closed: http://redaction.test/closed?code=REDACTED&keep=visible');
  expect(JSON.stringify(next)).not.toContain('synthetic-closed-tab-secret');
  expect(textOf(next)).toMatch(/\(current\).*stays-open/);

  const after = await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
  expect(textOf(after)).not.toContain('Current tab was closed:');
  const closedByClient = await client.callTool({ name: 'browser_tabs', arguments: { action: 'close' } });
  expect(closedByClient.isError).not.toBe(true);
  expect(textOf(closedByClient)).not.toContain('Current tab was closed:');
});

it('bounds queued current-tab closure notices and reports the omitted count once', async () => {
  const browserContext = await browser.get().newContext();
  onTestFinished(() => browserContext.close().catch(() => {}));
  let active = await browserContext.newPage();
  const server = await createConnection({ timeouts: { settle: 0 } }, async () => browserContext);
  const client = new Client({ name: 'bounded-tab-closures-fixture', version: '1' });
  onTestFinished(() => client.close().catch(() => {}));
  await client.connect(new InProcessTransport(server));

  const list = () => client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
  expect(textOf(await list())).toContain('(current)');
  for (let index = 0; index < 22; ++index) {
    const replacement = await browserContext.newPage();
    await active.close();
    active = replacement;
  }

  const notices = textOf(await list());
  expect(notices.match(/Current tab was closed:/g)).toHaveLength(20);
  expect(notices).toContain('Omitted 2 additional current tab closure(s).');
  expect(notices).toContain('(current)');
  expect(textOf(await list())).not.toMatch(/Current tab was closed:|additional current tab closure/);
});

it.each([0, 1, 2])('reports only the selected tab when the whole browser context closes outside the session (selected: %i)', async selected => {
  const browserContext = await browser.get().newContext();
  onTestFinished(() => browserContext.close().catch(() => {}));
  const names = ['first', 'second', 'third'];
  for (const name of names)
    await (await browserContext.newPage()).goto(`about:blank?tab=${name}`);
  const server = await createConnection({ timeouts: { settle: 0 } }, async () => browserContext);
  const client = new Client({ name: 'context-close-fixture', version: '1' });
  onTestFinished(() => client.close().catch(() => {}));
  await client.connect(new InProcessTransport(server));

  const selection = await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: selected } });
  expect(textOf(selection)).toContain(`(current) [] (about:blank?tab=${names[selected]})`);
  await browserContext.close();

  const notices = textOf(await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } }));
  expect(notices.match(/Current tab was closed: .*/g)).toEqual([`Current tab was closed: about:blank?tab=${names[selected]}`]);
});

async function closureFixture(tabCount: number, config: Parameters<typeof createConnection>[0] = {}) {
  const browserContext = await browser.get().newContext();
  onTestFinished(() => browserContext.close().catch(() => {}));
  const pages = [];
  for (let index = 0; index < tabCount; ++index) {
    const page = await browserContext.newPage();
    await page.goto(`about:blank?tab=${index}`);
    pages.push(page);
  }
  const server = await createConnection({ ...config, timeouts: { settle: 0 } }, async () => browserContext);
  const client = new Client({ name: 'closure-fixture', version: '1' });
  onTestFinished(() => client.close().catch(() => {}));
  await client.connect(new InProcessTransport(server));
  const tabs = async (action: string, index?: number) => textOf(await client.callTool({ name: 'browser_tabs', arguments: { action, index } }));
  const closures = (text: string) => text.match(/Current tab was closed: .*|Omitted .*/g);
  return { browserContext, client, pages, tabs, closures };
}

it('keeps earlier closure notices when the session itself closes the last tab', async () => {
  const { pages, tabs, closures } = await closureFixture(3);
  await tabs('select', 0);
  await pages[0].close();
  await pages[1].close();
  expect(closures(await tabs('close'))).toEqual(['Current tab was closed: about:blank?tab=0', 'Current tab was closed: about:blank?tab=1']);
});

it('drops retained and omitted promoted closures when the last of more tabs than the cap closes', async () => {
  const { pages, tabs, closures } = await closureFixture(26);
  await tabs('select', 0);
  for (const page of pages)
    await page.close();
  expect(closures(await tabs('list'))).toEqual(['Current tab was closed: about:blank?tab=0']);
});

it('reports a promoted tab once a response has shown it as current', async () => {
  const { browserContext, pages, tabs, closures } = await closureFixture(3);
  await tabs('select', 0);
  await pages[0].close();
  const shown = await tabs('list');
  expect(closures(shown)).toEqual(['Current tab was closed: about:blank?tab=0']);
  expect(shown).toContain('(current) [] (about:blank?tab=1)');
  await browserContext.close();
  expect(closures(await tabs('list'))).toEqual(['Current tab was closed: about:blank?tab=1']);
});

it('keeps a promoted tab unreported until a response has shown it as current', async () => {
  const { browserContext, pages, tabs, closures } = await closureFixture(3);
  await tabs('select', 0);
  await pages[0].close();
  const failed = await tabs('select', 99);
  expect(closures(failed)).toEqual(['Current tab was closed: about:blank?tab=0']);
  expect(failed).not.toContain('(current)');
  await browserContext.close();
  expect(closures(await tabs('list'))).toBeNull();
});

it('reports a promoted tab after a tool has run on it without listing tabs', async () => {
  const { browserContext, client, pages, tabs, closures } = await closureFixture(2);
  await tabs('select', 0);
  await pages[0].close();
  const scan = await client.callTool({ name: 'scan_page', arguments: {} });
  expect(scan.isError, textOf(scan)).not.toBe(true);
  expect(closures(textOf(scan))).toEqual(['Current tab was closed: about:blank?tab=0']);
  expect(textOf(scan)).not.toContain('### Open tabs');
  await browserContext.close();
  expect(closures(await tabs('list'))).toEqual(['Current tab was closed: about:blank?tab=1']);
});

it('keeps a promoted tab unreported when the response that used it dropped its text', async () => {
  const { browserContext, client, pages, tabs, closures } = await closureFixture(2, { imageResponses: 'only' });
  await tabs('select', 0);
  await pages[0].close();
  const screenshot = await client.callTool({ name: 'browser_take_screenshot', arguments: {} });
  expect(screenshot.isError).not.toBe(true);
  expect(closures(textOf(screenshot))).toEqual(['Current tab was closed: about:blank?tab=0']);
  await browserContext.close();
  expect(closures(await tabs('list'))).toBeNull();
});

it('bounds each queued closure URL before redaction without exposing a cut secret', async () => {
  const browserContext = await browser.get().newContext();
  onTestFinished(() => browserContext.close().catch(() => {}));
  const survivor = await browserContext.newPage();
  const closing = await browserContext.newPage();
  await closing.goto(`about:blank?pad=${'p'.repeat(1970)}&code=synthetic-cut-secret-${'s'.repeat(5000)}`);
  const server = await createConnection({ redactUrlParams: ['code'], timeouts: { settle: 0 } }, async () => browserContext);
  const client = new Client({ name: 'long-closure-url-fixture', version: '1' });
  onTestFinished(() => client.close().catch(() => {}));
  await client.connect(new InProcessTransport(server));

  await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: browserContext.pages().indexOf(closing) } });
  await closing.close();
  const [notice] = textOf(await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } })).match(/Current tab was closed: .*/g)!;
  expect(notice).toContain('[truncated]');
  expect(notice.length).toBeLessThan(2100);
  expect(notice).not.toContain('synthetic-cut-secret');
  expect(survivor.isClosed()).toBe(false);
});
