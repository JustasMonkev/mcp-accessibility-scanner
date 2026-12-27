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
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { BrowserServerBackend } from '@/browserServerBackend';
import { contextFactory } from '@/browser/browserContextFactory';
import { resolveCLIConfig } from '@/config';
import { wrapInProcess } from '@/mcp/server';
import { closeAuditSuite, textOf } from '@tests/helpers/fixtures';

const server = http.createServer((request, response) => {
  const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
  if (pathname === '/frame-timeout') {
    response.writeHead(200, { 'content-type': 'text/html' });
    // Accept Axe's ping, drop its start message, and shorten only the frame response deadline.
    const child = `<script>addEventListener('message', event => {
      if (String(event.data).includes('axe.start')) event.stopImmediatePropagation();
    });</script>`;
    response.end(`<!doctype html><title>Frame timeout</title><script>
      const schedule = window.setTimeout;
      window.setTimeout = (fn, delay, ...args) => schedule(fn, delay === 60000 ? 0 : delay, ...args);
    </script><iframe id="first" srcdoc="${child}"></iframe><iframe id="second" srcdoc="${child}"></iframe>`);
    return;
  }
  if (pathname === '/late') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><title>Late content</title><main></main><script>
      onload = () => setTimeout(() => {
        document.querySelector('main').innerHTML = '<button></button><a href="/landing">Continue</a>';
      }, 120);
    </script>`);
    return;
  }
  if (pathname === '/export.csv') {
    response.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="export.csv"' });
    response.end('a,b\n1,2\n');
    return;
  }
  if (pathname === '/moved') {
    response.writeHead(302, { location: '/landing' });
    response.end();
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(`<!doctype html><html lang="en"><title>${pathname}</title><main><img src="/missing.png"></main></html>`);
});
let client: Client;
let directory: string;
let origin: string;

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Expected a TCP fixture server');
  origin = `http://127.0.0.1:${address.port}`;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-site-download-'));
  const config = await resolveCLIConfig({ browser: 'chromium', headless: true, isolated: true, outputDir: directory });
  client = new Client({ name: 'audit-site-download-test', version: '1' });
  await client.connect(await wrapInProcess(new BrowserServerBackend(config, contextFactory(config))));
  const navigated = await client.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/start` } });
  expect(navigated.isError, JSON.stringify(navigated.content)).not.toBe(true);
});

afterAll(() => closeAuditSuite(client, server, directory));

async function auditProvided(urls: string[], reportFile: string) {
  const result = await client.callTool({ name: 'audit_site', arguments: {
    strategy: 'provided', urls, concurrency: 1, waitAfterNavigationMs: 0, reportFile,
  } });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(textOf(result)).not.toContain('Current tab was closed:');
  return JSON.parse(await fs.readFile(path.join(directory, reportFile), 'utf8'));
}

it('waits for a post-load timer before reading links and auditing the page by default', async () => {
  const startUrl = `${origin}/late`;
  const result = await client.callTool({ name: 'audit_site', arguments: {
    startUrl, maxPages: 2, concurrency: 1, reportFile: 'late.json',
  } });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const report = JSON.parse(await fs.readFile(path.join(directory, 'late.json'), 'utf8'));
  expect(report.metadata.options).toMatchObject({ smartSettle: true, waitAfterNavigationMs: 250 });
  expect(report.pages).toMatchObject([
    { auditedUrl: startUrl, summary: { byRuleId: { 'button-name': 1 } } },
    { auditedUrl: `${origin}/landing`, discoveredFrom: startUrl },
  ]);
});

it('reports every timed-out child frame even when incomplete findings are suppressed', async () => {
  const url = `${origin}/frame-timeout`;
  const result = await client.callTool({ name: 'audit_site', arguments: {
    strategy: 'provided', urls: [url], violationsTag: ['best-practice'], includeIncomplete: false, reportFile: 'frames.json',
  } });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const report = JSON.parse(await fs.readFile(path.join(directory, 'frames.json'), 'utf8'));
  const unscannedFrames = ['Axe execution failed at ["#first"]', 'Axe execution failed at ["#second"]'];
  expect(report.pages[0]).toMatchObject({ status: 'scanned', incomplete: [], unscannedFrames });
  expect(result.structuredContent).toMatchObject({ pagesWithUnscannedFrames: [{ url, unscannedFrames }] });
  expect(textOf(result)).toContain('WARNING: Axe could not scan frames on 1 page(s)');
});

it('skips a download on a reused crawl tab instead of auditing the previous document as that URL', async () => {
  const page = `${origin}/page`;
  const attachment = `${origin}/export.csv`;
  const report = await auditProvided([page, attachment], 'download.json');

  expect(report.summary.totals).toMatchObject({ scannedPages: 1, erroredPages: 0, skippedUrls: 1 });
  expect(report.pages.map((entry: { url: string, status: string }) => [entry.url, entry.status])).toEqual([
    [page, 'scanned'],
    [attachment, 'skipped'],
  ]);
  const skipped = report.pages[1];
  expect(skipped).toMatchObject({ title: '', error: null, violations: [], incomplete: [], summary: null });
  expect(skipped.skipReason).toContain('download');
  const imageAlt = report.summary.violations.find((violation: { id: string }) => violation.id === 'image-alt');
  expect(imageAlt.pagesAffected).toEqual([page]);
});

it('still audits an in-scope document reached through a redirect after a download', async () => {
  const report = await auditProvided([`${origin}/export.csv`, `${origin}/moved`], 'redirect.json');

  expect(report.summary.totals).toMatchObject({ scannedPages: 1, erroredPages: 0, skippedUrls: 1 });
  expect(report.pages[1]).toMatchObject({ url: `${origin}/moved`, status: 'scanned', title: '/landing' });
  const imageAlt = report.summary.violations.find((violation: { id: string }) => violation.id === 'image-alt');
  expect(imageAlt.pagesAffected).toEqual([`${origin}/moved`]);
});
