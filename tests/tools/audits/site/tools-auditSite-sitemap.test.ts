import { createServer } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as axe from '../../../../src/tools/audits/axe.js';
import * as representativeUrls from '../../../../src/utils/crawl/representativeUrls.js';
import { createAxeResult, createHarness, tool, parseParams, resetAuditSiteMocks } from './auditSiteHarness.js';

describe('audit_site sitemaps and representative pages', () => {
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
  });

  it('spreads maxPages across sitemap sections with representative page selection', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const blog = Array.from({ length: 6 }, (_, index) => `https://example.com/blog/post-${index}`);
    const listed = [...blog, 'https://example.com/blog/post-0', 'https://example.com/about', 'https://example.com/pricing', 'https://external.example.org/'];
    const { response } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: `<urlset>${listed.map(url => `<url><loc>${url}</loc></url>`).join('')}</urlset>` },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', sitemapUrl, maxPages: 3, pageSelection: 'representative', waitAfterNavigationMs: 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual([
      'https://example.com/blog/post-0',
      'https://example.com/about',
      'https://example.com/pricing',
    ]);
    expect(report.representativeSelection).toEqual({ candidates: 8, selected: 3, complete: true });
    expect(report.metadata.options.pageSelection).toBe('representative');
    // 5 unselected blog posts, the duplicate listing and the external URL.
    expect(report.summary.totals.skippedUrls).toBe(7);
    expect(response.structuredContent()).toMatchObject({ representativeSelection: { candidates: 8, selected: 3 } });
    expect(response.result()).toContain('Representative selection: queued 3 of 8 listed URLs');
  });

  it('actually scans both decoded query-key branches in a two-page budget', async () => {
    const urls = [
      'https://example.com/items/10?filter=tag%3Dred',
      'https://example.com/items/20?filter=tag%3Dred',
      'https://example.com/items/30?filter%3Dtag=red',
    ];
    const { response } = createHarness({});
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
    await tool.handle(response.context, tool.schema.inputSchema.parse({
      strategy: 'provided', pageSelection: 'representative', urls, maxPages: 2, concurrency: 1,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual([urls[0], urls[2]]);
  });

  it('warns and reports an incomplete representative selection that fell back to listed order', async () => {
    const listed = Array.from({ length: 6 }, (_, index) => `https://example.com/section-${index}/page`);
    const { response } = createHarness({});
    const select = vi.spyOn(representativeUrls, 'selectRepresentativeUrls').mockImplementation((urls, k) => ({ urls: urls.slice(0, k), complete: false }));
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'provided', urls: listed, maxPages: 2, pageSelection: 'representative', waitAfterNavigationMs: 0 }), response);

    expect(select).toHaveBeenCalledOnce();
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual(listed.slice(0, 2));
    expect(report.representativeSelection).toEqual({ candidates: 6, selected: 2, complete: false });
    expect(response.structuredContent()).toMatchObject({ representativeSelection: { complete: false } });
    expect(response.result()).toContain('WARNING: representative selection exceeded its work budget for 6 listed URLs, so the first 2 in listed order were queued');
    expect(response.result()).not.toContain('Representative selection: queued');
  });

  it('keeps listed order and reports no selection in discovery mode', async () => {
    const urls = ['https://example.com/blog/a', 'https://example.com/blog/b', 'https://example.com/blog/c', 'https://example.com/about'];
    const { response } = createHarness({});
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'provided', urls, maxPages: 2, waitAfterNavigationMs: 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual(urls.slice(0, 2));
    expect(report.representativeSelection).toBeNull();
    expect(response.result()).not.toContain('Representative selection');
  });

  it.each(['links', 'nav'] as const)('rejects representative page selection for the %s strategy', strategy => {
    const parsed = tool.schema.inputSchema.safeParse({ strategy, pageSelection: 'representative' });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual([expect.objectContaining({
      path: ['pageSelection'],
      message: 'pageSelection="representative" requires strategy="sitemap" or strategy="provided"',
    })]);
  });

  function sitemapIndex(...children: string[]) {
    return `<sitemapindex>${children.map(child => `<sitemap><loc>${child}</loc></sitemap>`).join('')}</sitemapindex>`;
  }

  function urlset(...pages: string[]) {
    return `<urlset>${pages.map(page => `<url><loc>${page}</loc></url>`).join('')}</urlset>`;
  }

  it('scans distinct slash templates and keeps their first listing manifest', async () => {
    const base = 'https://example.com/';
    const first = base + 'first.xml';
    const next = base + 'next.xml';
    const urls = ['items/1', 'items/2', 'items//3', 'items/4/'].map(path => base + path);
    const { response } = createHarness({}, {
      sitemapXmlByUrl: {
        [base + 'sitemap.xml']: sitemapIndex(first, next),
        [first]: urlset(urls[0], urls[1], urls[2] + '#first'),
        [next]: urlset(urls[2] + '#again', urls[3]),
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
    await tool.handle(response.context, tool.schema.inputSchema.parse({
      strategy: 'sitemap', pageSelection: 'representative', maxPages: 3, waitAfterNavigationMs: 0,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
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
    const { response, fetchMock, crawlTab } = createHarness({}, {
      sitemapXmlByUrl: {
        [base + 'sitemap.xml']: sitemapIndex('maps/blog.xml', 'maps/alias', 'maps/nested.xml', 'maps/blog.xml#again'),
        [base + 'maps/blog.xml']: urlset(base + 'blog/1', base + 'blog/2', base + 'blog/3'),
        [base + 'maps/nested.xml']: sitemapIndex('../sitemap.xml', 'blog.xml', 'pages.xml'),
        [base + 'maps/pages.xml']: urlset(base + 'blog/2', base + 'about', base + 'pricing'),
      },
      sitemapRedirectMap: { [base + 'maps/alias']: 'blog.xml' },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', pageSelection, maxPages, waitAfterNavigationMs: 0 }), response);

    const requests = ['sitemap.xml', 'maps/blog.xml', 'maps/alias', 'maps/nested.xml', 'maps/pages.xml'];
    expect(fetchMock.mock.calls).toEqual(requests.map(path => [base + path, expect.objectContaining({ redirect: 'manual', credentials: 'omit' })]));
    const pages = selected.map(path => base + path);
    expect(crawlTab.navigate.mock.calls.map(([url]: [string]) => url)).toEqual(pages);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual(pages);
    const sources = selected.map(path => base + (path.startsWith('blog/') ? 'maps/blog.xml' : 'maps/pages.xml'));
    expect(report.pages.map((page: { discoveredFrom: string }) => page.discoveredFrom)).toEqual(sources);
    expect(report.summary.totals.skippedUrls).toBe(6 - pages.length);
    expect(report.representativeSelection).toEqual(pageSelection === 'representative' ? { candidates: 5, selected: 3, complete: true } : null);
  });

  it('names the child manifest when its fetch fails before sending headers', async () => {
    const root = 'https://example.com/sitemap.xml';
    const child = 'https://example.com/child.xml';
    const { response, fetchMock } = createHarness({});
    fetchMock.mockResolvedValueOnce(new globalThis.Response(sitemapIndex(child)))
        .mockRejectedValueOnce(new TypeError('fetch failed'));
    const params = tool.schema.inputSchema.parse({ strategy: 'sitemap', sitemapUrl: root });
    await expect(tool.handle(response.context, params, response)).rejects.toThrow(`Cannot read sitemap ${child}: fetch failed`);
  });

  it('selects the same representatives from overlapping child maps as from one flat map', async () => {
    const base = 'https://example.com/';
    const products = Array.from({ length: 12 }, (_, i) => base + 'products/' + (i + 1));
    const help = [products[0] + '?utm_source=child', base + 'help/returns'];
    const root = base + 'sitemap.xml';
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
    for (const rootXml of [urlset(...products, ...help), sitemapIndex('products.xml', 'help.xml')]) {
      const { response, crawlTab } = createHarness({}, {
        sitemapXmlByUrl: { [root]: rootXml, [base + 'products.xml']: urlset(...products), [base + 'help.xml']: urlset(...help) },
      });
      await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', pageSelection: 'representative', maxPages: 2, waitAfterNavigationMs: 0 }), response);
      expect(crawlTab.navigate.mock.calls.map(([url]: [string]) => url)).toEqual([products[0], base + 'help/returns']);
      expect(response.structuredContent()).toMatchObject({ representativeSelection: { candidates: 13, selected: 2 } });
    }
  });

  it('ignores extension locations, comments and lookalike entries in namespaced sitemaps', async () => {
    const root = 'https://example.com/sitemap.xml';
    const child = 'https://example.com/child?a=1&b=2';
    const { response, fetchMock, crawlTab } = createHarness({}, {
      sitemapXmlByUrl: {
        [root]: `<?xml version="1.0"?><s:sitemapindex xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:e="urn:extension">
          <e:sitemap><s:loc>/not-a-manifest</s:loc></e:sitemap>
          <s:sitemap><e:loc>/wrong</e:loc><s:loc>child?a=1&amp;b=2</s:loc></s:sitemap></s:sitemapindex>`,
        [child]: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="urn:image"><url>
          <image:loc>/asset</image:loc><image:image><loc>/nested</loc></image:image>
          <!-- <loc>/comment</loc> --><loc><![CDATA[https://example.com/real.xml]]></loc></url></urlset>`,
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
    await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', waitAfterNavigationMs: 0 }), response);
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
      sitemapXmlByUrl: {
        [base + 'sitemap.xml']: sitemapIndex(...children),
        ...Object.fromEntries(children.map(child => [child, urlset(base + 'page')])),
      },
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
      sitemapXmlByUrl: {
        [base + 'sitemap.xml']: sitemapIndex('first', 'later'),
        [base + 'first']: urlset(base + 'ready'),
        [base + 'later']: child ?? '',
      },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap', maxPages: 1 }), response)).rejects.toThrow(reason);
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('preserves trailing-slash URLs and decodes sitemap XML references exactly once', async () => {
    const urls = ['https://example.com/dir/', 'https://example.com/dir', 'https://example.com/search?a=1&b=2', 'https://example.com/amp/&amp;', 'https://example.com/quotes?x=%3C%3E%22%27', 'https://example.com/cdata/&amp;', 'https://example.com/numeric/2'];
    const { response } = createHarness(Object.fromEntries(urls.map(url => [url, []])), {
      sitemapXmlByUrl: { 'https://example.com/sitemap.xml': `<urlset>
        <url><loc>https://example.com/dir/</loc></url><url><loc>https://example.com/dir</loc></url>
        <url><loc>https://example.com/search?a=1&amp;b=&#x32;</loc></url>
        <url><loc>https://example.com/amp/&amp;amp;</loc></url>
        <url><loc>https://example.com/quotes?x=&lt;&gt;&quot;&apos;</loc></url>
        <url><loc><![CDATA[https://example.com/cdata/&amp;]]></loc></url><url><loc>https://example.com/numeric/&#50;</loc></url></urlset>` },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
    await tool.handle(response.context, tool.schema.inputSchema.parse({
      strategy: 'sitemap', maxPages: 10, maxDepth: 0, excludePathPatterns: [], ignoreQueryParams: [], waitAfterNavigationMs: 0,
    }), response);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { url: string }) => page.url)).toEqual(urls);
  });

  it.each(['&unknown;', '&#0;', '&#xD800;', '&#1114112;'])('rejects invalid sitemap character reference %s before crawling', async entity => {
    const { response, crawlTab } = createHarness({}, {
      sitemapXmlByUrl: { 'https://example.com/sitemap.xml': `<urlset><url><loc>https://example.com/${entity}</loc></url></urlset>` },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap' }), response))
        .rejects.toThrow(/entity/i);
    expect(crawlTab.navigate).not.toHaveBeenCalled();
  });

  it.each([
    { value: '&'.repeat(4096), label: 'entities' },
    { value: '<![CDATA['.repeat(4096), label: 'CDATA' },
  ])('rejects repeated malformed sitemap tokens without crawling: $label', async ({ value }) => {
    const { response, crawlTab } = createHarness({}, {
      sitemapXmlByUrl: { 'https://example.com/sitemap.xml': `<urlset><url><loc>https://example.com/${value}</loc></url></urlset>` },
    });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'sitemap' }), response))
        .rejects.toThrow(/sitemap\.xml/);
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
    const { context, response, crawlTab } = createHarness({ [pageUrl]: [] }, {
      ...endpoint,
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));

    await tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: [pageUrl],
      maxPages: 1,
      maxDepth: 0,
    }), response);

    expect(crawlTab.navigate).toHaveBeenCalledWith(pageUrl);
  });

  it('rejects a sitemap URL outside the allowed crawl scope before fetching it', async () => {
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: {
        'https://169.254.169.254/latest/sitemap.xml': '<urlset><url><loc>https://example.com/one</loc></url></urlset>',
      },
    });

    await expect(tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl: 'https://169.254.169.254/latest/sitemap.xml',
      maxPages: 10,
      maxDepth: 0,
    }), response)).rejects.toThrow(/outside the allowed crawl scope/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(context.newTab).not.toHaveBeenCalled();
  });

  it('rejects a sitemap URL with a non-http scheme', async () => {
    const { context, response } = createHarness({});

    await expect(tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl: 'file:///etc/sitemap.xml',
      maxPages: 10,
      maxDepth: 0,
    }), response)).rejects.toThrow(/Sitemap URL must use http/);
  });

  it('allows a subdomain sitemap when includeSubdomains is set', async () => {
    const { context, response, fetchMock } = createHarness({
      'https://example.com/one': [],
    }, {
      sitemapXmlByUrl: {
        'https://blog.example.com/sitemap.xml': '<urlset><url><loc>https://example.com/one</loc></url></urlset>',
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl: 'https://blog.example.com/sitemap.xml',
      maxPages: 10,
      maxDepth: 0,
      includeSubdomains: true,
    }), response);

    expect(fetchMock).toHaveBeenCalledWith('https://blog.example.com/sitemap.xml', expect.objectContaining({ redirect: 'manual', credentials: 'omit' }));
  });

  it('applies the server network blocklist even when the caller disables crawl scoping', async () => {
    const sitemapUrl = 'https://blocked.example/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      network: { blockedOrigins: ['blocked.example'] },
    });

    await expect(tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
    }), response)).rejects.toThrow(/blocked|network|policy|origin/i);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(context.newTab).not.toHaveBeenCalled();
  });

  it('rejects a sitemap redirect to a private or blocked origin before following it', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const redirectTarget = 'https://169.254.169.254/latest/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapRedirectMap: { [sitemapUrl]: redirectTarget },
      network: { blockedOrigins: ['169.254.169.254'] },
    });

    await expect(tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
    }), response)).rejects.toThrow(/outside|blocked|network|policy|origin/i);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses the server allowlist when the caller disables crawl scoping', async () => {
    const sitemapUrl = 'https://allowed.example/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      network: { allowedOrigins: ['allowed.example'] },
    });

    await tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
    }), response);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('follows an approved sitemap redirect', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const redirectTarget = 'https://example.com/sitemap-redirected.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapRedirectMap: { [sitemapUrl]: redirectTarget },
      sitemapXmlByUrl: { [redirectTarget]: '<urlset />' },
    });

    await tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      excludePathPatterns: [],
      ignoreQueryParams: [],
    }), response);

    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([sitemapUrl, redirectTarget]);
  });

  it('stops following a sitemap redirect chain after 20 hops', async () => {
    const sitemapUrl = 'https://example.com/sitemap-0.xml';
    const sitemapRedirectMap: Record<string, string> = {};
    for (let index = 0; index <= 20; index++)
      sitemapRedirectMap[`https://example.com/sitemap-${index}.xml`] = `https://example.com/sitemap-${index + 1}.xml`;
    const { context, response, fetchMock } = createHarness({}, { sitemapRedirectMap });

    await expect(tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      excludePathPatterns: [],
      ignoreQueryParams: [],
    }), response)).rejects.toThrow(/exceeds 20 redirects/);

    expect(fetchMock).toHaveBeenCalledTimes(21);
  });

  it('rejects a sitemap body larger than 10 MiB', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: 'x'.repeat(10 * 1024 * 1024 + 1) },
    });

    await expect(tool.handle(context as any, parseParams({
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      excludePathPatterns: [],
      ignoreQueryParams: [],
    }), response)).rejects.toThrow(/10 MiB/);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps browser cookies out of an HTTP sitemap request', async () => {
    let receivedCookie: string | undefined;
    let sitemapBody = '<urlset />';
    const server = createServer((request, response) => {
      receivedCookie = request.headers.cookie;
      response.setHeader('content-type', 'application/xml');
      response.end(sitemapBody);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Test server did not expose an address.');
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const pageUrl = `${baseUrl}/page`;
      const sitemapUrl = `${baseUrl}/sitemap.xml`;
      sitemapBody = `<urlset><url><loc>${pageUrl}</loc></url></urlset>`;
      const realFetch = globalThis.fetch;
      const { context, response, fetchMock } = createHarness({ [pageUrl]: [] }, {
        startUrl: `${baseUrl}/`,
        sitemapFetch: realFetch,
        cookiesForUrl: () => [{ name: 'sid' }],
      });

      await tool.handle(context as any, parseParams({
        startUrl: `${baseUrl}/`,
        strategy: 'sitemap',
        sitemapUrl,
        maxPages: 10,
        maxDepth: 0,
        excludePathPatterns: [],
        ignoreQueryParams: [],
      }), response);

      expect(fetchMock).toHaveBeenCalledWith(sitemapUrl, expect.objectContaining({ credentials: 'omit' }));
      expect(receivedCookie).toBeUndefined();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
