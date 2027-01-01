/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { BrowserServerBackend } from '@/browserServerBackend';
import { contextFactory } from '@/browser/browserContextFactory';
import { resolveCLIConfig } from '@/config';
import { canLaunchBundledChromium } from '@tests/helpers/chromium';
import { connectInProcessClient, makeTempDir, startHttpServer, textOf } from '@tests/helpers/fixtures';

const fixture = `<!doctype html><html lang="en"><title>Map</title><body style="margin:0">
<div id="map" role="application" aria-label="Map" style="width:300px;height:200px;border:10px solid"></div><button id="clues">Clues</button><script>
document.getElementById('map').onclick = event => { document.title = event.isTrusted + ' ' + event.offsetX + ',' + event.offsetY; };
window.redraw = () => { const next = document.createElement('button'); next.textContent = 'Clues, 2 unread'; document.getElementById('clues').replaceWith(next); };
</script></body></html>`;

// Each case is a first step that agents took in real sessions and that used to fail or to return the wrong thing.
describe.skipIf(!await canLaunchBundledChromium())('first steps of an agent', () => {
  let session: Awaited<ReturnType<typeof connectInProcessClient>>;
  let origin: string;

  beforeEach(async () => {
    ({ origin } = await startHttpServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(fixture)));
    const config = await resolveCLIConfig({
      browser: 'chromium', headless: true, isolated: true, sandbox: false, outputDir: await makeTempDir('mcp-first-steps-'), timeoutSettle: 0,
    });
    session = await connectInProcessClient(new BrowserServerBackend(config, contextFactory(config)));
    onTestFinished(async () => { await session.client.callTool({ name: 'browser_close', arguments: {} }).catch(() => {}); });
  });

  it('loads the first page at a size and color scheme set before navigation', async () => {
    await session.callOkText('browser_resize', { width: 390, height: 844 });
    await session.callOkText('browser_emulate_media', { colorScheme: 'dark' });
    await session.callOkText('browser_navigate', { url: origin });
    const seen = await session.callOkText('browser_evaluate', { function: '() => innerWidth + "x" + innerHeight + " " + matchMedia("(prefers-color-scheme: dark)").matches' });
    expect(seen).toContain('390x844 true');
    expect(seen).not.toContain('Page Snapshot');
  });

  it('clicks a point of an element with a real event', async () => {
    const snapshot = await session.callOkText('browser_navigate', { url: origin });
    const ref = snapshot.match(/application "Map" \[ref=([^\]]+)\]/)?.[1];
    const clicked = await session.callOkText('browser_click', { element: 'Map', ref, position: { x: 40, y: 150 } });
    expect(clicked).toContain('Page Title: true 40,150');
    expect(clicked).toMatch(/\.click\(\{\s*position: \{\s*x: 40,\s*y: 150/);
  });

  it('answers a stale ref with the new one', async () => {
    const snapshot = await session.callOkText('browser_navigate', { url: origin });
    const ref = snapshot.match(/button "Clues" \[ref=([^\]]+)\]/)?.[1];
    await session.callOkText('browser_evaluate', { function: '() => redraw()' });
    const failed = await session.client.callTool({ name: 'browser_click', arguments: { element: 'Clues', ref } });
    expect(failed.isError).toBe(true);
    const next = textOf(failed).match(/button "Clues, 2 unread" \[ref=([^\]]+)\]/)?.[1];
    await session.callOkText('browser_click', { element: 'Clues', ref: next });
  });
});
