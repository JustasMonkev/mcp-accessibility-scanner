/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import http from 'node:http';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { BrowserServerBackend } from '../../src/browserServerBackend.js';
import { contextFactory } from '../../src/browser/browserContextFactory.js';
import { resolveCLIConfig } from '../../src/config.js';
import { canLaunchBundledChromium } from '../helpers/chromium.js';
import { connectInProcessClient, makeTempDir } from '../helpers/fixtures.js';

// Whitespace-only aria-labelledby text must fall back to aria-label (playwright#44787, #451).
const fixture = `<!doctype html><html lang="en"><title>Label fallback</title><main>
<button id="hidden-text" aria-labelledby="label1" aria-label="Save" onclick="document.title='Saved'">x</button>
<span id="label1"> <span style="visibility:hidden">hidden</span> </span>
<input id="whitespace" aria-labelledby="label2" aria-label="Email"><span id="label2"> </span>
<button id="real" aria-labelledby="label3" aria-label="Ignored">y</button><span id="label3">Referenced</span>
<button id="content" aria-labelledby="label4">Contents</button><span id="label4"> </span>
<button id="nameless" aria-labelledby="label5"></button><span id="label5"> </span>
</main></html>`;

const requestedBrowser = process.env.MCP_TEST_BROWSER_NAME;
const browser = requestedBrowser || 'chromium';
// 1.66.0 predates the upstream fix, so these tests start running with the next playwright-core upgrade.
const hasFix = createRequire(import.meta.url)('playwright-core/package.json').version !== '1.66.0';
const canRun = hasFix && (!!requestedBrowser || await canLaunchBundledChromium());
const server = http.createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(fixture));
let origin: string;

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function open() {
  const config = await resolveCLIConfig({
    browser, headless: true, isolated: true, sandbox: false, caps: ['verify'], outputDir: await makeTempDir('mcp-label-'),
    defaultTimeout: 3000, timeoutSettle: 0,
  });
  const { client, callText } = await connectInProcessClient(new BrowserServerBackend(config, contextFactory(config)));
  onTestFinished(async () => { await client.callTool({ name: 'browser_close', arguments: {} }).catch(() => {}); });
  const snapshot = await callText('browser_navigate', { url: origin });
  return { client, callText, snapshot };
}

describe.skipIf(!canRun)(`whitespace-only aria-labelledby (${browser})`, () => {
  it('names the controls from aria-label in the snapshot', async () => {
    const { snapshot } = await open();
    expect.soft(snapshot).toMatch(/button "Save" \[ref=/);
    expect.soft(snapshot).toMatch(/textbox "Email" \[ref=/);
  });

  it('keeps names that never needed the aria-label fallback', async () => {
    const { snapshot } = await open();
    expect.soft(snapshot).toMatch(/button "Referenced" \[ref=/);
    expect.soft(snapshot).not.toContain('Ignored');
    expect.soft(snapshot).toMatch(/button "Contents" \[ref=/);
    expect.soft(snapshot).toMatch(/button \[ref=/);
  });

  it('finds the fallback name with browser_find', async () => {
    const { callText } = await open();
    expect.soft(await callText('browser_find', { text: 'Save' })).toMatch(/button "Save"/);
    expect.soft(await callText('browser_find', { text: 'Email' })).toMatch(/textbox "Email"/);
  });

  it('matches the fallback name in browser_verify_element_visible', async () => {
    const { client } = await open();
    for (const [role, accessibleName] of [['button', 'Save'], ['textbox', 'Email']])
      expect.soft((await client.callTool({ name: 'browser_verify_element_visible', arguments: { role, accessibleName } })).isError, `${role} ${accessibleName}`).not.toBe(true);
    for (const [role, accessibleName] of [['button', 'Ignored'], ['button', 'Absent']])
      expect.soft((await client.callTool({ name: 'browser_verify_element_visible', arguments: { role, accessibleName } })).isError, `${role} ${accessibleName}`).toBe(true);
  });

  it('clicks through a ref and reports the code it ran', async () => {
    const { callText, snapshot } = await open();
    const ref = snapshot.match(/button (?:"[^"]*" )?\[ref=([^\]]+)\]/)![1];
    const clicked = await callText('browser_click', { element: 'Save', ref });
    expect.soft(clicked).toContain('Page Title: Saved');
    expect.soft(clicked).toContain(`getByRole('button', { name: 'Save' })`);
  });

  it('reports only the truly nameless button as missing a name', async () => {
    const { client, callText } = await open();
    const audit = await client.callTool({ name: 'audit_screen_reader', arguments: { checkReadingOrder: false } });
    const scan = await callText('scan_page', {});
    expect.soft(audit.structuredContent).toMatchObject({ summary: { countByCheck: { 'missing-accessible-name': 1 } } });
    const { findings } = audit.structuredContent as { findings: { check: string; selector: string }[] };
    expect.soft(findings.filter(finding => finding.check === 'missing-accessible-name').map(finding => finding.selector)).toEqual(['button#nameless']);
    expect.soft(scan).toContain('Violations: 1,');
    expect.soft(scan).toMatch(/Violation rule: button-name[\s\S]*?"#nameless"/);
  });
});
