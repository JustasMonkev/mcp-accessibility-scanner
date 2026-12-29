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

import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import playwrightCorePackage from 'playwright-core/package.json' with { type: 'json' };
import { BrowserServerBackend } from '@/browserServerBackend';
import { contextFactory } from '@/browser/browserContextFactory';
import { resolveConfig } from '@/config';
import { Context } from '@/browser/context';
import { trackBrowserVersion } from '@tests/browser/launch/fixtures';
import { connectInProcessClient, makeTempDir, startHttpServer } from '@tests/helpers/fixtures';

const channel = process.env.MCP_TEST_BROWSER_CHANNEL || 'chromium';
const enabled = process.platform === 'win32' || process.env.MCP_TEST_WINDOWS_NETWORK === '1';

it.skipIf(!enabled).each([true, false])('completes bounded Chromium TCP churn through MCP (isolated=%s)', async isolated => {
  const directory = await makeTempDir('mcp-windows-network-');
  const requests: string[] = [];
  const { origin } = await startHttpServer((request, response) => {
    response.setHeader('Connection', 'close');
    response.setHeader('Cache-Control', 'no-store');
    const url = new URL(request.url!, 'http://fixture.local');
    if (url.pathname.startsWith('/data/')) {
      requests.push(url.pathname);
      response.end(`received:${url.pathname}`);
    } else {
      response.setHeader('Content-Type', 'text/html');
      response.end(`<title>Navigation ${url.pathname}</title><h1>Network fixture ${url.pathname}</h1>`);
    }
  });
  const config = await resolveConfig({
    browser: { browserName: 'chromium', isolated, userDataDir: isolated ? undefined : path.join(directory, 'profile'),
      launchOptions: { channel, headless: true } },
    outputDir: path.join(directory, 'output'),
    timeouts: { navigationTimeout: 10000, defaultTimeout: 10000, settle: 0 },
  });
  const factory = contextFactory(config);
  const browserVersion = trackBrowserVersion(factory);
  onTestFinished(() => Context.disposeAll());
  const { client } = await connectInProcessClient(new BrowserServerBackend(config, factory));
  for (let iteration = 0; iteration < 12; iteration++) {
    const navigation = await client.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/page/${iteration}` } }, { timeout: 15000 });
    expect(navigation.isError, JSON.stringify(navigation.content)).not.toBe(true);
    expect(JSON.stringify(navigation.content)).toContain(`Network fixture /page/${iteration}`);
    const resources = await client.callTool({ name: 'browser_evaluate', arguments: {
      function: `async () => Promise.all(Array.from({ length: 4 }, async (_, resource) => {
        const response = await fetch('/data/${iteration}/' + resource);
        if (!response.ok) throw new Error('Unexpected status ' + response.status);
        return response.text();
      }))`,
    } }, { timeout: 15000 });
    expect(resources.isError, JSON.stringify(resources.content)).not.toBe(true);
    for (let resource = 0; resource < 4; resource++)
      expect(JSON.stringify(resources.content)).toContain(`received:/data/${iteration}/${resource}`);
  }
  expect(browserVersion()).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  expect(requests.sort()).toEqual(Array.from({ length: 12 }, (_, iteration) =>
    Array.from({ length: 4 }, (_, resource) => `/data/${iteration}/${resource}`)).flat().sort());
  const followup = await client.callTool({ name: 'browser_snapshot', arguments: {} }, { timeout: 5000 });
  expect(followup.isError, JSON.stringify(followup.content)).not.toBe(true);
  expect(JSON.stringify(followup.content)).toContain('Network fixture /page/11');
  process.stdout.write(JSON.stringify({ scenario: 'bounded-network-churn', platform: process.platform, release: os.release(), machine: os.machine(),
    node: process.version, playwrightCore: playwrightCorePackage.version,
    channel, isolated, browserVersion: browserVersion(), navigations: 12, resourceResponses: requests.length }) + '\n');
}, 60000);
