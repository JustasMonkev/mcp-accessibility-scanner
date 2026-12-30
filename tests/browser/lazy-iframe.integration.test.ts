/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { expect, it, onTestFinished } from 'vitest';
import { BrowserServerBackend } from '@/browserServerBackend';
import { contextFactory } from '@/browser/browserContextFactory';
import { resolveCLIConfig } from '@/config';
import { canLaunchBundledChromium } from '@tests/helpers/chromium';
import { connectInProcessClient, makeTempDir, startHttpServer } from '@tests/helpers/fixtures';

const fixture = `<!doctype html><html lang="en"><title>Lazy</title>
<button onclick="document.title='Clicked'">Go</button><div style="height: 9000px"></div>
<iframe title="Embed" loading="lazy" src="/child"></iframe></html>`;

// playwright#45009: an iframe that has not started loading blocks the whole snapshot in Playwright 1.66.
it.skipIf(!await canLaunchBundledChromium())('keeps page refs usable while a lazy iframe has not loaded', async () => {
  const { origin } = await startHttpServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(fixture));
  const config = await resolveCLIConfig({
    browser: 'chromium', headless: true, isolated: true, sandbox: false, outputDir: await makeTempDir('mcp-lazy-iframe-'),
    defaultTimeout: 3000, timeoutSettle: 0,
  });
  const { client, callText } = await connectInProcessClient(new BrowserServerBackend(config, contextFactory(config)));
  onTestFinished(async () => { await client.callTool({ name: 'browser_close', arguments: {} }).catch(() => {}); });

  const snapshot = await callText('browser_navigate', { url: origin });
  expect(snapshot).toContain('- iframe');
  const ref = snapshot.match(/button "Go" \[ref=([^\]]+)\]/)?.[1];
  expect(ref).toBeDefined();
  expect(await callText('browser_click', { element: 'Go', ref })).toContain('Page Title: Clicked');
});
