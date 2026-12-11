import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as axe from '../../../../src/tools/audits/axe.js';
import { createAxeResult, createHarness, tool, parseParams, resetAuditSiteMocks } from './auditSiteHarness.js';

describe('audit_site crawl scope and strategies', () => {
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
  });

  it('respects BFS maxPages and maxDepth limits', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/one', 'https://example.com/two', 'https://example.com/three'],
      'https://example.com/one': ['https://example.com/one/deep'],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ maxPages: 2, maxDepth: 1 }), response);

    expect(crawlTab.navigate).toHaveBeenCalledTimes(2);
    const reportJson = writeFileSpy.mock.calls[0][1] as string;
    const report = JSON.parse(reportJson);
    expect(report.pages).toHaveLength(2);
    expect(report.pages.some((page: any) => page.url === 'https://example.com/one/deep')).toBe(false);
    expect(context.selectTab).toHaveBeenCalledWith(0);
  });

  it('counts the rest of a full batch and later batches even after the queue drains', async () => {
    const root = 'https://example.com/';
    const child = root + 'one';
    const { context, response } = createHarness({
      [root]: [root, '/logout', child, '/two', child, 'https://outside.example/'],
      [child]: ['/three', '/four', root],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));

    await tool.handle(context, parseParams({ maxPages: 2, maxDepth: 2 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages).toMatchObject([
      { url: root, depth: 0, discoveredFrom: null },
      { url: child, depth: 1, discoveredFrom: root },
    ]);
    expect(report.summary.totals).toMatchObject({ queuedUrls: 2, skippedUrls: 8 });
  });

  it('normalizes and filters internal links and writes report file', async () => {
    const { context, response } = createHarness({
      'https://example.com/': [
        'https://example.com/keep/',
        'https://example.com/keep/?utm_source=campaign',
        'https://example.com/keep/#fragment',
        'https://example.com/logout',
        'https://external.example.org/path',
      ],
      'https://example.com/keep/': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ maxPages: 5 }), response);

    expect(context.outputFile).toHaveBeenCalled();
    expect(writeFileSpy).toHaveBeenCalledWith('/tmp/audit-site.json', expect.any(String), 'utf-8');

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const crawledUrls = report.pages.map((page: any) => page.url);
    expect(crawledUrls.filter((url: string) => url === 'https://example.com/keep/')).toHaveLength(1);
    expect(crawledUrls).not.toContain('https://example.com/logout');
    expect(crawledUrls).not.toContain('https://external.example.org/path');
  });

  it('deduplicates tracking and fragment variants without conflating distinct listed routes', async () => {
    const route = fc.record({
      path: fc.constantFrom('/shop', '/shop/', '/shop//item', '/shop/item', '/shop/%2F'),
      query: fc.constantFrom('a=b%3Dc', 'a%3Db=c', 'id=', 'id=0', 'id=0&id=1', 'id=1&id=0'),
      tracking: fc.stringMatching(/^[a-z]{0,6}$/),
    });
    await fc.assert(fc.asyncProperty(fc.array(route, { minLength: 1, maxLength: 15 }), fc.integer({ min: 1, max: 12 }), async (listed, maxPages) => {
      writeFileSpy.mockClear();
      const base = 'https://example.com';
      const urls = listed.flatMap(({ path, query, tracking }) => [
        `${base}${path}?UTM_Source=${tracking}&${query}#view`, `${base}${path}?${query}`,
      ]);
      const expected = [...new Set(listed.map(({ path, query }) => `${base}${path}?${query}`))].slice(0, maxPages);
      const { response, crawlTab } = createHarness({}, { startUrl: 'about:blank' });
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
      await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'provided', urls, maxPages, waitAfterNavigationMs: 0 }), response);
      const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
      expect(crawlTab.navigate.mock.calls.map(([url]: [string]) => url)).toEqual(expected);
      expect(report.pages.map((p: { url: string }) => p.url)).toEqual(expected);
      expect(report.summary.totals.skippedUrls).toBe(urls.length - expected.length);
    }), { numRuns: 30 });
  });

  it.each([
    { reachedUrl: 'https://outside.example/landing', includeSubdomains: false },
    { reachedUrl: 'https://sub.example.com/landing', includeSubdomains: false },
    { reachedUrl: 'http://sub.example.com/landing', includeSubdomains: true },
    { reachedUrl: 'https://example.com/logout', includeSubdomains: false },
    { reachedUrl: 'https://example.com/landing?signout=1', includeSubdomains: false },
    { reachedUrl: 'about:blank', includeSubdomains: false },
    { reachedUrl: 'https://outside.example/after-settling', includeSubdomains: false, duringSettling: true },
  ])('does not audit or discover links after reaching $reachedUrl outside the crawl scope', async ({ reachedUrl, includeSubdomains, duringSettling }) => {
    const { context, response, crawlTab, setCurrentUrl } = createHarness({
      'https://example.com/': ['https://example.com/redirect', 'https://example.com/after'],
      [reachedUrl]: ['https://example.com/should-not-be-discovered'],
      'https://example.com/after': [],
    }, { redirectMap: duringSettling ? {} : { 'https://example.com/redirect': reachedUrl } });
    if (duringSettling) {
      crawlTab.waitForTimeout.mockImplementation(async () => {
        if (crawlTab.page.url() === 'https://example.com/redirect')
          setCurrentUrl(reachedUrl);
      });
    }
    const scannedUrls: string[] = [];
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
      scannedUrls.push(page.url());
      return createAxeResult(page.url(), []);
    });

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 5, maxDepth: 2, includeSubdomains, waitAfterNavigationMs: duringSettling ? 100 : 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/redirect', 'error'],
      ['https://example.com/after', 'scanned'],
    ]);
    expect(report.pages[1].error).toContain('https://example.com/redirect');
    expect(report.pages[1].error).toContain(reachedUrl);
    expect(report.pages[1].summary).toBeNull();
    expect(report.pages[1].auditedUrl).toBeNull();
    expect(report.summary.totals).toMatchObject({ scannedPages: 2, erroredPages: 1 });
    expect(response.structuredContent()!.totals).toMatchObject({ scannedPages: 2, erroredPages: 1 });
    expect(scannedUrls).toEqual(['https://example.com/', 'https://example.com/after']);
    expect(crawlTab.page.evaluate).toHaveBeenCalledTimes(2);
    expect(crawlTab.navigate).not.toHaveBeenCalledWith('https://example.com/should-not-be-discovered');
    expect(context.tabs()).toHaveLength(1);
    expect(context.selectTab).toHaveBeenLastCalledWith(0);
  });

  it.each([
    { reachedUrl: 'https://example.com/landing', sameOriginOnly: true, includeSubdomains: false },
    { reachedUrl: 'https://sub.example.com/landing', sameOriginOnly: true, includeSubdomains: true },
    { reachedUrl: 'https://outside.example/landing', sameOriginOnly: false, includeSubdomains: false },
  ])('audits an allowed redirect to $reachedUrl', async ({ reachedUrl, sameOriginOnly, includeSubdomains }) => {
    const { response } = createHarness({
      [reachedUrl]: ['https://example.com/child'],
    }, { redirectMap: { 'https://example.com/': reachedUrl } });
    const scannedUrls: string[] = [];
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
      scannedUrls.push(page.url());
      return createAxeResult(page.url(), []);
    });

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 2, maxDepth: 1, sameOriginOnly, includeSubdomains, waitAfterNavigationMs: 0 }), response);

    expect(scannedUrls).toEqual([reachedUrl, 'https://example.com/child']);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/child', 'scanned'],
    ]);
  });

  it('throws a clear error when the active tab URL is not http(s)', async () => {
    const { context, response } = createHarness({}, { startUrl: 'about:blank' });

    await expect(tool.handle(context as any, parseParams({ maxPages: 5 }), response))
        .rejects.toThrow('Start URL must use http:// or https://');
  });

  it('rejects invalid excludePathPatterns', async () => {
    const { context, response } = createHarness({});

    await expect(tool.handle(context as any, parseParams({ maxPages: 5, excludePathPatterns: ['(a)\\1'] }), response))
        .rejects.toThrow('Invalid regex in excludePathPatterns[0]');
  });

  it('rejects an invalid exclusion at its original index before creating a crawl tab', async () => {
    const valid = fc.stringMatching(/^[a-z]{1,12}$/);
    await fc.assert(fc.asyncProperty(fc.array(valid, { maxLength: 5 }), fc.array(valid, { maxLength: 5 }), fc.boolean(), async (before, after, tooLong) => {
      const { context, response } = createHarness({});
      const invalid = tooLong ? 'x'.repeat(201) : '(';
      const params = tool.schema.inputSchema.parse({ strategy: 'links', excludePathPatterns: [...before, invalid, ...after] });
      const attempt = tool.handle(response.context, params, response);
      await expect(attempt).rejects.toThrow(`excludePathPatterns[${before.length}]`);
      await expect(attempt).rejects.toThrow(tooLong ? 'too long' : 'Invalid regex');
      expect(context.newTab).not.toHaveBeenCalled();
      expect(writeFileSpy).not.toHaveBeenCalled();
    }), { numRuns: 16 });
  });

  it('rejects unknown rule ids before crawling anything, instead of erroring every page', async () => {
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': [] });
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan');

    await expect(tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/', 'https://example.com/pricing', 'https://example.com/contact'],
      maxPages: 5,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      withRules: ['image-altt'],
    }), response)).rejects.toThrow('Unknown Axe rule id(s) in withRules: image-altt');

    // The point of the up-front check: no tab opened, no page visited, no
    // report claiming a completed audit.
    expect(context.newTab).not.toHaveBeenCalled();
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(runAxeScanSpy).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('rejects a disableRules set that empties withRules before crawling anything', async () => {
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': [] });

    await expect(tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/'],
      maxPages: 5,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      withRules: ['image-alt'],
      disableRules: ['image-alt'],
    }), response)).rejects.toThrow('disableRules disabled every rule in withRules (image-alt)');

    expect(context.newTab).not.toHaveBeenCalled();
    expect(crawlTab.navigate).not.toHaveBeenCalled();
  });

  it('includes subdomains when sameOriginOnly=true and includeSubdomains=true', async () => {
    const { context, response } = createHarness({
      'https://example.com/': ['https://sub.example.com/page', 'https://external.example.org/path'],
      'https://sub.example.com/page': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ maxPages: 5, includeSubdomains: true }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const crawledUrls = report.pages.map((page: any) => page.url);
    expect(crawledUrls).toContain('https://sub.example.com/page');
    expect(crawledUrls).not.toContain('https://external.example.org/path');
  });

  it('uses provided URLs to infer start origin when active tab URL is not http(s)', async () => {
    const { context, response } = createHarness({
      'https://example.com/start': [],
      'https://example.com/about': [],
      'https://other.example.org/offsite': [],
    }, { startUrl: 'about:blank' });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/start', 'https://example.com/about', 'https://other.example.org/offsite'],
      maxPages: 10,
      maxDepth: 0,
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const crawledUrls = report.pages.map((page: any) => page.url);
    expect(crawledUrls).toEqual(['https://example.com/start', 'https://example.com/about']);
    expect(report.summary.totals.skippedUrls).toBeGreaterThanOrEqual(1);
  });

  it('limits crawl to the start URL when maxDepth is 0', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/a', 'https://example.com/b'],
      'https://example.com/a': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ maxPages: 10, maxDepth: 0 }), response);

    expect(crawlTab.navigate).toHaveBeenCalledTimes(1);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages).toHaveLength(1);
    expect(report.pages[0].url).toBe('https://example.com/');
  });

  it('uses nav strategy to enqueue only navigation links', async () => {
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/content-only'],
      'https://example.com/content-only': [],
      'https://example.com/nav-only': [],
    }, {
      navLinkMap: {
        'https://example.com/': ['https://example.com/nav-only'],
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ strategy: 'nav', maxPages: 10 }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const crawledUrls = report.pages.map((page: any) => page.url);
    expect(crawledUrls).toContain('https://example.com/nav-only');
    expect(crawledUrls).not.toContain('https://example.com/content-only');
  });

  it('scans only provided URLs and does not crawl discovered links', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/a': ['https://example.com/discovered'],
      'https://example.com/discovered': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/a', 'https://example.com/b'],
      maxPages: 10,
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const crawledUrls = report.pages.map((page: any) => page.url);
    expect(crawledUrls).toEqual(['https://example.com/a', 'https://example.com/b']);
    // The page is still read for its title - `every` alone would also pass if
    // that read disappeared - and what must not happen is link discovery, which
    // is what a non-empty selector argument would mean.
    expect(crawlTab.page.evaluate.mock.calls.length).toBeGreaterThan(0);
    expect(crawlTab.page.evaluate.mock.calls.every((call: unknown[]) => !call[1])).toBe(true);
  });

  it('uses active tab URL as startUrl when startUrl is omitted', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/custom-start': [],
    }, {
      startUrl: 'https://example.com/custom-start',
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ maxPages: 10, maxDepth: 0 }), response);

    expect(crawlTab.navigate).toHaveBeenCalledWith('https://example.com/custom-start');
  });

  it('applies waitAfterNavigationMs before each scan', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/next'],
      'https://example.com/next': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ maxPages: 10, maxDepth: 1, waitAfterNavigationMs: 3000 }), response);

    expect(crawlTab.waitForTimeout).toHaveBeenCalledTimes(2);
    expect(crawlTab.waitForTimeout).toHaveBeenNthCalledWith(1, 3000);
    expect(crawlTab.waitForTimeout).toHaveBeenNthCalledWith(2, 3000);
  });

  it('handles redirect-like cycles without infinite loops', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/protected': ['https://example.com/login'],
      'https://example.com/login': ['https://example.com/login', 'https://example.com/protected'],
    }, {
      redirectMap: {
        'https://example.com/protected': 'https://example.com/login',
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({ startUrl: 'https://example.com/protected', maxPages: 10 }), response);

    expect(crawlTab.navigate).toHaveBeenCalledTimes(2);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages).toHaveLength(2);
  });
});
