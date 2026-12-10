import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import fc from 'fast-check';
import { Context } from '../../../../src/browser/context.js';
import { Response } from '../../../../src/response.js';
import * as axe from '../../../../src/tools/audits/axe.js';
import { auditSiteTool, createAxeResult, createViolation, resetAuditSiteMocks } from './auditSiteHarness.js';

// Every crawl tab gets a page of its own, with its own current URL, and
// navigations take as long as `delayFor` says on a fake clock, so pages finish
// out of order. The clock jumps to the next navigation's end whenever the
// crawl is idle, so the order is the same on every run and costs no real time.
function createConcurrentHarness(linkMap: Record<string, string[]>, options: {
  delayFor?: (url: string) => number;
  cookies?: () => { name: string, path?: string }[];
  beforeCookieRead?: (urls?: string[]) => Promise<void>;
  onNavigate?: (url: string) => void | Promise<void>;
  newTabFails?: (opened: number) => boolean;
} = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.setTimerTickMode('nextTimerAsync');
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let navigating = 0;
  let maxNavigating = 0;
  let opened = 0;
  const cookies = vi.fn(async (urls?: string[]) => {
    // Browser requests serialize their URL scope before the asynchronous read.
    const scope = urls && [...urls];
    await options.beforeCookieRead?.(urls);
    return (options.cookies?.() ?? [])
        .map(cookie => ({ domain: 'example.com', path: '/', expires: -1, ...cookie }))
        .filter(cookie => !scope || scope.some(url => {
          const pathname = new URL(url).pathname;
          return pathname === cookie.path
            || pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`);
        }));
  });
  const originalTab: any = { page: { url: () => 'https://example.com/' }, url: () => 'https://example.com/', modalStates: () => [] };
  const tabs: any[] = [originalTab];
  const createTab = () => {
    let currentUrl = 'about:blank';
    const mainFrame = { url: () => currentUrl };
    const page = {
      mainFrame: () => mainFrame,
      addInitScript: vi.fn(async () => ({ dispose: async () => {} })),
      on: vi.fn(),
      off: vi.fn(),
      context: () => ({ cookies }),
      url: () => currentUrl,
      evaluate: vi.fn(async (_callback: unknown, selector?: string) => ({
        title: `Title for ${currentUrl}`,
        links: selector ? linkMap[currentUrl] ?? [] : [],
      })),
    };
    return {
      page,
      url: () => currentUrl,
      navigate: vi.fn(async (url: string) => {
        navigating++;
        maxNavigating = Math.max(maxNavigating, navigating);
        await new Promise(resolve => setTimeout(resolve, options.delayFor?.(url) ?? 0));
        navigating--;
        currentUrl = url;
        await options.onNavigate?.(url);
      }),
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: () => [],
      on: vi.fn(),
      off: vi.fn(),
    };
  };
  const context: any = {
    currentTabOrDie: () => originalTab,
    tabs: () => tabs,
    _tabs: tabs,
    newTab: vi.fn(async () => {
      if (options.newTabFails?.(opened))
        throw new Error('Could not open a tab');
      opened++;
      const tab: any = createTab();
      tab.context = context;
      tabs.push(tab);
      return tab;
    }),
    closeTab: vi.fn(async (index: number) => {
      tabs.splice(index, 1);
      return '';
    }),
    selectTab: vi.fn(async () => undefined),
    closeTabIfOpen: Context.prototype.closeTabIfOpen,
    selectTabIfOpen: Context.prototype.selectTabIfOpen,
    outputFile: vi.fn(async () => '/tmp/audit-site.json'),
    config: { browser: { launchOptions: {}, contextOptions: {} }, network: {} },
  };
  originalTab.context = context;
  const response = new Response(context, 'audit_site', {});
  return { context, response, tabs, originalTab, maxNavigating: () => maxNavigating };
}

describe('audit_site concurrent crawl', () => {
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      const url = page.url();
      const violations = [createViolation('image-alt', `<img src="${new URL(url).pathname}.png">`)];
      if (url.includes('b'))
        violations.push(createViolation('label', '<input id="shared">'));
      return createAxeResult(url, violations, [createViolation('color-contrast', `<p>${url}</p>`)]);
    });
  });

  const site: Record<string, string[]> = {
    'https://example.com/': ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'],
    'https://example.com/a': ['https://example.com/a1', 'https://example.com/a2', 'https://example.com/b'],
    'https://example.com/b': ['https://example.com/b1', 'https://example.com/b2', 'https://example.com/a1'],
    'https://example.com/c': ['https://example.com/c1', 'https://example.com/c2'],
    'https://example.com/a1': ['https://example.com/deep'],
  };
  // Early pages are slow, so later pages finish first and their links would be
  // queued first if discovery followed completion order.
  const delayFor = (url: string) => ({ 'https://example.com/a': 30, 'https://example.com/b': 20, 'https://example.com/c': 1 } as Record<string, number>)[url] ?? 5;

  async function crawl(concurrency: number) {
    writeFileSpy.mockClear();
    const harness = createConcurrentHarness(site, { delayFor });
    await auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
      startUrl: 'https://example.com/', maxPages: 7, maxDepth: 2, waitAfterNavigationMs: 0, concurrency,
    }), harness.response);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    delete report.metadata.startedAt;
    delete report.metadata.finishedAt;
    delete report.metadata.durationMs;
    delete report.metadata.options.concurrency;
    return { report, harness };
  }

  it('scans the same pages and reports the same findings as a one-tab crawl', async () => {
    const sequential = await crawl(1);
    const concurrent = await crawl(4);

    expect(concurrent.report).toEqual(sequential.report);
    expect(concurrent.report.pages.map((page: any) => page.url)).toEqual([
      'https://example.com/',
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/c',
      'https://example.com/a1',
      'https://example.com/a2',
      'https://example.com/b1',
    ]);
    expect(sequential.harness.maxNavigating()).toBe(1);
    expect(concurrent.harness.maxNavigating()).toBeGreaterThan(1);
    expect(concurrent.harness.maxNavigating()).toBeLessThanOrEqual(4);
  });

  it('keeps breadth-first order, budgets and tab ownership under different worker schedules', async () => {
    const links = fc.array(fc.array(fc.nat(7), { maxLength: 6 }), { minLength: 2, maxLength: 8 });
    await fc.assert(fc.asyncProperty(links, fc.integer({ min: 1, max: 8 }), fc.nat(4), fc.integer({ min: 1, max: 5 }),
        async (rows, maxPages, maxDepth, concurrency) => {
          writeFileSpy.mockClear();
          const urls = rows.map((_, i) => `https://example.com/page-${i}/`);
          const graph = rows.map(row => row.map(id => id % rows.length));
          const site = Object.fromEntries(graph.map((row, i) => [urls[i], row.map(id => urls[id])]));
          const harness = createConcurrentHarness(site, { delayFor: url => (urls.length - urls.indexOf(url)) % 3 });
          await auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
            startUrl: urls[0], maxPages, maxDepth, waitAfterNavigationMs: 0, concurrency,
          }), harness.response);

          const queue = [{ id: 0, depth: 0, from: null as string | null }];
          const seen = new Set([0]);
          for (const { id, depth } of queue) {
            if (depth >= maxDepth)
              continue;
            for (const next of graph[id]) {
              if (seen.has(next) || queue.length >= maxPages)
                continue;
              seen.add(next);
              queue.push({ id: next, depth: depth + 1, from: urls[id] });
            }
          }
          const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
          expect(report.pages).toMatchObject(queue.map(({ id, depth, from }) => ({
            url: urls[id], discoveredFrom: from, depth, status: 'scanned',
          })));
          expect(harness.maxNavigating()).toBeLessThanOrEqual(concurrency);
          expect(harness.context.newTab.mock.calls.length).toBeLessThanOrEqual(Math.min(concurrency, queue.length));
          expect(harness.tabs).toEqual([harness.originalTab]);
          expect(harness.context.selectTab).toHaveBeenLastCalledWith(0);
        }), { examples: [[[[1, 2], [3], [0, 1, 4], [], []], 4, 2, 3]], numRuns: 28 });
  });

  it('opens no more tabs than there are pages', async () => {
    const harness = createConcurrentHarness({});
    await auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
      strategy: 'provided', urls: ['https://example.com/a', 'https://example.com/b'], waitAfterNavigationMs: 0, concurrency: 8,
    }), harness.response);

    expect(harness.context.newTab).toHaveBeenCalledTimes(2);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.summary.totals.scannedPages).toBe(2);
    expect(report.metadata.options.concurrency).toBe(8);
  });

  it('names the pages loading at the same time when a session cookie disappears', async () => {
    let signedIn = true;
    const harness = createConcurrentHarness({}, {
      delayFor: url => url.endsWith('/close-account') ? 1 : 20,
      cookies: () => signedIn ? [{ name: 'sid' }] : [],
      onNavigate: url => {
        if (url.endsWith('/close-account'))
          signedIn = false;
      },
    });
    await auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
      strategy: 'provided',
      urls: ['https://example.com/slow', 'https://example.com/close-account'],
      waitAfterNavigationMs: 0,
      concurrency: 2,
    }), harness.response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{
      url: 'https://example.com/close-account',
      cookies: ['sid'],
      concurrentUrls: ['https://example.com/slow'],
    }]);
    expect(harness.response.result()).toContain('disappeared while loading https://example.com/close-account, or one of the pages loading at the same time: https://example.com/slow.');
  });

  it('retains possible cookie-loss culprits while their checks are queued', async () => {
    const urls = ['first', 'second', 'third'].map(path => `https://example.com/${path}`);
    const firstRead = Promise.withResolvers<void>();
    const releaseFirstRead = Promise.withResolvers<void>();
    let started = false;
    let checks = 0;
    const harness = createConcurrentHarness({}, {
      beforeCookieRead: async () => {
        if (started && ++checks === 1) {
          firstRead.resolve();
          await releaseFirstRead.promise;
        }
      },
      // The first read returns the old cookie snapshot. The next sees the loss.
      cookies: () => checks <= 1 ? [{ name: 'sid' }] : [],
      onNavigate: async url => {
        if (url === urls[0]) {
          started = true;
          return;
        }
        await firstRead.promise;
        if (url === urls[2]) {
          // Let both later navigations finish and enqueue their checks first.
          setImmediate(() => releaseFirstRead.resolve());
        }
      },
    });
    await auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
      strategy: 'provided', urls, concurrency: 3, waitAfterNavigationMs: 0,
    }), harness.response);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.sessionLosses).toEqual([{
      url: urls[1], cookies: ['sid'], concurrentUrls: [urls[2]],
    }]);
  });

  it.each([3, 6])('includes every later navigation while a cookie read is pending across %i pages', async count => {
    writeFileSpy.mockClear();
    const urls = Array.from({ length: count }, (_, i) => `https://example.com/branch-${i}`);
    const graph = Object.fromEntries(urls.slice(0, -1).map((url, i) => [url, [urls[i + 1]]]));
    const checkStarted = Promise.withResolvers<void>();
    const cookieRemoved = Promise.withResolvers<void>();
    let rootNavigated = false;
    let delayed = false;
    let signedIn = true;
    const harness = createConcurrentHarness(graph, {
      cookies: () => signedIn ? [{ name: 'sid' }] : [],
      beforeCookieRead: async scope => {
        if (rootNavigated && scope?.includes(urls[0]) && !delayed) {
          delayed = true;
          checkStarted.resolve();
          await cookieRemoved.promise;
        }
      },
      onNavigate: async url => {
        if (url === urls[0])
          rootNavigated = true;
        if (url === urls[1])
          await checkStarted.promise;
        if (url === urls.at(-1)) {
          signedIn = false;
          cookieRemoved.resolve();
        }
      },
    });
    await auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
      startUrl: urls[0], maxPages: count, maxDepth: count - 1, waitAfterNavigationMs: 0, concurrency: count,
    }), harness.response);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.summary.totals.scannedPages).toBe(count);
    expect(report.sessionLosses).toEqual([{ url: urls[0], cookies: ['sid'], concurrentUrls: urls.slice(1) }]);
    expect(harness.response.result()).toContain(`pages loading at the same time: ${urls.slice(1).join(', ')}.`);
  });

  it.each([false, true])('keeps discovered cookies tracked across a pending read (later loss: %s)', async removeCookie => {
    const root = 'https://example.com/';
    const branch = 'https://example.com/branch';
    const app = 'https://example.com/app';
    const logout = 'https://example.com/app/logout';
    const checkStarted = Promise.withResolvers<void>();
    const appNavigated = Promise.withResolvers<void>();
    const earlierChecksFinished = Promise.withResolvers<void>();
    let rootNavigated = false;
    let delayed = false;
    let signedIn = true;
    let scopeAtStart: string[] | undefined;
    let scopeAtEnd: string[] | undefined;
    const harness = createConcurrentHarness({ [root]: [branch], [branch]: [app], [app]: [logout] }, {
      cookies: () => [{ name: 'root_sid' }, ...(signedIn ? [{ name: 'app_sid', path: '/app' }] : [])],
      beforeCookieRead: async urls => {
        if (rootNavigated && urls?.includes(root) && !delayed) {
          delayed = true;
          scopeAtStart = [...urls];
          checkStarted.resolve();
          await appNavigated.promise;
          scopeAtEnd = [...urls];
        }
      },
      onNavigate: async url => {
        if (url === root)
          rootNavigated = true;
        if (url === branch)
          await checkStarted.promise;
        if (url === app)
          appNavigated.resolve();
        if (url === logout) {
          await earlierChecksFinished.promise;
          if (removeCookie)
            signedIn = false;
        }
      },
    });
    vi.spyOn(harness.response, 'reportProgress').mockImplementation(async progress => {
      if (progress.progress === 3)
        earlierChecksFinished.resolve();
    });

    await auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
      startUrl: root, maxPages: 4, maxDepth: 3, waitAfterNavigationMs: 0, concurrency: 3, excludePathPatterns: [],
    }), harness.response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.summary.totals.scannedPages).toBe(4);
    expect(report.sessionLosses).toEqual(removeCookie ? [{ url: logout, cookies: ['app_sid'] }] : []);
    expect(scopeAtStart).toEqual([root, branch]);
    expect(scopeAtEnd).toEqual(scopeAtStart);
    if (removeCookie)
      expect(harness.response.result()).toContain(`WARNING: cookie(s) app_sid present when the crawl started disappeared while loading ${logout}.`);
    else
      expect(harness.response.result()).not.toContain('WARNING: cookie(s)');
  });

  it('fails the crawl and still closes every tab when a worker cannot open its tab', async () => {
    const harness = createConcurrentHarness(site, { delayFor, newTabFails: opened => opened === 1 });

    await expect(auditSiteTool.handle(harness.context, auditSiteTool.schema.inputSchema.parse({
      startUrl: 'https://example.com/', maxPages: 7, waitAfterNavigationMs: 0, concurrency: 2,
    }), harness.response)).rejects.toThrow('Could not open a tab');

    expect(harness.tabs).toEqual([harness.originalTab]);
    expect(harness.context.selectTab).toHaveBeenLastCalledWith(0);
  });
});
