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

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveCLIConfig, resolveConfig } from '@/config';
import { listTools } from '@/programRuntime';
import * as terminal from '@/utils/terminal';
import { makeTempDir } from '@tests/helpers/fixtures';

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('PLAYWRIGHT_MCP_'))
      vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function configFile(settings: unknown): Promise<string> {
  const file = path.join(await makeTempDir(), 'config.json');
  await writeFile(file, JSON.stringify(settings));
  return file;
}

const cdpEndpoint = 'http://localhost:9222';
const cdpLaunch = { command: './app' };

it('rejects CDP launch and attach even when supplied by different layers', async () => {
  const config = await configFile({ browser: { cdpLaunch } });
  await expect(resolveCLIConfig({ config, cdpEndpoint })).rejects.toThrow('CDP launch is not supported with cdpEndpoint');
  vi.stubEnv('PLAYWRIGHT_MCP_CDP_ENDPOINT', cdpEndpoint);
  await expect(resolveCLIConfig({ cdpLaunchCommand: 'app' })).rejects.toThrow('CDP launch is not supported with cdpEndpoint');
  await expect(resolveConfig({ browser: { cdpLaunch, cdpEndpoint } })).rejects.toThrow('CDP launch is not supported with cdpEndpoint');
});

it.each([{ cdpEndpoint }, { cdpLaunch }])('requires a new context for named devices with %o', async browser => {
  const config = await configFile({ browser });
  const device = 'iPhone 15';
  await expect(resolveCLIConfig({ config, device })).rejects.toThrow(/Device emulation.*--isolated/);
  expect((await resolveCLIConfig({ config, device, isolated: true })).browser.contextOptions.isMobile).toBe(true);
});

it('trims padding only on launch commands from the environment', async () => {
  const command = ' /opt/app with spaces/bin/app ';
  const config = await configFile({ browser: { cdpLaunch: { command } } });
  expect((await resolveCLIConfig({ config })).browser.cdpLaunch?.command).toBe(command);
  vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', command);
  expect((await resolveCLIConfig({ config })).browser.cdpLaunch?.command).toBe('/opt/app with spaces/bin/app');
});

it('validates only the winning launch command and preserves its spelling', async () => {
  const config = await configFile({ browser: { cdpLaunch: { command: '', port: 9222 } } });
  await expect(resolveCLIConfig({ config })).rejects.toThrow('browser.cdpLaunch.command');
  await expect(resolveCLIConfig({ cdpLaunchCommand: '   ' })).rejects.toThrow('browser.cdpLaunch.command');
  await expect(resolveCLIConfig({ config: await configFile({ browser: { cdpLaunch: { command: 42 } } }) })).rejects.toThrow('browser.cdpLaunch.command');
  vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', '   ');
  await expect(resolveCLIConfig({})).rejects.toThrow('browser.cdpLaunch.command');
  const command = './app with spaces ';
  expect((await resolveCLIConfig({ config, cdpLaunchCommand: command })).browser.cdpLaunch).toEqual({ command, port: 9222 });
});

it('rejects unknown browser names without falling back or rejecting overridden values', async () => {
  const config = await configFile({ browser: { browserName: 'firefoxx' } });
  await expect(resolveCLIConfig({ config })).rejects.toThrow(/Unknown browser "firefoxx".*firefox/);
  vi.stubEnv('PLAYWRIGHT_MCP_BROWSER', 'msedge-beta');
  expect((await resolveCLIConfig({ config })).browser).toMatchObject({ browserName: 'chromium', launchOptions: { channel: 'msedge-beta' } });
  await expect(resolveCLIConfig({ config, browser: 'chrom' })).rejects.toThrow(/Unknown browser "chrom".*chrome/);
  vi.stubEnv('PLAYWRIGHT_MCP_BROWSER', 'chrom');
  await expect(resolveCLIConfig({})).rejects.toThrow('Unknown browser');
  const { browser } = await resolveCLIConfig({ browser: 'webkit' });
  expect(browser.browserName).toBe('webkit');
  expect(browser.launchOptions.channel).toBeUndefined();
});

it('overrides bypass on the selected proxy without transferring credentials to a replacement', async () => {
  const proxyBypass = 'private.test';
  await expect(resolveCLIConfig({ proxyBypass })).rejects.toThrow('--proxy-bypass requires a proxy server');
  const proxy = { server: 'http://file.test', username: 'file', password: 'pass', bypass: 'file.test' };
  const config = await configFile({ browser: { launchOptions: { proxy } } });
  vi.stubEnv('PLAYWRIGHT_MCP_PROXY_BYPASS', 'env.test');
  expect((await resolveCLIConfig({ config })).browser.launchOptions.proxy).toEqual({ ...proxy, bypass: 'env.test' });
  expect((await resolveCLIConfig({ config, proxyBypass: '' })).browser.launchOptions.proxy).toEqual({ ...proxy, bypass: '' });
  vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', 'http://user:secret@proxy.test');
  expect((await resolveCLIConfig({ config, proxyBypass })).browser.launchOptions.proxy).toEqual({
    server: 'http://proxy.test', username: 'user', password: 'secret', bypass: proxyBypass,
  });
  const proxyServer = 'http://new.test';
  expect((await resolveCLIConfig({ config, proxyServer })).browser.launchOptions.proxy).toEqual({ server: proxyServer });
});

it('explicit false environment flags override file settings but not CLI flags', async () => {
  const contextOptions = { ignoreHTTPSErrors: true, serviceWorkers: 'block' };
  const config = await configFile({ browser: { contextOptions } });
  expect((await resolveCLIConfig({ config })).browser.contextOptions).toMatchObject(contextOptions);
  vi.stubEnv('PLAYWRIGHT_MCP_IGNORE_HTTPS_ERRORS', 'false');
  vi.stubEnv('PLAYWRIGHT_MCP_BLOCK_SERVICE_WORKERS', '0');
  expect((await resolveCLIConfig({ config })).browser.contextOptions).toMatchObject({ ignoreHTTPSErrors: false, serviceWorkers: 'allow' });
  expect((await resolveCLIConfig({ config, ignoreHttpsErrors: true, blockServiceWorkers: true })).browser.contextOptions).toMatchObject(contextOptions);
});

it('validates the final image policy and keeps the auto alias and empty environment semantics', async () => {
  const config = await configFile({ imageResponses: 'omit' });
  await expect(resolveCLIConfig({ config: await configFile({ imageResponses: 'omti' }) })).rejects.toThrow('imageResponses');
  vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', 'omti');
  await expect(resolveCLIConfig({ config })).rejects.toThrow('imageResponses');
  expect((await resolveCLIConfig({ config, imageResponses: 'auto' })).imageResponses).toBe('auto');
  vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', '');
  expect((await resolveCLIConfig({ config })).imageResponses).toBe('omit');
  // @ts-expect-error Commander accepts arbitrary strings for --image-responses.
  await expect(resolveCLIConfig({ config, imageResponses: 'omti' })).rejects.toThrow('--image-responses');
});

it('requires exactly two positive integer viewport dimensions', async () => {
  for (const viewportSize of ['', '800', '800,', ' ,600', '800,600,400', 'Infinity,600', '0,600', '800,-1', '800.5,600'])
    await expect(resolveCLIConfig({ viewportSize })).rejects.toThrow('Invalid viewport size');
  expect((await resolveCLIConfig({ viewportSize: '1280, 720' })).browser.contextOptions.viewport).toEqual({ width: 1280, height: 720 });
});

it.each([
  { options: { connectTool: true }, description: /available methods:.*"default".*"extension"/s },
  { options: { connectTool: true, vscode: true }, description: /VS Code Extension.*programmatic usage only/ },
])('lists the active switch tool once and respects block policy for $options', async ({ options, description }) => {
  const output = vi.spyOn(terminal, 'printToStdout').mockImplementation(() => {});
  const switches = () => output.mock.calls.filter(([line]) => line.startsWith('browser_connect  '));
  await listTools(options);
  expect(switches()).toEqual([[expect.stringMatching(description)]]);
  output.mockClear();
  await listTools({ ...options, blockedTools: ['browser_connect'] });
  expect(switches()).toEqual([]);
});

it('rejects extension mode when VS Code would take precedence', async () => {
  await expect(listTools({ vscode: true, extension: true, closeTabsOnDisconnect: true })).rejects.toThrow('--extension cannot be combined with --vscode');
});
