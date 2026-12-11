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

import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { BrowserServerBackend } from '../../src/browserServerBackend.js';
import { resolveConfig } from '../../src/config.js';

const fixtureOrigin = 'http://fixture.local';

const homeHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Home</title>
    <style>
      .sr-only {
        position: absolute;
        left: -9999px;
      }
      .sr-only:focus {
        left: 12px;
        top: 12px;
        background: #fff;
        padding: 6px;
      }
      button:focus {
        outline: 2px solid #005fcc;
      }
      #mobile-search { display: none; }
      @media (max-width: 600px) {
        #mobile-search { display: inline-block; }
        #desktop-search { display: none; }
      }
    </style>
  </head>
  <body>
    <a class="sr-only" href="#main">Skip to main content</a>
    <a href="/about">About</a>
    <a href="/directory/">Directory</a>
    <a href="https://example.org/outside">External</a>
    <main id="main">
      <input aria-label="Search" />
      <button type="button">Open menu</button>
      <button id="settings"><span aria-hidden="true">⚙</span></button>
      <button id="desktop-search"><span aria-hidden="true">⌕</span></button>
      <button id="mobile-search"><span aria-hidden="true">⌕</span></button>
    </main>
  </body>
</html>`;

const aboutHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>About</title>
  </head>
  <body>
    <a href="/">Home</a>
    <main><h1>About page</h1></main>
  </body>
</html>`;

async function installFixtureRoutes(browserContext: BrowserContext): Promise<void> {
  await browserContext.route(`${fixtureOrigin}/**`, async route => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.pathname === '/') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: homeHtml,
      });
      return;
    }
    if (requestUrl.pathname === '/directory/' || requestUrl.pathname === '/directory') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: requestUrl.pathname.endsWith('/') ? aboutHtml.replace('</main>', '<img src="missing.png"></main>') : aboutHtml,
      });
      return;
    }
    if (requestUrl.pathname === '/about') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: aboutHtml,
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: 'text/plain; charset=utf-8',
      body: 'Not Found',
    });
  });
}

function extractReportPath(text: string): string {
  const match = text.match(/JSON report:\s*(.+)\s*$/m);
  if (!match?.[1])
    throw new Error(`Could not find report path in tool output:\n${text}`);
  return match[1].trim();
}

function extractResourceLinks(result: { content: Array<{ type: string, uri?: string, name?: string }> }) {
  return result.content.filter(item => item.type === 'resource_link');
}

const hasBundledChromium = fs.existsSync(chromium.executablePath());
async function canLaunchBundledChromium(): Promise<boolean> {
  if (!hasBundledChromium)
    return false;

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: false,
    });
    return true;
  } catch {
    return false;
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

const canRunE2E = await canLaunchBundledChromium();

describe.skipIf(!canRunE2E)('E2E smoke: accessibility tools', () => {
  const launchResources: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (launchResources.length) {
      const close = launchResources.pop();
      if (close)
        await close();
    }
  });

  it('runs tool flow end-to-end against a real browser and local pages', async () => {
    const outputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcp-a11y-e2e-'));
    launchResources.push(async () => {
      await fs.promises.rm(outputDir, { recursive: true, force: true });
    });

    const config = await resolveConfig({
      outputDir,
      browser: {
        browserName: 'chromium',
        isolated: true,
        launchOptions: {
          headless: true,
          chromiumSandbox: false,
        },
        contextOptions: {
          viewport: { width: 1280, height: 800 },
        },
      },
      timeouts: {
        navigationTimeout: 15000,
        defaultTimeout: 10000,
      },
    });

    let browser: Browser | undefined;
    let browserContext: BrowserContext | undefined;

    const backend = new BrowserServerBackend(config, {
      createContext: async () => {
        browser = await chromium.launch({
          headless: true,
          chromiumSandbox: false,
        });
        browserContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await installFixtureRoutes(browserContext);
        return {
          browserContext,
          close: async () => {
            await browserContext?.close();
            await browser?.close();
          },
        };
      },
    });

    launchResources.push(async () => {
      backend.serverClosed();
      await browserContext?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
    });

    await backend.initialize(
      {} as any,
      { name: 'vitest', version: 'e2e-smoke' },
    );

    const tools = await backend.listTools();
    const toolNames = tools.map(tool => tool.name);
    expect(toolNames).toContain('audit_keyboard');
    expect(toolNames).toContain('audit_site');
    expect(toolNames).toContain('scan_page_matrix');

    const navigateResult = await backend.callTool('browser_navigate', { url: `${fixtureOrigin}/` });
    expect(navigateResult.isError).not.toBe(true);

    const keyboardResult = await backend.callTool('audit_keyboard', {
      maxTabs: 12,
      checkSkipLink: true,
      skipLinkMaxTabs: 3,
      activateSkipLink: true,
      checkFocusTrap: true,
      checkFocusVisibility: true,
      checkFocusJumps: true,
      jumpScrollThresholdPx: 600,
      screenshotOnIssue: false,
      maxIssueScreenshots: 2,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 8,
    });
    expect(keyboardResult.isError).not.toBe(true);
    const keyboardText = (keyboardResult.content[0] as any).text as string;
    expect(keyboardText).toContain('Skip link: found');
    const keyboardReportPath = extractReportPath(keyboardText);
    expect(fs.existsSync(keyboardReportPath)).toBe(true);
    expect(keyboardResult.structuredContent).toMatchObject({
      kind: 'audit_keyboard',
      report: {
        path: keyboardReportPath,
      },
      summary: expect.objectContaining({
        skipLinkFound: true,
      }),
    });
    expect(extractResourceLinks(keyboardResult as any)).toEqual([
      expect.objectContaining({
        type: 'resource_link',
        uri: pathToFileURL(keyboardReportPath).toString(),
        name: 'audit-keyboard-report',
      }),
    ]);

    const matrixResult = await backend.callTool('scan_page_matrix', {
      variants: [
        { name: 'baseline' },
        { name: 'mobile', viewport: { width: 390, height: 844 } },
      ],
      withRules: ['button-name'],
      maxNodesPerViolation: 1,
      waitAfterApplyMs: 50,
      reloadBetweenVariants: true,
    });
    expect(matrixResult.isError).not.toBe(true);
    const matrixText = (matrixResult.content[0] as any).text as string;
    const matrixReportPath = extractReportPath(matrixText);
    const matrixReport = JSON.parse(await fs.promises.readFile(matrixReportPath, 'utf-8'));
    expect(matrixReport.variants).toHaveLength(2);
    expect(matrixReport.variants[0].name).toBe('baseline');
    for (const row of matrixReport.variants) {
      expect(row.nodeCountByRuleId).toEqual({ 'button-name': 2 });
      expect(row.violations[0].nodes.map((node: { target: string[] }) => node.target)).toEqual([['#settings']]);
      expect(row.diffFromBaseline.changedCounts).toEqual({});
    }
    expect(matrixReport.variants[1].targetChangesFromBaseline).toEqual({
      'button-name': {
        added: { count: 1, samples: [['#mobile-search']] },
        removed: { count: 1, samples: [['#desktop-search']] },
      },
    });
    expect(matrixResult.structuredContent).toMatchObject({
      kind: 'scan_page_matrix',
      report: {
        path: matrixReportPath,
      },
      baselineVariant: 'baseline',
      variants: [
        expect.objectContaining({ name: 'baseline' }),
        expect.objectContaining({ name: 'mobile', changedRuleIds: [], changedTargetRuleIds: ['button-name'] }),
      ],
    });
    expect(extractResourceLinks(matrixResult as any)).toEqual([
      expect.objectContaining({
        type: 'resource_link',
        uri: pathToFileURL(matrixReportPath).toString(),
        name: 'scan-page-matrix-report',
      }),
    ]);

    const siteResult = await backend.callTool('audit_site', {
      startUrl: `${fixtureOrigin}/`,
      strategy: 'links',
      maxPages: 5,
      maxDepth: 1,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2a', 'wcag2aa'],
      maxNodesPerViolation: 5,
      waitAfterNavigationMs: 50,
    });
    expect(siteResult.isError).not.toBe(true);
    const siteText = (siteResult.content[0] as any).text as string;
    const siteReportPath = extractReportPath(siteText);
    const siteReport = JSON.parse(await fs.promises.readFile(siteReportPath, 'utf-8'));
    expect(siteReport.summary.totals.scannedPages).toBeGreaterThanOrEqual(2);
    expect(siteReport.pages.some((page: any) => page.url.endsWith('/about'))).toBe(true);
    expect(siteReport.pages.some((page: { url: string }) => page.url.endsWith('/directory/'))).toBe(true);
    expect(siteReport.summary.violations.find((violation: { id: string }) => violation.id === 'image-alt').pagesAffected).toEqual([`${fixtureOrigin}/directory/`]);
    expect(siteResult.structuredContent).toMatchObject({
      kind: 'audit_site',
      report: {
        path: siteReportPath,
      },
      totals: expect.objectContaining({
        scannedPages: siteReport.summary.totals.scannedPages,
      }),
    });
    expect(extractResourceLinks(siteResult as any)).toEqual([
      expect.objectContaining({
        type: 'resource_link',
        uri: pathToFileURL(siteReportPath).toString(),
        name: 'audit-site-report',
      }),
    ]);

    // #84: exercise real-page evaluation after the crawler restores the caller's tab.
    const evaluateResult = await backend.callTool('browser_evaluate', { function: '() => document.title' });
    expect(evaluateResult.isError).not.toBe(true);
    expect((evaluateResult.content[0] as any).text).toContain('### Result\n"Home"\n');
  }, 120000);
});
