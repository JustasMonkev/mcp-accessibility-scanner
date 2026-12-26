import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import fc from 'fast-check';
import { createHarness, mockCleanScan, tool, parseParams, resetAuditSiteMocks } from '@tests/tools/audits/site/auditSiteHarness';

describe('audit_site session cookie loss', () => {
  let writeFileSpy: ReturnType<typeof resetAuditSiteMocks>;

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
    mockCleanScan();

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
      mockCleanScan();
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
    const { context, response, cookiesMock, crawlTab } = createHarness({}, {
      cookiesForUrl: () => [{ name: 'sid' }],
    });
    mockCleanScan();

    await tool.handle(context, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
    }), response);

    expect(cookiesMock.mock.calls[0][0]).toBeUndefined();
    expect(cookiesMock).toHaveBeenNthCalledWith(2, ['https://example.com/dashboard', 'https://example.com/profile']);
    expect(cookiesMock.mock.invocationCallOrder[1]).toBeLessThan(crawlTab.navigate.mock.invocationCallOrder[0]);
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
    mockCleanScan();

    await tool.handle(context, parseParams({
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
    const now = new Date('2026-06-01T12:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const notYetExpired = now.getTime() / 1000 + 3600;
    const { context, response } = createHarness({}, {
      cookiesForUrl: url => url.endsWith('/profile') ? [] : [{ name: 'sid', expires: notYetExpired }],
    });
    mockCleanScan();

    await tool.handle(context, parseParams({
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/profile', cookies: ['sid'] }]);
  });

  // The initial URL cannot see app_sid. Discovering its path must start
  // tracking the original cookie, including when the path ends in a slash.
  it.each(['/app', '/app/'])('reports loss of a baseline cookie scoped to a discovered path %s', async path => {
    const root = 'https://example.com';
    const app = root + path;
    const logout = root + '/app/logout';
    const { context, response } = createHarness({
      [root + '/']: [app],
      [app]: [logout],
      [logout]: [],
    }, {
      cookiesForUrl: url => url === logout ? [] : [{ name: 'app_sid', path }],
    });
    mockCleanScan();

    await tool.handle(context, parseParams({
      startUrl: root + '/',
      maxPages: 5,
      maxDepth: 3,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: logout, cookies: ['app_sid'] }]);
  });

  it('does not report a cookie minted mid-crawl as a lost crawl-start cookie', async () => {
    // `minted` first appears while visiting /, after the crawl-start jar
    // snapshot. The discovered URLs must not adopt it into the baseline, or its
    // disappearance on /gone would be misreported as losing a cookie the
    // caller signed in with.
    const root = 'https://example.com/';
    const app = root + 'app';
    const gone = root + 'gone';
    // Keep loss checks active and force a scoped cookie read when /app is discovered.
    const baseline = [{ name: 'sid' }, { name: 'app_sid', path: '/app' }];
    const { context, response, cookiesMock } = createHarness({ [root]: [app], [app]: [gone] }, {
      cookiesForUrl: url => url === root || url === app ? [...baseline, { name: 'minted' }] : baseline,
    });
    mockCleanScan();

    await tool.handle(context, parseParams({
      startUrl: root,
      maxPages: 5,
      maxDepth: 3,
      excludePathPatterns: [],
    }), response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages).toMatchObject([root, app, gone].map(url => ({ url, status: 'scanned' })));
    expect(cookiesMock).toHaveBeenCalledWith([app]);
    expect(report.sessionLosses).toEqual([]);
  });
});
