import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as representativeUrls from '@/utils/crawl/representativeUrls';
import { startHttpServer } from '@tests/helpers/fixtures';
import { createHarness, mockCleanScan, tool, parseParams, resetAuditSiteMocks } from '@tests/tools/audits/site/auditSiteHarness';

function sitemapIndex(...children: string[]) {
  return `<sitemapindex>${children.map(child => `<sitemap><loc>${child}</loc></sitemap>`).join('')}</sitemapindex>`;
}

function urlset(...pages: string[]) {
  return `<urlset>${pages.map(page => `<url><loc>${page}</loc></url>`).join('')}</urlset>`;
}

describe('audit_site sitemaps and representative pages', () => {
  let writeFileSpy: ReturnType<typeof resetAuditSiteMocks>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
  });

  async function runAudit(
    params: Record<string, unknown>,
    options: Parameters<typeof createHarness>[1] = {},
    linksByUrl: Record<string, string[]> = {},
  ) {
    const harness = createHarness(linksByUrl, options);
    await tool.handle(harness.response.context, tool.schema.inputSchema.parse({ waitAfterNavigationMs: 0, ...params }), harness.response);
    const report = writeFileSpy.mock.lastCall ? JSON.parse(String(writeFileSpy.mock.lastCall[1])) : null;
    return { ...harness, report };
  }

  it('spreads maxPages across sitemap sections with representative page selection', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const blog = Array.from({ length: 6 }, (_, index) => `https://example.com/blog/post-${index}`);
    const listed = [...blog, 'https://example.com/blog/post-0', 'https://example.com/about', 'https://example.com/pricing', 'https://external.example.org/'];
    mockCleanScan();

    const { response, report } = await runAudit(
        { strategy: 'sitemap', sitemapUrl, maxPages: 3, pageSelection: 'representative' },
        { sitemapXmlByUrl: { [sitemapUrl]: urlset(...listed) } },
    );

    expect(report.pages.map((page: { url: string }) => page.url)).toEqual([
      'https://example.com/blog/post-0',
      'https://example.com/about',
      'https://example.com/pricing',
    ]);
    expect(report.representativeSelection).toEqual({ candidates: 8, selected: 3, complete: true });
    expect(report.metadata.options.pageSelection).toBe('representative');
    expect(report.summary.totals.skippedUrls).toBe(7);
    expect(response.structuredContent()).toMatchObject({ representativeSelection: { candidates: 8, selected: 3 } });
    expect(response.result()).toContain('Representative selection: queued 3 of 8 listed URLs');
  });

  it('scans decoded query-key branches, warns on incomplete selection, and keeps listed order in discovery mode', async () => {
    mockCleanScan();
    const queryUrls = [
      'https://example.com/items/10?filter=tag%3Dred',
      'https://example.com/items/20?filter=tag%3Dred',
      'https://example.com/items/30?filter%3Dtag=red',
    ];
    const decoded = await runAudit({ strategy: 'provided', pageSelection: 'representative', urls: queryUrls, maxPages: 2, concurrency: 1 });
    expect(decoded.report.pages.map((p: { url: string }) => p.url)).toEqual([queryUrls[0], queryUrls[2]]);

    const discoveryUrls = ['https://example.com/blog/a', 'https://example.com/blog/b', 'https://example.com/blog/c', 'https://example.com/about'];
    const discovery = await runAudit({ strategy: 'provided', urls: discoveryUrls, maxPages: 2 });
    expect(discovery.report.pages.map((p: { url: string }) => p.url)).toEqual(discoveryUrls.slice(0, 2));
    expect(discovery.report.representativeSelection).toBeNull();
    expect(discovery.response.result()).not.toContain('Representative selection');

    const listed = Array.from({ length: 6 }, (_, index) => `https://example.com/section-${index}/page`);
    const select = vi.spyOn(representativeUrls, 'selectRepresentativeUrls').mockImplementation((urls, k) => ({ urls: urls.slice(0, k), complete: false }));
    const incomplete = await runAudit({ strategy: 'provided', urls: listed, maxPages: 2, pageSelection: 'representative' });
    expect(select).toHaveBeenCalledOnce();
    expect(incomplete.report.pages.map((p: { url: string }) => p.url)).toEqual(listed.slice(0, 2));
    expect(incomplete.report.representativeSelection).toEqual({ candidates: 6, selected: 2, complete: false });
    expect(incomplete.response.structuredContent()).toMatchObject({ representativeSelection: { complete: false } });
    expect(incomplete.response.result()).toContain('WARNING: representative selection exceeded its work budget for 6 listed URLs, so the first 2 in listed order were queued');
    expect(incomplete.response.result()).not.toContain('Representative selection: queued');
  });

  it.each(['links', 'nav'] as const)('rejects representative page selection for the %s strategy', strategy => {
    const parsed = tool.schema.inputSchema.safeParse({ strategy, pageSelection: 'representative' });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual([expect.objectContaining({
      path: ['pageSelection'],
      message: 'pageSelection="representative" requires strategy="sitemap" or strategy="provided"',
    })]);
  });

  it('scans distinct slash templates and keeps their first listing manifest', async () => {
    const base = 'https://example.com/';
    const first = base + 'first.xml';
    const next = base + 'next.xml';
    const urls = ['items/1', 'items/2', 'items//3', 'items/4/'].map(path => base + path);
    mockCleanScan();

    const { report } = await runAudit(
        { strategy: 'sitemap', pageSelection: 'representative', maxPages: 3 },
        { sitemapXmlByUrl: { [base + 'sitemap.xml']: sitemapIndex(first, next), [first]: urlset(urls[0], urls[1], urls[2] + '#first'), [next]: urlset(urls[2] + '#again', urls[3]) } },
    );

    expect(report.pages.map((page: { url: string, discoveredFrom: string }) => [page.url, page.discoveredFrom])).toEqual([
      [urls[0], first], [urls[2], first], [urls[3], next],
    ]);
    expect(report.representativeSelection).toEqual({ candidates: 4, selected: 3, complete: true });
  });

  it.each([
    { pageSelection: 'discovery', maxPages: 5, selected: ['blog/1', 'blog/2', 'blog/3', 'about', 'pricing'] },
    { pageSelection: 'discovery', maxPages: 3, selected: ['blog/1', 'blog/2', 'blog/3'] },
    { pageSelection: 'representative', maxPages: 3, selected: ['blog/1', 'about', 'pricing'] },
  ])('expands overlapping sitemap indexes before $pageSelection selection at maxPages=$maxPages', async ({ pageSelection, maxPages, selected }) => {
    const base = 'https://example.com/';
    mockCleanScan();
    const { fetchMock, crawlTab, report } = await runAudit(
        { strategy: 'sitemap', pageSelection, maxPages },
        {
          sitemapXmlByUrl: {
            [base + 'sitemap.xml']: sitemapIndex('maps/blog.xml', 'maps/alias', 'maps/nested.xml', 'maps/blog.xml#again'),
            [base + 'maps/blog.xml']: urlset(base + 'blog/1', base + 'blog/2', base + 'blog/3'),
            [base + 'maps/nested.xml']: sitemapIndex('../sitemap.xml', 'blog.xml', 'pages.xml'),
            [base + 'maps/pages.xml']: urlset(base + 'blog/2', base + 'about', base + 'pricing'),
          },
          sitemapRedirectMap: { [base + 'maps/alias']: 'blog.xml' },
        },
    );

    const requests = ['sitemap.xml', 'maps/blog.xml', 'maps/alias', 'maps/nested.xml', 'maps/pages.xml'];
    expect(fetchMock.mock.calls).toEqual(requests.map(path => [base + path, expect.objectContaining({ redirect: 'manual', credentials: 'omit' })]));
    const pages = selected.map(path => base + path);
    expect(crawlTab.navigate.mock.calls.map(([url]: [string]) => url)).toEqual(pages);
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual(pages);
    expect(report.pages.map((page: { discoveredFrom: string }) => page.discoveredFrom)).toEqual(selected.map(path => base + (path.startsWith('blog/') ? 'maps/blog.xml' : 'maps/pages.xml')));
    expect(report.summary.totals.skippedUrls).toBe(6 - pages.length);
    expect(report.representativeSelection).toEqual(pageSelection === 'representative' ? { candidates: 5, selected: 3, complete: true } : null);
  });

  it('names the child manifest when its fetch fails before sending headers', async () => {
    const root = 'https://example.com/sitemap.xml';
    const child = 'https://example.com/child.xml';
    const { response, fetchMock } = createHarness({});
    fetchMock.mockResolvedValueOnce(new globalThis.Response(sitemapIndex(child))).mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', sitemapUrl: root }), response))
        .rejects.toThrow(`Cannot read sitemap ${child}: fetch failed`);
  });

  it('selects the same representatives from overlapping child maps as from one flat map', async () => {
    const base = 'https://example.com/';
    const products = Array.from({ length: 12 }, (_, i) => base + 'products/' + (i + 1));
    const help = [products[0] + '?utm_source=child', base + 'help/returns'];
    const root = base + 'sitemap.xml';
    mockCleanScan();
    for (const rootXml of [urlset(...products, ...help), sitemapIndex('products.xml', 'help.xml')]) {
      const { response, crawlTab } = await runAudit(
          { strategy: 'sitemap', pageSelection: 'representative', maxPages: 2 },
          { sitemapXmlByUrl: { [root]: rootXml, [base + 'products.xml']: urlset(...products), [base + 'help.xml']: urlset(...help) } },
      );
      expect(crawlTab.navigate.mock.calls.map(([url]: [string]) => url)).toEqual([products[0], base + 'help/returns']);
      expect(response.structuredContent()).toMatchObject({ representativeSelection: { candidates: 13, selected: 2 } });
    }
  });

  it('ignores extension locations, comments and lookalike entries in namespaced sitemaps', async () => {
    const root = 'https://example.com/sitemap.xml';
    const child = 'https://example.com/child?a=1&b=2';
    mockCleanScan();
    const { fetchMock, crawlTab } = await runAudit({ strategy: 'sitemap' }, {
      sitemapXmlByUrl: {
        [root]: `<?xml version="1.0"?><s:sitemapindex xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:e="urn:extension">
          <e:sitemap><s:loc>/not-a-manifest</s:loc></e:sitemap>
          <s:sitemap><e:loc>/wrong</e:loc><s:loc>child?a=1&amp;b=2</s:loc></s:sitemap></s:sitemapindex>`,
        [child]: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="urn:image"><url>
          <image:loc>/asset</image:loc><image:image><loc>/nested</loc></image:image>
          <!-- <loc>/comment</loc> --><loc><![CDATA[https://example.com/real.xml]]></loc></url></urlset>`,
      },
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([root, child]);
    expect(crawlTab.navigate.mock.calls.map(([url]: [string]) => url)).toEqual(['https://example.com/real.xml']);
  });

  it.each([
    { target: 'https://outside.example/map', reason: /crawl scope/ },
    { target: '/signout/map', reason: /crawl scope/ },
    { target: 'https://private.example.com/map', reason: /network policy/ },
    { target: 'https://user:pass@example.com/map', reason: /credentials/ },
    { target: 'file:///tmp/map.xml', reason: /must use http/ },
  ])('validates child $target both as a listed manifest and as a redirect before fetching it', async ({ target, reason }) => {
    const root = 'https://example.com/sitemap.xml';
    const redirect = 'https://example.com/redirect.xml';
    for (const viaRedirect of [false, true]) {
      const { response, fetchMock, crawlTab } = createHarness({}, {
        network: { blockedOrigins: ['private.example.com'] },
        sitemapXmlByUrl: { [root]: sitemapIndex(viaRedirect ? redirect : target) },
        sitemapRedirectMap: { [redirect]: target },
      });
      await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', includeSubdomains: true }), response)).rejects.toThrow(reason);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(viaRedirect ? [root, redirect] : [root]);
      expect(crawlTab.navigate).not.toHaveBeenCalled();
      expect(writeFileSpy).not.toHaveBeenCalled();
    }
  });

  it.each([
    'https://private.example.com:8443/map',
    'https://private.example.com./map',
    'https://private.example.com.:8443/map',
  ])('applies a portless blocklist entry to sitemap child %s outside same-origin scope', async target => {
    const root = 'https://example.com/sitemap.xml';
    const { response, fetchMock, crawlTab } = createHarness({}, {
      network: { blockedOrigins: ['private.example.com'] },
      sitemapXmlByUrl: { [root]: sitemapIndex(target) },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', sameOriginOnly: false }), response)).rejects.toThrow(/network policy/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([root]);
    expect(crawlTab.navigate).not.toHaveBeenCalled();
  });

  it('counts redirects toward the total sitemap request limit, even after finding enough pages', async () => {
    const base = 'https://example.com/';
    const children = Array.from({ length: 63 }, (_, i) => base + i);
    const { response, fetchMock, crawlTab } = createHarness({}, {
      sitemapXmlByUrl: { [base + 'sitemap.xml']: sitemapIndex(...children), ...Object.fromEntries(children.map(child => [child, urlset(base + 'page')])) },
      sitemapRedirectMap: { [children[62]]: '/one-too-many.xml' },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', maxPages: 1 }), response)).rejects.toThrow(/64-request limit/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([base + 'sitemap.xml', ...children]);
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('stops reading a child as soon as the cumulative XML budget is exceeded', async () => {
    const root = 'https://example.com/sitemap.xml';
    const first = urlset('https://example.com/ready').padEnd(6 * 1024 * 1024);
    const cancel = vi.fn();
    let chunksRead = 0;
    const { response, crawlTab } = createHarness({}, {
      sitemapFetch: async input => {
        if (String(input) === root)
          return new globalThis.Response(sitemapIndex('first', 'second'));
        if (String(input).endsWith('/first'))
          return new globalThis.Response(first);
        return new globalThis.Response(new ReadableStream({
          pull(controller) {
            ++chunksRead;
            controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
            if (chunksRead === 10)
              controller.close();
          },
          cancel,
        }, { highWaterMark: 0 }));
      },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', maxPages: 1 }), response)).rejects.toThrow(/cumulative 10 MiB/);
    expect(chunksRead).toBe(4);
    expect(cancel).toHaveBeenCalledOnce();
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it.each([
    { child: undefined, reason: /404/ },
    { child: '<html/>', reason: /urlset or sitemapindex/ },
    { child: '<urlset><url><loc>/incomplete</loc></url>', reason: /unclosed tag/ },
    { child: '<sitemapindex><sitemap/></sitemapindex>', reason: /Missing loc/ },
  ])('fails the whole audit when a later child cannot be read: $reason', async ({ child, reason }) => {
    const base = 'https://example.com/';
    const { response, crawlTab } = createHarness({}, {
      sitemapXmlByUrl: { [base + 'sitemap.xml']: sitemapIndex('first', 'later'), [base + 'first']: urlset(base + 'ready'), [base + 'later']: child ?? '' },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', maxPages: 1 }), response)).rejects.toThrow(reason);
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('preserves trailing-slash URLs and decodes sitemap XML references exactly once', async () => {
    const urls = ['https://example.com/dir/', 'https://example.com/dir', 'https://example.com/search?a=1&b=2', 'https://example.com/amp/&amp;', 'https://example.com/quotes?x=%3C%3E%22%27', 'https://example.com/cdata/&amp;', 'https://example.com/numeric/2'];
    mockCleanScan();
    const { report } = await runAudit(
        { strategy: 'sitemap', maxPages: 10, maxDepth: 0, excludePathPatterns: [], ignoreQueryParams: [] },
        { sitemapXmlByUrl: { 'https://example.com/sitemap.xml': `<urlset>
          <url><loc>https://example.com/dir/</loc></url><url><loc>https://example.com/dir</loc></url>
          <url><loc>https://example.com/search?a=1&amp;b=&#x32;</loc></url>
          <url><loc>https://example.com/amp/&amp;amp;</loc></url>
          <url><loc>https://example.com/quotes?x=&lt;&gt;&quot;&apos;</loc></url>
          <url><loc><![CDATA[https://example.com/cdata/&amp;]]></loc></url><url><loc>https://example.com/numeric/&#50;</loc></url></urlset>` } },
        Object.fromEntries(urls.map(url => [url, []])),
    );
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual(urls);
  });

  it.each([
    { token: '&unknown;', reason: /entity/i, label: 'unknown entity' },
    { token: '&#0;', reason: /entity/i, label: 'null char ref' },
    { token: '&#xD800;', reason: /entity/i, label: 'surrogate char ref' },
    { token: '&#1114112;', reason: /entity/i, label: 'out-of-range char ref' },
    { token: '&'.repeat(4096), reason: /sitemap\.xml/, label: 'repeated entities' },
    { token: '<![CDATA['.repeat(4096), reason: /sitemap\.xml/, label: 'repeated CDATA' },
  ])('rejects malformed sitemap XML token before crawling: $label', async ({ token, reason }) => {
    const { response, crawlTab } = createHarness({}, {
      sitemapXmlByUrl: { 'https://example.com/sitemap.xml': `<urlset><url><loc>https://example.com/${token}</loc></url></urlset>` },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap' }), response)).rejects.toThrow(reason);
    expect(crawlTab.navigate).not.toHaveBeenCalled();
  });

  it('refuses host-side sitemap fetching whenever any incompatible browser setting is present', async () => {
    const settings = ['proxy', 'remote', 'cdp', 'shared', 'switched'] as const;
    await fc.assert(fc.asyncProperty(fc.subarray([...settings], { minLength: 1 }), fc.boolean(), async (enabled, sameOriginOnly) => {
      const { context, response, fetchMock } = createHarness({}, {
        browserProxy: enabled.includes('proxy'),
        remoteEndpoint: enabled.includes('remote') ? 'wss://browser.example.test' : undefined,
        cdpEndpoint: enabled.includes('cdp') ? 'http://127.0.0.1:9222' : undefined,
        browserContextFactory: { sharedContext: enabled.includes('shared'), name: enabled.includes('switched') ? 'vscode' : undefined },
      });
      const params = tool.schema.inputSchema.parse({ strategy: 'sitemap', sameOriginOnly, sitemapUrl: 'https://example.com/sitemap.xml' });
      const message = enabled.every(setting => setting === 'proxy')
        ? /Use the provided URL strategy.*proxy/
        : /remoteEndpoint.*browser_connect.*Use the provided URL strategy/;
      await expect(tool.handle(response.context, params, response)).rejects.toThrow(message);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(context.newTab).not.toHaveBeenCalled();
      expect(writeFileSpy).not.toHaveBeenCalled();
    }), { numRuns: 20, examples: [...settings.map(setting => [[setting], false] as [(typeof settings[number])[], boolean]), [['proxy'], true]] });
  });

  it.each([
    { remoteEndpoint: 'ws://remote.example/browser' },
    { cdpEndpoint: 'https://remote.example:9222' },
  ])('keeps provided URL strategy available with an attached browser: %j', async endpoint => {
    const pageUrl = 'https://example.com/page';
    mockCleanScan();
    const { crawlTab } = await runAudit({ strategy: 'provided', urls: [pageUrl], maxPages: 1, maxDepth: 0 }, endpoint, { [pageUrl]: [] });
    expect(crawlTab.navigate).toHaveBeenCalledWith(pageUrl, { waitUntil: 'load' });
  });

  it.each<{
    name: string;
    params: Record<string, unknown>;
    options: Parameters<typeof createHarness>[1];
    error: RegExp;
    fetchCalls: number;
    noNewTab?: boolean;
  }>([
    {
      name: 'URL outside allowed crawl scope',
      params: { sitemapUrl: 'https://169.254.169.254/latest/sitemap.xml' },
      options: { sitemapXmlByUrl: { 'https://169.254.169.254/latest/sitemap.xml': urlset('https://example.com/one') } },
      error: /outside the allowed crawl scope/,
      fetchCalls: 0,
      noNewTab: true,
    },
    {
      name: 'non-http scheme',
      params: { sitemapUrl: 'file:///etc/sitemap.xml' },
      options: {},
      error: /Sitemap URL must use http/,
      fetchCalls: 0,
    },
    {
      name: 'server network blocklist even with sameOriginOnly=false',
      params: { sitemapUrl: 'https://blocked.example/sitemap.xml', sameOriginOnly: false, excludePathPatterns: [], ignoreQueryParams: [] },
      options: { sitemapXmlByUrl: { 'https://blocked.example/sitemap.xml': '<urlset />' }, network: { blockedOrigins: ['blocked.example'] } },
      error: /blocked|network|policy|origin/i,
      fetchCalls: 0,
      noNewTab: true,
    },
    {
      name: 'redirect to private/blocked origin',
      params: { sitemapUrl: 'https://example.com/sitemap.xml', sameOriginOnly: false, excludePathPatterns: [], ignoreQueryParams: [] },
      options: { sitemapRedirectMap: { 'https://example.com/sitemap.xml': 'https://169.254.169.254/latest/sitemap.xml' }, network: { blockedOrigins: ['169.254.169.254'] } },
      error: /outside|blocked|network|policy|origin/i,
      fetchCalls: 1,
    },
    {
      name: 'redirect chain exceeding 20 hops',
      params: { sitemapUrl: 'https://example.com/sitemap-0.xml', excludePathPatterns: [], ignoreQueryParams: [] },
      options: { sitemapRedirectMap: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`https://example.com/sitemap-${i}.xml`, `https://example.com/sitemap-${i + 1}.xml`])) },
      error: /exceeds 20 redirects/,
      fetchCalls: 21,
    },
    {
      name: 'body larger than 10 MiB',
      params: { sitemapUrl: 'https://example.com/sitemap.xml', excludePathPatterns: [], ignoreQueryParams: [] },
      // Well-formed, so only its size can fail: a runtime that streams the body in small chunks parses the start first.
      options: { sitemapXmlByUrl: { 'https://example.com/sitemap.xml': `<urlset>${' '.repeat(10 * 1024 * 1024)}</urlset>` } },
      error: /10 MiB/,
      fetchCalls: 1,
    },
  ])('rejects disallowed or oversized sitemap: $name', async ({ params, options, error, fetchCalls, noNewTab }) => {
    const { context, response, fetchMock } = createHarness({}, options);
    await expect(tool.handle(context, parseParams({ strategy: 'sitemap', maxPages: 10, maxDepth: 0, ...params }), response)).rejects.toThrow(error);
    expect(fetchMock).toHaveBeenCalledTimes(fetchCalls);
    if (noNewTab)
      expect(context.newTab).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    params: Record<string, unknown>;
    options: Parameters<typeof createHarness>[1];
    links?: Record<string, string[]>;
    expectedUrls: string[];
  }>([
    {
      name: 'subdomain sitemap when includeSubdomains is set',
      params: { sitemapUrl: 'https://blog.example.com/sitemap.xml', includeSubdomains: true },
      options: { sitemapXmlByUrl: { 'https://blog.example.com/sitemap.xml': urlset('https://example.com/one') } },
      links: { 'https://example.com/one': [] },
      expectedUrls: ['https://blog.example.com/sitemap.xml'],
    },
    {
      name: 'server allowlist when sameOriginOnly is false',
      params: { sitemapUrl: 'https://allowed.example/sitemap.xml', sameOriginOnly: false, excludePathPatterns: [], ignoreQueryParams: [] },
      options: { sitemapXmlByUrl: { 'https://allowed.example/sitemap.xml': '<urlset />' }, network: { allowedOrigins: ['allowed.example'] } },
      expectedUrls: ['https://allowed.example/sitemap.xml'],
    },
    {
      name: 'approved sitemap redirect',
      params: { sitemapUrl: 'https://example.com/sitemap.xml', excludePathPatterns: [], ignoreQueryParams: [] },
      options: {
        sitemapRedirectMap: { 'https://example.com/sitemap.xml': 'https://example.com/sitemap-redirected.xml' },
        sitemapXmlByUrl: { 'https://example.com/sitemap-redirected.xml': '<urlset />' },
      },
      expectedUrls: ['https://example.com/sitemap.xml', 'https://example.com/sitemap-redirected.xml'],
    },
  ])('permits valid sitemap fetch: $name', async ({ params, options, links, expectedUrls }) => {
    mockCleanScan();
    const { fetchMock } = await runAudit({ strategy: 'sitemap', maxPages: 10, maxDepth: 0, ...params }, options, links);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(expectedUrls);
    expect(fetchMock).toHaveBeenCalledWith(expectedUrls[0], expect.objectContaining({ redirect: 'manual', credentials: 'omit' }));
  });

  it('keeps browser cookies out of an HTTP sitemap request', async () => {
    let receivedCookie: string | undefined;
    let sitemapBody = '<urlset />';
    const { origin } = await startHttpServer((request, response) => {
      receivedCookie = request.headers.cookie;
      response.setHeader('content-type', 'application/xml');
      response.end(sitemapBody);
    });
    const pageUrl = `${origin}/page`;
    const sitemapUrl = `${origin}/sitemap.xml`;
    sitemapBody = urlset(pageUrl);
    const { fetchMock } = await runAudit(
        { startUrl: `${origin}/`, strategy: 'sitemap', sitemapUrl, maxPages: 10, maxDepth: 0, excludePathPatterns: [], ignoreQueryParams: [] },
        { startUrl: `${origin}/`, sitemapFetch: globalThis.fetch, cookiesForUrl: () => [{ name: 'sid' }] },
        { [pageUrl]: [] },
    );

    expect(fetchMock).toHaveBeenCalledWith(sitemapUrl, expect.objectContaining({ credentials: 'omit' }));
    expect(receivedCookie).toBeUndefined();
  });
});
