import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as axe from '@/tools/audits/axe';
import { createViolation, createAxeResult } from '@tests/tools/audits/axeFixtures';
import { createHarness, parseParams, tool } from '@tests/tools/audits/site/auditSiteHarness';

describe('audit_site integration', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (tempDir)
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('writes a real JSON report with scanned pages and summary', async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'audit-site-it-'));
    const reportPath = path.join(tempDir, 'audit-site-report.json');

    const root = 'https://example.com/';
    const { context, response } = createHarness({ [root]: [root + 'about'], [root + 'about']: [] });
    context.outputFile.mockResolvedValue(reportPath);
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
      const label = page.url() === root ? 'Home' : 'About';
      return createAxeResult(page.url(), [createViolation('color-contrast', `<button>${label}</button>`, ['#main'])]);
    });

    await tool.handle(context, parseParams({
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      excludePathPatterns: ['logout|signout'],
      reportFile: 'audit-site-report.json',
    }), response);

    const report = JSON.parse(await fs.promises.readFile(reportPath, 'utf-8'));
    expect(report.metadata.strategy).toBe('links');
    expect(report.pages).toHaveLength(2);
    expect(report.summary.totals.scannedPages).toBe(2);
    expect(report.summary.violations[0].id).toBe('color-contrast');
    expect(report.summary.violations[0].pagesAffected.length).toBe(2);
    expect(response.result()).toContain(reportPath);
  });
});
