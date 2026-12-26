import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as axe from '@/tools/audits/axe';
import { createAxeResult } from '@tests/tools/audits/axeFixtures';
import { createHarness, mockCleanScan, tool, parseParams, resetAuditSiteMocks } from '@tests/tools/audits/site/auditSiteHarness';

function recordScannedUrls() {
  const urls: string[] = [];
  vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
    const url = page.url();
    urls.push(url);
    return createAxeResult(url, []);
  });
  return urls;
}

describe('audit_site crawl scope and strategies', () => {
  let writeFileSpy: ReturnType<typeof resetAuditSiteMocks>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
  });

  async function runCrawl(
    links: Record<string, string[]>,
    params: Record<string, unknown>,
    options: Parameters<typeof createHarness>[1] = {},
  ) {
    writeFileSpy.mockClear();
    const harness = createHarness(links, options);
    const scan = mockCleanScan().mockClear();
    await tool.handle(harness.context, parseParams(params), harness.response);
    expect(writeFileSpy).toHaveBeenCalledExactlyOnceWith('/tmp/audit-site.json', expect.any(String), 'utf-8');
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    return { ...harness, scan, report, crawledUrls: report.pages.map((page: { url: string }) => page.url) as string[] };
  }

  it('respects BFS maxPages, maxDepth, skipped batch counts, and link normalization/filtering', async () => {
    const bfs = await runCrawl({
      'https://example.com/': ['https://example.com/one', 'https://example.com/two', 'https://example.com/three'],
      'https://example.com/one': ['https://example.com/one/deep'],
    }, { maxPages: 2, maxDepth: 1 });
    expect(bfs.crawlTab.navigate).toHaveBeenCalledTimes(2);
    expect(bfs.crawledUrls).toHaveLength(2);
    expect(bfs.crawledUrls).not.toContain('https://example.com/one/deep');
    expect(bfs.context.selectTab).toHaveBeenCalledWith(0);

    const root = 'https://example.com/';
    const child = root + 'one';
    const drained = await runCrawl({
      [root]: [root, '/logout', child, '/two', child, 'https://outside.example/'],
      [child]: ['/three', '/four', root],
    }, { maxPages: 2, maxDepth: 2 });
    expect(drained.report.pages).toMatchObject([{ url: root, depth: 0, discoveredFrom: null }, { url: child, depth: 1, discoveredFrom: root }]);
    expect(drained.report.summary.totals).toMatchObject({ queuedUrls: 2, skippedUrls: 8 });

    const normalized = await runCrawl({
      'https://example.com/': ['https://example.com/keep/', 'https://example.com/keep/?utm_source=campaign', 'https://example.com/keep/#fragment', 'https://example.com/logout', 'https://external.example.org/path'],
      'https://example.com/keep/': [],
    }, { maxPages: 5 });
    expect(normalized.context.outputFile).toHaveBeenCalled();
    expect(normalized.crawledUrls).toEqual([root, root + 'keep/']);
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
      mockCleanScan();
      await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'provided', urls, maxPages, waitAfterNavigationMs: 0 }), response);
      const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
      expect(crawlTab.navigate.mock.calls.map(([url]: [string]) => url)).toEqual(expected);
      expect(report.pages.map((p: { url: string }) => p.url)).toEqual(expected);
      expect(report.summary.totals.skippedUrls).toBe(urls.length - expected.length);
    }), { numRuns: 30 });
  });

  it.each([
    { reachedUrl: 'https://outside.example/landing', includeSubdomains: false },
    { reachedUrl: 'https://example.com:9443/landing', includeSubdomains: false },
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
    const scannedUrls = recordScannedUrls();

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 5, maxDepth: 2, includeSubdomains, waitAfterNavigationMs: duringSettling ? 100 : 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/redirect', 'error'],
      ['https://example.com/after', 'scanned'],
    ]);
    expect(report.pages[1].error).toContain('https://example.com/redirect');
    expect(report.pages[1].error).toContain(reachedUrl);
    expect(report.pages[1]).toMatchObject({ summary: null, auditedUrl: null });
    expect(report.summary.totals).toMatchObject({ scannedPages: 2, erroredPages: 1 });
    expect(response.structuredContent()!.totals).toMatchObject({ scannedPages: 2, erroredPages: 1 });
    expect(scannedUrls).toEqual(['https://example.com/', 'https://example.com/after']);
    expect(crawlTab.page.evaluate).toHaveBeenCalledTimes(2);
    expect(crawlTab.navigate).not.toHaveBeenCalledWith('https://example.com/should-not-be-discovered', { waitUntil: 'load' });
    expect(context.tabs()).toHaveLength(1);
    expect(context.selectTab).toHaveBeenLastCalledWith(0);
  });

  it.each([
    { reachedUrl: 'https://example.com/landing', sameOriginOnly: true, includeSubdomains: false },
    { reachedUrl: 'https://sub.example.com/landing', sameOriginOnly: true, includeSubdomains: true },
    { reachedUrl: 'https://example.com:9443/landing', sameOriginOnly: true, includeSubdomains: true },
    { reachedUrl: 'https://outside.example/landing', sameOriginOnly: false, includeSubdomains: false },
  ])('audits an allowed redirect to $reachedUrl', async ({ reachedUrl, sameOriginOnly, includeSubdomains }) => {
    const { response } = createHarness({ [reachedUrl]: ['https://example.com/child'] }, { redirectMap: { 'https://example.com/': reachedUrl } });
    const scannedUrls = recordScannedUrls();

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 2, maxDepth: 1, sameOriginOnly, includeSubdomains, waitAfterNavigationMs: 0 }), response);

    expect(scannedUrls).toEqual([reachedUrl, 'https://example.com/child']);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/child', 'scanned'],
    ]);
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

  it.each<{ name: string; params: Record<string, unknown>; options?: Parameters<typeof createHarness>[1]; error: string }>([
    { name: 'non-http active tab start URL', params: { maxPages: 5 }, options: { startUrl: 'about:blank' }, error: 'Start URL must use http:// or https://' },
    { name: 'invalid excludePathPatterns regex', params: { maxPages: 5, excludePathPatterns: ['(a)\\1'] }, error: 'Invalid regex in excludePathPatterns[0]' },
    { name: 'unknown Axe rule id in withRules', params: { strategy: 'provided', urls: ['https://example.com/', 'https://example.com/pricing'], maxPages: 5, excludePathPatterns: [], ignoreQueryParams: [], withRules: ['image-altt'] }, error: 'Unknown Axe rule id(s) in withRules: image-altt' },
    { name: 'disableRules emptying withRules', params: { strategy: 'provided', urls: ['https://example.com/'], maxPages: 5, excludePathPatterns: [], ignoreQueryParams: [], withRules: ['image-alt'], disableRules: ['image-alt'] }, error: 'disableRules disabled every rule in withRules (image-alt)' },
  ])('rejects invalid crawl configuration before opening tabs: $name', async ({ params, options, error }) => {
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': [] }, options);
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan');
    await expect(tool.handle(context, parseParams(params), response)).rejects.toThrow(error);
    expect(context.newTab).not.toHaveBeenCalled();
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(runAxeScanSpy).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    links: Record<string, string[]>;
    params: Record<string, unknown>;
    options?: Parameters<typeof createHarness>[1];
    check: (res: Awaited<ReturnType<typeof runCrawl>>) => void;
  }>([
    {
      name: 'includes subdomains when includeSubdomains=true',
      links: { 'https://example.com/': ['https://sub.example.com/page', 'https://external.example.org/path'], 'https://sub.example.com/page': [] },
      params: { maxPages: 5, includeSubdomains: true },
      check: ({ crawledUrls }) => {
        expect(crawledUrls).toContain('https://sub.example.com/page');
        expect(crawledUrls).not.toContain('https://external.example.org/path');
      },
    },
    {
      name: 'infers start origin from provided URLs when active tab is not http(s)',
      links: { 'https://example.com/start': [], 'https://example.com/about': [], 'https://other.example.org/offsite': [] },
      params: { strategy: 'provided', urls: ['https://example.com/start', 'https://example.com/about', 'https://other.example.org/offsite'], maxPages: 10, maxDepth: 0 },
      options: { startUrl: 'about:blank' },
      check: ({ crawledUrls, report }) => {
        expect(crawledUrls).toEqual(['https://example.com/start', 'https://example.com/about']);
        expect(report.summary.totals.skippedUrls).toBeGreaterThanOrEqual(1);
      },
    },
    {
      name: 'limits crawl to start URL when maxDepth=0',
      links: { 'https://example.com/': ['https://example.com/a', 'https://example.com/b'], 'https://example.com/a': [] },
      params: { maxPages: 10, maxDepth: 0 },
      check: ({ crawledUrls, crawlTab }) => {
        expect(crawlTab.navigate).toHaveBeenCalledTimes(1);
        expect(crawledUrls).toEqual(['https://example.com/']);
      },
    },
    {
      name: 'enqueues only navigation links in nav strategy',
      links: { 'https://example.com/': ['https://example.com/content-only'], 'https://example.com/content-only': [], 'https://example.com/nav-only': [] },
      params: { strategy: 'nav', maxPages: 10 },
      options: { navLinkMap: { 'https://example.com/': ['https://example.com/nav-only'] } },
      check: ({ crawledUrls }) => {
        expect(crawledUrls).toContain('https://example.com/nav-only');
        expect(crawledUrls).not.toContain('https://example.com/content-only');
      },
    },
    {
      name: 'scans only provided URLs without link discovery',
      links: { 'https://example.com/a': ['https://example.com/discovered'], 'https://example.com/discovered': [] },
      params: { strategy: 'provided', urls: ['https://example.com/a', 'https://example.com/b'], maxPages: 10 },
      check: ({ crawledUrls, crawlTab }) => {
        expect(crawledUrls).toEqual(['https://example.com/a', 'https://example.com/b']);
        expect(crawlTab.page.evaluate.mock.calls.length).toBeGreaterThan(0);
        expect(crawlTab.page.evaluate.mock.calls.every((call: unknown[]) => !call[1])).toBe(true);
      },
    },
    {
      name: 'uses active tab URL as startUrl when omitted',
      links: { 'https://example.com/custom-start': [] },
      params: { maxPages: 10, maxDepth: 0 },
      options: { startUrl: 'https://example.com/custom-start' },
      check: ({ crawlTab }) => expect(crawlTab.navigate).toHaveBeenCalledWith('https://example.com/custom-start', { waitUntil: 'load' }),
    },
    {
      name: 'applies waitAfterNavigationMs before each scan',
      links: { 'https://example.com/': ['https://example.com/next'], 'https://example.com/next': [] },
      params: { maxPages: 10, maxDepth: 1, waitAfterNavigationMs: 3000 },
      check: ({ crawlTab, scan }) => {
        expect(crawlTab.navigate).toHaveBeenCalledTimes(2);
        expect(crawlTab.waitForTimeout).toHaveBeenCalledTimes(2);
        expect(scan).toHaveBeenCalledTimes(2);
        for (const index of [0, 1]) {
          expect(crawlTab.waitForTimeout).toHaveBeenNthCalledWith(index + 1, 3000);
          const wait = crawlTab.waitForTimeout.mock.invocationCallOrder[index];
          expect(crawlTab.navigate.mock.invocationCallOrder[index]).toBeLessThan(wait);
          expect(wait).toBeLessThan(scan.mock.invocationCallOrder[index]);
        }
        expect(scan.mock.invocationCallOrder[0]).toBeLessThan(crawlTab.navigate.mock.invocationCallOrder[1]);
      },
    },
    {
      name: 'handles redirect-like cycles without infinite loops',
      links: { 'https://example.com/protected': ['https://example.com/login'], 'https://example.com/login': ['https://example.com/login', 'https://example.com/protected'] },
      params: { startUrl: 'https://example.com/protected', maxPages: 10 },
      options: { redirectMap: { 'https://example.com/protected': 'https://example.com/login' } },
      check: ({ crawlTab, crawledUrls }) => {
        expect(crawlTab.navigate).toHaveBeenCalledTimes(2);
        expect(crawledUrls).toHaveLength(2);
      },
    },
  ])('executes crawl strategy: $name', async ({ links, params, options, check }) => {
    check(await runCrawl(links, params, options));
  });
});
