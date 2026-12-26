/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { contextFactory } from '@/browser/browserContextFactory';
import { BrowserServerBackend } from '@/browserServerBackend';
import { resolveCLIConfig, type CLIOptions } from '@/config';
import { canLaunchBundledChromium } from '@tests/helpers/chromium';
import { connectInProcessClient, makeTempDir, startHttpServer, useChromiumBrowser } from '@tests/helpers/fixtures';

// Uses the real playwright-core: the unit tests mock its trace viewer, which hid a broken call (#453).
describe.skipIf(!await canLaunchBundledChromium() || !await canLaunchBundledChromium('chromium'))('--save-trace in a real browser', () => {
  const viewer = useChromiumBrowser();

  async function viewerActions(url: string) {
    const page = await viewer.newPage();
    await page.goto(url);
    await page.getByText('Navigate').first().waitFor({ timeout: 10_000 });
    return page.locator('body').innerText();
  }

  it.each([
    { mode: 'isolated', options: () => ({ isolated: true }) },
    { mode: 'persistent', options: (root: string) => ({ userDataDir: path.join(root, 'profile') }) },
    { mode: 'configured tracesDir', options: () => ({ isolated: true }), tracesDir: 'my traces' },
  ])('records a trace that its printed link shows before and after close ($mode)', async ({ options, tracesDir }) => {
    // Characters that break an unencoded link.
    const root = path.join(await makeTempDir('mcp-save-trace-'), 'out & 100% #1');
    await fs.promises.mkdir(root);
    const { origin } = await startHttpServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Traced</title><button>Go</button>'));
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => stderr.mockRestore());

    const config = await resolveCLIConfig({ browser: 'chromium', headless: true, sandbox: false, saveTrace: true, timeoutSettle: 0, outputDir: root, ...options(root) } satisfies CLIOptions);
    if (tracesDir)
      config.browser.launchOptions = { ...config.browser.launchOptions, tracesDir: path.join(root, tracesDir) };
    const { client } = await connectInProcessClient(new BrowserServerBackend(config, contextFactory(config)));
    onTestFinished(async () => { await client.callTool({ name: 'browser_close', arguments: {} }).catch(() => {}); });
    const call = async (name: string, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    };

    await call('browser_navigate', { url: origin });
    const url = stderr.mock.calls.flat().join('\n').match(/Trace viewer listening on (\S+)/)?.[1];
    expect(url).toBeDefined();
    expect(await viewerActions(url!)).toContain('Navigate');

    await call('browser_close');
    const directory = path.join(root, tracesDir ?? (await fs.promises.readdir(root)).find(name => name.startsWith('traces-'))!);
    const traces = (await fs.promises.readdir(directory)).filter(name => name.endsWith('.trace'));
    expect(traces).toHaveLength(1);
    expect(await fs.promises.readFile(path.join(directory, traces[0]), 'utf8')).toContain(origin);
    expect(await viewerActions(url!)).toContain('Navigate');
  });
});
