import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as axe from '@/tools/audits/axe';
import { createViolation, createAxeResult } from '@tests/tools/audits/axeFixtures';
import { createHarness, mockCleanScan, tool, parseParams, resetAuditSiteMocks } from '@tests/tools/audits/site/auditSiteHarness';

describe('audit_site scan results and report', () => {
  let writeFileSpy: ReturnType<typeof resetAuditSiteMocks>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
  });

  const reportParams = (overrides: Record<string, unknown> = {}) =>
    parseParams({ maxPages: 1, maxDepth: 0, excludePathPatterns: [], ignoreQueryParams: [], ...overrides });

  async function runReport(
    links: Record<string, string[]>,
    params: Record<string, unknown> = {},
    options: Parameters<typeof createHarness>[1] = {},
  ) {
    const harness = createHarness(links, options);
    await tool.handle(harness.context, reportParams(params), harness.response);
    const report = JSON.parse(String(writeFileSpy.mock.lastCall![1]));
    return { ...harness, report };
  }

  it('warns about pages with unscanned frames and stays silent when all frames are scanned', async () => {
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => ({
      ...createAxeResult(page.url(), []),
      unscannedFrames: page.url() === 'https://example.com/embedded' ? ['https://widget.example/embed'] : [],
    }));
    const partial = await runReport({ 'https://example.com/': ['https://example.com/embedded'], 'https://example.com/embedded': [] }, { maxPages: 5, maxDepth: 1, sameOriginOnly: false });
    expect(partial.response.result()).toContain('WARNING: Axe could not be installed in frames on 1 page(s)');
    expect(partial.response.result()).toContain('- https://example.com/embedded: https://widget.example/embed');
    expect(partial.report.pages.find((page: any) => page.url === 'https://example.com/embedded').unscannedFrames).toEqual(['https://widget.example/embed']);
    expect(partial.response.structuredContent()!.pagesWithUnscannedFrames).toEqual([{ url: 'https://example.com/embedded', unscannedFrames: ['https://widget.example/embed'] }]);

    mockCleanScan();
    const clean = await runReport({ 'https://example.com/': [] });
    expect(clean.response.result()).not.toContain('could not be installed');
    expect(clean.response.structuredContent()!.pagesWithUnscannedFrames).toEqual([]);
  });

  it('keeps the requested route and the measured document after a redirect', async () => {
    const startUrl = 'https://example.com/';
    const requested = startUrl + 'old-checkout';
    const landing = startUrl + 'checkout';
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page =>
      createAxeResult(page.url(), page.url() === landing ? [createViolation('button-name', '#pay')] : []));

    const { response, report } = await runReport({ [startUrl]: [requested], [landing]: [] }, { maxPages: 2, maxDepth: 1 }, { redirectMap: { [requested]: landing } });
    expect(report.pages).toMatchObject([{ url: startUrl, auditedUrl: startUrl }, { url: requested, auditedUrl: landing }]);
    expect(response.structuredContent()!.topPages).toMatchObject([{ url: requested, auditedUrl: landing, totalViolations: 1 }, { url: startUrl, auditedUrl: startUrl }]);
    expect(report.summary.violations[0].pagesAffected).toEqual([requested]);
  });

  it('passes tags, rule filters and scope selectors through to the axe scan', async () => {
    const runAxeScanSpy = mockCleanScan();
    const { report } = await runReport({ 'https://example.com/': [] }, {
      includeSelectors: ['#main'], excludeSelectors: ['#chat-widget'], withRules: ['image-alt'], disableRules: ['color-contrast'],
    });
    expect(runAxeScanSpy.mock.calls[0][1]).toEqual({
      includeIncomplete: false, tags: ['wcag2aa'], rules: ['image-alt'], disableRules: ['color-contrast'], include: ['#main'], exclude: ['#chat-widget'],
    });
    expect(report.metadata.options.withRules).toEqual(['image-alt']);
    expect(report.metadata.options.disableRules).toEqual(['color-contrast']);
  });

  it.each([
    { ownsBrowser: true, waitAfterNavigationMs: undefined, smartSettle: true },
    { ownsBrowser: true, waitAfterNavigationMs: 250, smartSettle: false },
    { ownsBrowser: false, waitAfterNavigationMs: undefined, smartSettle: false },
  ])('selects the crawl wait for %o', async ({ ownsBrowser, waitAfterNavigationMs, smartSettle }) => {
    mockCleanScan();
    const { crawlTab, report } = await runReport({}, { waitAfterNavigationMs }, { ownsBrowser });
    expect(report.metadata.options).toMatchObject({ waitAfterNavigationMs: 250, smartSettle });
    if (smartSettle) {
      expect(crawlTab.trackPendingWork).toHaveBeenCalledBefore(crawlTab.navigate);
      expect(crawlTab.waitForIdle).toHaveBeenCalledWith(250);
      expect(crawlTab.waitForIdle).toHaveBeenCalledBefore(crawlTab.page.evaluate);
      expect(crawlTab.waitForTimeout).not.toHaveBeenCalled();
    } else {
      expect(crawlTab.trackPendingWork).not.toHaveBeenCalled();
      expect(crawlTab.waitForIdle).not.toHaveBeenCalled();
      expect(crawlTab.waitForTimeout).toHaveBeenCalledWith(250);
    }
  });

  it('records early navigation on every page and does not schedule a zero-length delay', async () => {
    mockCleanScan();
    const root = 'https://example.com/';
    const { crawlTab, report, response } = await runReport({ [root]: [root + 'about'] }, {
      waitUntil: 'domcontentloaded', waitAfterNavigationMs: 0, maxDepth: 1, maxPages: 2,
    }, { ownsBrowser: true });
    expect(crawlTab.navigate.mock.calls).toEqual([root, root + 'about'].map(url => [url, { waitUntil: 'domcontentloaded' }]));
    expect(crawlTab.waitForTimeout).not.toHaveBeenCalled();
    expect(crawlTab.trackPendingWork).not.toHaveBeenCalled();
    expect(crawlTab.waitForIdle).not.toHaveBeenCalled();
    expect(response.result()).toContain('Late content and links may be missing');
    expect(report.metadata.options).toMatchObject({ waitUntil: 'domcontentloaded', waitAfterNavigationMs: 0 });
  });

  it('reports incomplete results per page and aggregated, and drops them when disabled', async () => {
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page =>
      createAxeResult(page.url(), [createViolation('image-alt', '<img>')], [createViolation('color-contrast', '<h1>Hi</h1>', ['h1'])]));

    const included = await runReport({ 'https://example.com/': [] }, { includeIncomplete: true });
    expect(included.report.pages[0].incomplete.map((item: any) => item.id)).toEqual(['color-contrast']);
    expect(included.report.summary.incomplete.map((item: any) => item.id)).toEqual(['color-contrast']);
    expect(included.report.summary.violations.map((item: any) => item.id)).toEqual(['image-alt']);

    const excluded = await runReport({ 'https://example.com/': [] }, { includeIncomplete: false });
    expect(excluded.report.pages[0].incomplete).toEqual([]);
    expect(excluded.report.summary.incomplete).toEqual([]);
  });

  it('keeps crawling through a page whose scan failed', async () => {
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
      if (page.url() === 'https://example.com/gate')
        throw new Error('No elements matched includeSelectors: #main');
      return createAxeResult(page.url(), []);
    });
    const { report } = await runReport(
        { 'https://example.com/': ['https://example.com/gate'], 'https://example.com/gate': ['https://example.com/behind-the-gate'] },
        { maxPages: 5, maxDepth: 2, includeSelectors: ['#main'] },
    );
    const byUrl = new Map<string, any>(report.pages.map((page: any) => [page.url, page]));
    expect(byUrl.get('https://example.com/gate').status).toBe('error');
    expect(byUrl.get('https://example.com/behind-the-gate')).toMatchObject({ status: 'scanned', discoveredFrom: 'https://example.com/gate' });
  });

  it('skips a download without reading or scanning the document it left in the tab', async () => {
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': ['https://example.com/export.csv', 'https://example.com/about'] });
    const navigate = crawlTab.navigate.getMockImplementation();
    crawlTab.navigate.mockImplementation(async (url: string) => url.endsWith('.csv') ? 'download' : navigate(url));
    const scan = vi.spyOn(axe, 'runAxeScan').mockImplementation(async page =>
      createAxeResult(page.url(), [createViolation('image-alt', `<img src="${page.url()}">`)]));

    await tool.handle(context, reportParams({ maxPages: 5, maxDepth: 2 }), response);
    const report = JSON.parse(String(writeFileSpy.mock.lastCall![1]));
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/export.csv', 'skipped'],
      ['https://example.com/about', 'scanned'],
    ]);
    expect(report.pages[1]).toMatchObject({ error: null, title: '', summary: null, violations: [] });
    expect(report.pages[1].skipReason).toContain('download');
    expect(report.summary.totals).toMatchObject({ scannedPages: 2, erroredPages: 0, skippedUrls: 1 });
    expect(report.summary.violations[0].pagesAffected).toEqual(['https://example.com/', 'https://example.com/about']);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(crawlTab.page.evaluate).toHaveBeenCalledTimes(2);
  });

  it('counts distinct normalized HTML across pages before trimming node details', async () => {
    const html = fc.oneof(fc.string({ maxLength: 16 }).map(text => `<p>${text}</p>`),
        fc.constantFrom('<div data-x="ptf94o9axe7"></div>', '<div data-x="it56vl3te8"></div>'));
    await fc.assert(fc.asyncProperty(fc.array(html, { minLength: 1, maxLength: 16 }), fc.integer({ min: 1, max: 4 }), async (nodes, cap) => {
      writeFileSpy.mockClear();
      const urls = ['https://example.com/a', 'https://example.com/b'];
      const { response } = createHarness({});
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
        const entries = nodes.map((content, i) => createViolation('label', page.url() === urls[0] ? content : '  ' + content, ['#node-' + i]).nodes[0]);
        return createAxeResult(page.url(), [{ ...createViolation('label', ''), nodes: entries }]);
      });
      await tool.handle(response.context, tool.schema.inputSchema.parse({
        strategy: 'provided', urls, maxNodesPerViolation: cap, waitAfterNavigationMs: 0,
      }), response);
      const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
      const distinct = new Set(nodes.map(content => content.replace(/\s+/g, ' ').trim()));
      expect(report.summary.violations).toMatchObject([{ pagesAffected: urls, uniqueOccurrences: distinct.size, totalOccurrences: nodes.length * 2 }]);
      for (const page of report.pages)
        expect(page.violations[0].nodes).toHaveLength(Math.min(nodes.length, cap));
    }), { examples: [[['<div data-x="ptf94o9axe7"></div>', '<div data-x="it56vl3te8"></div>'], 1]] });
  });

  it('reports identical pattern grouping regardless of crawl order and flags capped pattern counts', async () => {
    const nodeByPath: Record<string, string> = { '/a': '<p>aa bb cc</p>', '/b': '<p>aa bb dd</p>', '/c': '<p>aa ee dd</p>' };
    const summaries = [];
    for (const order of [['/a', '/b', '/c'], ['/b', '/a', '/c']]) {
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
        const html = nodeByPath[new URL(page.url()).pathname];
        return createAxeResult(page.url(), html ? [createViolation('color-contrast', html, [new URL(page.url()).pathname])] : []);
      });
      const { report } = await runReport({ 'https://example.com/': order.map(path => `https://example.com${path}`) }, { maxPages: 4, maxDepth: 1 });
      expect(report.pages.map((page: { url: string }) => new URL(page.url).pathname)).toEqual(['/', ...order]);
      const { similarPatterns, similarPatternsCapped, sampleNodes } = report.summary.violations[0];
      summaries.push({ similarPatterns, similarPatternsCapped, samples: sampleNodes.map((node: { html: string }) => node.html) });
      writeFileSpy = resetAuditSiteMocks();
    }
    expect(summaries[0]).toEqual(summaries[1]);
    expect(summaries[0]).toMatchObject({ similarPatterns: 2, similarPatternsCapped: false });

    // Samples across distinct similar patterns
    const priceNodes = ['a', 'b', 'c', 'd'].map(id => createViolation('color-contrast', `<span id="price-${id}" class="price">$10</span>`, [`#price-${id}`]).nodes[0]);
    const linkNode = createViolation('color-contrast', '<a href="/plans" class="footer-link">Compare all pricing plans</a>', ['a.footer-link']).nodes[0];
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', [{ ...createViolation('color-contrast', ''), nodes: [...priceNodes, linkNode] }]));
    const sampled = await runReport({ 'https://example.com/': [] });
    expect(sampled.report.summary.violations[0]).toMatchObject({ uniqueOccurrences: 5, similarPatterns: 2, similarPatternsCapped: false });
    expect(sampled.report.summary.violations[0].sampleNodes).toHaveLength(3);
    expect(sampled.report.summary.violations[0].sampleNodes.map((node: { html: string }) => node.html)).toContain(linkNode.html);
    expect(sampled.response.structuredContent()!.topViolations).toEqual([expect.objectContaining({ id: 'color-contrast', similarPatterns: 2, similarPatternsCapped: false })]);
    expect(sampled.response.result()).toContain('- color-contrast (serious): 1 pages, 5 nodes, 2 patterns');

    // Marks pattern counts as partial past 50 distinct patterns
    const tags = Array.from({ length: 51 }, (_, index) => `x-widget-${index}`);
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', [
      { ...createViolation('region', ''), nodes: tags.map(tag => createViolation('region', `<${tag} role="${tag}">${tag}</${tag}>`, [tag]).nodes[0]) },
    ]));
    const capped = await runReport({ 'https://example.com/': [] });
    expect(capped.report.summary.violations[0]).toMatchObject({ uniqueOccurrences: 51, similarPatterns: 50, similarPatternsCapped: true });
    expect(capped.response.result()).toContain('51 nodes, 50 patterns (partial)');
  });

  it('attributes only measured rules to witnesses, including crawls with redirects, downloads and navigation errors', async () => {
    const page = fc.record({
      outcome: fc.constantFrom('scanned', 'error', 'skipped'),
      rules: fc.subarray(['label', 'image-alt', 'link-name', 'document-title']),
      redirect: fc.boolean(),
    });
    await fc.assert(fc.asyncProperty(fc.array(page, { minLength: 1, maxLength: 10 }), async pages => {
      writeFileSpy.mockClear();
      const urls = pages.map((_, i) => `https://example.com/page-${i}/`);
      const reached = urls.map((url, i) => pages[i].redirect ? url + 'landing' : url);
      const { context, response, crawlTab } = createHarness({}, {
        redirectMap: Object.fromEntries(urls.map((url, i) => [url, reached[i]])),
        navigationFailsFor: url => pages[reached.indexOf(url)].outcome === 'error',
      });
      const navigate = crawlTab.navigate.getMockImplementation();
      crawlTab.navigate.mockImplementation(async (url: string) => pages[urls.indexOf(url)].outcome === 'skipped' ? 'download' : navigate(url));
      const scanned: string[] = [];
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async tab => {
        const url = tab.url();
        scanned.push(url);
        return createAxeResult(url, pages[reached.indexOf(url)].rules.map(id => createViolation(id, '<div>')));
      });
      await tool.handle(context, tool.schema.inputSchema.parse({
        strategy: 'provided', urls, maxPages: urls.length, waitAfterNavigationMs: 0,
      }), response);

      const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
      expect(report.pages).toMatchObject(pages.map(({ outcome }, i) => ({
        url: urls[i], auditedUrl: outcome === 'scanned' ? reached[i] : null, status: outcome,
      })));
      expect(scanned).toEqual(reached.filter((_, i) => pages[i].outcome === 'scanned'));
      const witnessed = new Set<string>();
      for (const { url, newRuleIds } of report.summary.violationWitnessPages) {
        const source = pages[urls.indexOf(url)];
        expect(source.outcome).toBe('scanned');
        expect(newRuleIds).not.toHaveLength(0);
        for (const id of newRuleIds) {
          expect(source.rules).toContain(id);
          expect(witnessed.has(id)).toBe(false);
          witnessed.add(id);
        }
      }
      expect(witnessed).toEqual(new Set(pages.filter(p => p.outcome === 'scanned').flatMap(p => p.rules)));
      expect(response.structuredContent()).toMatchObject({ violationWitnessPages: report.summary.violationWitnessPages });
    }), { numRuns: 40 });
  });

  it('reports page witnesses for distinct observed violation rules, not just the busiest pages', async () => {
    const urls = ['/a', '/copy', '/single', '/c', '/clean', '/error'].map(path => `https://example.com${path}`);
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
      const url = page.url();
      const rules = [['image-alt', 'label', 'link-name'], ['image-alt', 'label', 'link-name'], ['button-name'], ['label', 'button-name', 'document-title'], []][urls.indexOf(url)];
      return createAxeResult(url, rules.map(rule => createViolation(rule, '<div>')), [createViolation('contrast-review', '<span>')]);
    });
    const { response, report } = await runReport({}, { strategy: 'provided', urls, concurrency: 1, maxPages: urls.length }, { navigationFailsFor: url => url === urls[5] });
    const witnesses = [{ url: urls[0], newRuleIds: ['image-alt', 'label', 'link-name'] }, { url: urls[3], newRuleIds: ['button-name', 'document-title'] }];
    expect(report.summary.violationWitnessPages).toEqual(witnesses);
    expect(response.structuredContent()).toMatchObject({ violationWitnessPages: witnesses });
  });

  it.each([1, 2, 10])('keeps full deduplicated counts when node details are capped at %i', async maxNodesPerViolation => {
    const imageNodes = ['first', 'second', 'third'].map(id => createViolation('image-alt', `<img id="${id}">`, [`#${id}`]).nodes[0]);
    const contrastNodes = ['light', 'dark'].map(id => createViolation('color-contrast', `<span id="${id}">Text</span>`, [`#${id}`]).nodes[0]);
    const incompleteNodes = ['name', 'email', 'phone'].map(id => createViolation('label', `<input id="${id}">`, [`#${id}`]).nodes[0]);
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', [
      { ...createViolation('image-alt', ''), nodes: [...imageNodes, imageNodes[0]] },
      { ...createViolation('color-contrast', ''), impact: 'moderate', nodes: [...contrastNodes, contrastNodes[0]] },
    ], [
      { ...createViolation('label', ''), nodes: [...incompleteNodes, incompleteNodes[0]] },
    ]));

    const { response, report } = await runReport({ 'https://example.com/': [] }, { maxNodesPerViolation, includeIncomplete: true });
    expect(report.pages[0].summary).toEqual({ totalRules: 2, totalNodes: 5, byImpact: { serious: 3, moderate: 2 }, byRuleId: { 'image-alt': 3, 'color-contrast': 2 } });
    expect(report.pages[0].violations.map((v: axe.AxeViolation) => v.nodes.length)).toEqual([Math.min(maxNodesPerViolation, 3), Math.min(maxNodesPerViolation, 2)]);
    expect(report.pages[0].incomplete[0].nodes).toHaveLength(Math.min(maxNodesPerViolation, 3));
    expect(report.summary.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'image-alt', totalOccurrences: 3, uniqueOccurrences: 3 }),
      expect.objectContaining({ id: 'color-contrast', totalOccurrences: 2, uniqueOccurrences: 2 }),
    ]));
    expect(report.summary.incomplete).toEqual([expect.objectContaining({ id: 'label', totalOccurrences: 3, uniqueOccurrences: 3 })]);
    expect(response.structuredContent()).toMatchObject({
      topPages: [{ url: 'https://example.com/', totalViolations: 2, totalNodes: 5 }],
      topViolations: expect.arrayContaining([expect.objectContaining({ id: 'image-alt', totalOccurrences: 3 }), expect.objectContaining({ id: 'color-contrast', totalOccurrences: 2 })]),
      topIncomplete: [expect.objectContaining({ id: 'label', totalOccurrences: 3 })],
    });
    expect(response.result()).toContain('https://example.com/: 2 violations, 5 nodes');
  });

  it('emits progress notifications during crawl execution', async () => {
    const sendNotification = vi.fn(async () => undefined);
    mockCleanScan();
    await runReport({ 'https://example.com/': ['https://example.com/one'], 'https://example.com/one': [] }, { maxPages: 2, maxDepth: 1 }, {
      requestContext: { _meta: { progressToken: 'progress-site' }, sendNotification, signal: new AbortController().signal },
    });

    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(sendNotification).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: 'notifications/progress', params: expect.objectContaining({ progressToken: 'progress-site', progress: 0, total: 2 }),
    }));
    expect(sendNotification).toHaveBeenLastCalledWith(expect.objectContaining({
      method: 'notifications/progress', params: expect.objectContaining({ progressToken: 'progress-site', progress: 2, total: 2 }),
    }));
  });
});
