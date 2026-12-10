import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import fc from 'fast-check';
import * as axe from '../../../../src/tools/audits/axe.js';
import { createAxeResult, createHarness, tool, parseParams, resetAuditSiteMocks } from './auditSiteHarness.js';

describe('audit_site session cookie loss', () => {
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
  });

  it('still records cookie loss at a redirect destination rejected by crawl scope', async () => {
    const reachedUrl = 'https://example.com/logout';
    const { response } = createHarness({
      'https://example.com/': ['https://example.com/redirect', 'https://example.com/after'],
    }, {
      redirectMap: { 'https://example.com/redirect': reachedUrl },
      cookiesForUrl: url => url === reachedUrl || url === 'https://example.com/after' ? [] : [{ name: 'sid' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 3, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages[1].status).toBe('error');
    expect(report.sessionLosses).toEqual([{ url: reachedUrl, cookies: ['sid'] }]);
    expect(response.structuredContent()!.sessionLosses).toEqual(report.sessionLosses);
  });

  it('reports each unexpired baseline cookie loss once at the reached route, including after a failed navigation', async () => {
    const cookie = fc.record({ loss: fc.integer({ min: 0, max: 4 }), expired: fc.boolean(), pathScoped: fc.boolean() });
    await fc.assert(fc.asyncProperty(fc.array(cookie, { minLength: 1, maxLength: 8 }), fc.nat(3), async (cookies, failingPage) => {
      writeFileSpy.mockClear();
      const urls = Array.from({ length: 4 }, (_, i) => `https://example.com/app/${i}/`);
      const reached = urls.map(url => url + 'landing');
      const { response } = createHarness({}, {
        redirectMap: Object.fromEntries(urls.map((url, i) => [url, reached[i]])),
        navigationFailsFor: url => url === reached[failingPage],
        cookiesForUrl: url => {
          const step = reached.indexOf(url);
          const current = cookies.flatMap(({ loss, expired, pathScoped }, i) => step < loss ? [{
            name: 'sid' + i, path: pathScoped ? '/app/' : '/', expires: expired ? 1 : -1,
          }] : []);
          // Cookies minted later, including replacements with the same name, are not the original cookie.
          return step === -1 ? current : [...current, { name: 'sid0', domain: 'cdn.example.com' }, { name: 'new-' + step }];
        },
      });
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
      await tool.handle(response.context, tool.schema.inputSchema.parse({ strategy: 'provided', urls, waitAfterNavigationMs: 0 }), response);
      const expected = reached.flatMap((url, step) => {
        const missing = cookies.flatMap((c, i) => !c.expired && c.loss === step ? ['sid' + i] : []);
        return missing.length ? [{ url, cookies: missing }] : [];
      });
      expect(JSON.parse(String(writeFileSpy.mock.calls[0][1])).sessionLosses).toEqual(expected);
      expect(response.structuredContent()).toMatchObject({ sessionLosses: expected });
      for (const loss of expected)
        expect(response.result()).toContain(`WARNING: cookie(s) ${loss.cookies.join(', ')} present when the crawl started disappeared while loading ${loss.url}.`);
    }), {
      examples: [
        [[{ loss: 1, expired: false, pathScoped: false }, { loss: 2, expired: false, pathScoped: true }, { loss: 1, expired: true, pathScoped: false }], 1],
        [[{ loss: 4, expired: false, pathScoped: false }], 0],
      ],
      numRuns: 32,
    });
  });

  it('scopes the cookie baseline to the crawled URLs', async () => {
    const { context, response, cookiesMock } = createHarness({}, {
      cookiesForUrl: () => [{ name: 'sid' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
    }), response);

    expect(cookiesMock).toHaveBeenCalledWith(['https://example.com/dashboard', 'https://example.com/profile']);
  });

  // An aborted navigation never leaves the previous page, so the URL asked for is the
  // only thing identifying the response that cleared the cookie.
  it.each(['previous', 'chrome-error://chromewebdata/', 'about:neterror?e=connectionFailure'])('blames the requested URL when a failed navigation leaves %s', async errorUrl => {
    const { context, response, crawlTab, setCurrentUrl } = createHarness({}, {
      navigationAbortsFor: url => url.endsWith('/failing-logout'),
      cookiesForUrl: () => [{ name: 'sid' }],
    });
    if (errorUrl !== 'previous') {
      const navigate = crawlTab.navigate.getMockImplementation();
      crawlTab.navigate.mockImplementation(async (url: string) => {
        try {
          await navigate(url);
        } catch (error) {
          setCurrentUrl(errorUrl);
          throw error;
        }
      });
    }
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/failing-logout', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/failing-logout', cookies: ['sid'] }]);
  });

  it('still reports a cookie deleted before its expiry passed', async () => {
    // Pin the clock the expiry check reads, an hour before the cookie expires.
    const now = new Date('2026-06-01T12:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const notYetExpired = now.getTime() / 1000 + 3600;
    const { context, response } = createHarness({}, {
      cookiesForUrl: url => url.endsWith('/profile') ? [] : [{ name: 'sid', expires: notYetExpired }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/profile', cookies: ['sid'] }]);
  });

  it('tracks cookies scoped to URLs discovered mid-crawl, not just the start URL', async () => {
    // app_sid is scoped to /app, so the baseline read against the start URL
    // cannot see it; it must join tracking when /app is discovered and its loss
    // on /app/logout must still be reported.
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/app'],
      'https://example.com/app': ['https://example.com/app/logout'],
      'https://example.com/app/logout': [],
    }, {
      cookiesForUrl: url => url.endsWith('/app/logout')
        ? []
        : [{ name: 'app_sid', path: '/app' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      startUrl: 'https://example.com/',
      maxPages: 5,
      maxDepth: 3,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/app/logout', cookies: ['app_sid'] }]);
  });

  it('preserves a discovered trailing slash when scoping cookies', async () => {
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/app/'],
      'https://example.com/app/': ['https://example.com/app/logout'],
      'https://example.com/app/logout': [],
    }, {
      redirectMap: { 'https://example.com/app': 'https://example.com/app/' },
      cookiesForUrl: url => url.endsWith('/app/logout')
        ? []
        : [{ name: 'app_sid', path: '/app/' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));

    await tool.handle(context as any, parseParams({
      startUrl: 'https://example.com/',
      maxPages: 5,
      maxDepth: 3,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/app/logout', cookies: ['app_sid'] }]);
  });

  it('does not report a cookie minted mid-crawl as a lost crawl-start cookie', async () => {
    // `minted` first appears while visiting /, after the crawl-start jar
    // snapshot. The discovered URLs must not adopt it into the baseline, or its
    // disappearance on /gone would be misreported as losing a cookie the
    // caller signed in with.
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/app'],
      'https://example.com/app': ['https://example.com/gone'],
      'https://example.com/gone': [],
    }, {
      cookiesForUrl: url => url === 'about:blank' || url.endsWith('/gone') ? [] : [{ name: 'minted' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, parseParams({
      startUrl: 'https://example.com/',
      maxPages: 5,
      maxDepth: 3,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([]);
  });
});
