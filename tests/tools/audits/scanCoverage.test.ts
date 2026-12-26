/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { chromium, type Page } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@/browser/context';
import { Response } from '@/response';
import * as axe from '@/tools/audits/axe';
import matrixTools from '@/tools/audits/scanPageMatrix';
import snapshotTools from '@/tools/page/snapshot';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { toolByName } from '@tests/helpers/tool';
import { createAxeResult } from '@tests/tools/audits/axeFixtures';
import { createHarness, mockCleanScan, parseParams, resetAuditSiteMocks, tool } from '@tests/tools/audits/site/auditSiteHarness';

const root = 'https://example.com/';
const matrix = toolByName(matrixTools, 'scan_page_matrix');
const scan = toolByName(snapshotTools, 'scan_page');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('tracks each partition independently, reporting only cookie names', async () => {
  const write = resetAuditSiteMocks();
  const first = { name: 'sid', partitionKey: 'https://one.test', value: 'private' };
  const second = { ...first, partitionKey: 'https://two.test' };
  const { context, response } = createHarness({ [root]: [root + 'next'] }, {
    cookiesForUrl: url => url === 'about:blank' ? [first, second, { name: 'sid' }] : url === root ? [second, { name: 'sid' }] : [{ name: 'sid' }],
  });
  mockCleanScan();
  await tool.handle(context, parseParams(), response);
  const losses = [{ url: root, cookies: ['sid'] }, { url: root + 'next', cookies: ['sid'] }];
  const report = String(write.mock.calls[0][1]);
  expect(JSON.parse(report).sessionLosses).toEqual(losses);
  expect(response.structuredContent()?.sessionLosses).toEqual(losses);
  expect(report + response.result()).not.toMatch(/private|one\.test|two\.test/);
});

const cookieReads = ['inventory', 'baseline', 'check', 'widen', 'final'];
it.each(cookieReads)('stops rather than misattributing a loss on a failed cookie read: %s', async stage => {
  const write = resetAuditSiteMocks();
  let read = 0;
  const { context, response } = createHarness({ [root]: [root + 'app'] }, {
    cookiesForUrl: () => {
      if (cookieReads[read++] === stage)
        throw new Error('private cookie data');
      return [{ name: 'sid' }, { name: 'scoped', path: '/app' }];
    },
  });
  mockCleanScan();
  await expect(tool.handle(context, parseParams(), response)).rejects.toThrow(new Error('Site audit stopped: could not read browser cookies to monitor session loss.'));
  expect(context.tabs()).toHaveLength(1);
  expect(write).not.toHaveBeenCalled();
});

function scanResponse(page: Page, name: string, waitForTimeout = async () => {}) {
  const tab = Object.assign(new EventEmitter(), { page, modalStates: () => [], waitForTimeout });
  const context = {
    config: {},
    currentTabOrDie: () => tab,
    outputFile: async () => '/tmp/matrix-coverage.json',
    claimPage: () => ({ release: vi.fn(), canceled: new AbortController().signal }),
    holdExclusiveUntil: vi.fn(),
  };
  return new Response(context as unknown as Context, name, {});
}

describe.skipIf(!fs.existsSync(chromium.executablePath()))('browser scan coverage', () => {
  const browser = useChromiumBrowser();

  it('warns only when the effective tag selection is empty and keeps pass and inapplicable counts', async () => {
    const page = await browser.newPage();
    await page.setContent('<img alt="Logo">');
    const response = scanResponse(page, 'scan_page');
    await scan.prepare({ violationsTag: ['wcag22a'] }).run(response.context, response);
    expect(response.result()).toContain('WARNING: Axe ran no rules');
    expect(response.result()).toContain('Passes: 0, Inapplicable: 0');
    const mixed = await axe.runAxeScan(page, { tags: ['wcag22a', 'wcag2a'] });
    expect(mixed.ruleWarning).toBeUndefined();
    expect(mixed.passes).toBeGreaterThan(0);
    expect(mixed.inapplicable).toBeGreaterThan(0);
    const explicit = await axe.runAxeScan(page, { tags: ['wcag22a'], rules: ['image-alt'] });
    expect(explicit.ruleWarning).toBeUndefined();
    expect(explicit.passes).toBe(1);
  });

  it('does not present a clean matrix comparison when the only tagged rule was disabled', async () => {
    const write = resetAuditSiteMocks();
    const response = scanResponse(await browser.newPage(), 'scan_page_matrix');
    await matrix.prepare({
      variants: [{ name: 'baseline' }], waitAfterApplyMs: 0, violationsTag: ['wcag22aa'], disableRules: ['target-size'],
    }).run(response.context, response);
    expect(response.result()).toContain('WARNING: Axe ran no rules');
    expect(response.result()).toContain('n/a (no rules ran)');
    expect(JSON.parse(String(write.mock.calls[0][1])).variants[0].diffFromBaseline).toBeNull();
    expect(response.structuredContent()).toMatchObject({ variants: [{ ruleWarning: expect.stringContaining('no rules'), newViolationIds: null }] });
  });

  it('resolves SVG and HTML links against the document base and flags uncovered pages', async () => {
    const write = resetAuditSiteMocks();
    const page = await browser.newPage();
    await page.setContent(`<base href="${root}docs/"><svg><a href="http://["><text>Invalid</text></a>
      <a href="svg"><text>SVG</text></a></svg><a href="html">HTML</a>`);
    const { crawlTab, context, response } = createHarness({});
    crawlTab.page = page;
    await tool.handle(context, parseParams({ maxDepth: 1, maxPages: 3, violationsTag: ['wcag22a'] }), response);
    const urls = [root, root + 'docs/svg', root + 'docs/html'];
    expect(response.structuredContent()?.pagesWithoutRules).toEqual(urls);
    expect(response.result()).toContain('WARNING: Axe ran no rules');
    expect(JSON.parse(String(write.mock.calls[0][1])).pages).toEqual(urls.map(url => expect.objectContaining({ url, ruleWarning: expect.stringContaining('no rules') })));
  });

  it('preserves the original inline zoom priority, overrides competing styles, and rejects ineffective zoom', async () => {
    resetAuditSiteMocks();
    const page = await browser.newPage();
    await page.setContent('<html style="zoom:125% !important"><style>html {zoom: 75% !important}</style></html>');
    const zoom = () => page.evaluate(() => [getComputedStyle(document.documentElement).zoom, document.documentElement.style.getPropertyPriority('zoom')]);
    const measured: string[][] = [];
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async () => {
      measured.push(await zoom());
      return createAxeResult(page.url(), []);
    });
    const response = scanResponse(page, 'scan_page_matrix');
    const zoomed = { name: 'zoomed', zoomPercent: 200 };
    await matrix.prepare({ variants: [{ name: 'baseline' }, zoomed] }).run(response.context, response);
    expect(measured).toEqual([['1.25', 'important'], ['2', 'important']]);
    expect(await zoom()).toEqual(['1.25', 'important']);

    const overridden = scanResponse(page, 'scan_page_matrix', () => page.evaluate(() => { document.documentElement.style.removeProperty('zoom'); }));
    await expect(matrix.prepare({ variants: [zoomed] }).run(overridden.context, overridden)).rejects.toThrow('Could not apply 200% zoom');
    expect(measured).toHaveLength(2);
    expect(await zoom()).toEqual(['1.25', 'important']);
  });
});
