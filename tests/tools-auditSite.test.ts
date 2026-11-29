import { createServer } from 'node:http';
import fs from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import auditSiteTools from '../src/tools/auditSite.js';
import { Response } from '../src/response.js';
import * as axe from '../src/tools/axe.js';
import * as representativeUrls from '../src/utils/representativeUrls.js';

function createViolation(id: string, html: string, target: string[] = ['#target']) {
  return {
    id,
    impact: 'serious' as const,
    tags: ['wcag2aa'],
    help: `${id} help`,
    helpUrl: `https://example.com/rules/${id}`,
    description: `${id} description`,
    nodes: [
      {
        target,
        html,
        failureSummary: `${id} failure`,
      },
    ],
  };
}

function createAxeResult(url: string, violations: any[], incomplete: any[] = []) {
  return {
    url,
    violations,
    incomplete,
    passes: [],
    inapplicable: [],
    unscannedFrames: [],
  } as any;
}

function createHarness(
  linkMap: Record<string, string[]>,
  options?: {
    startUrl?: string;
    navLinkMap?: Record<string, string[]>;
    redirectMap?: Record<string, string>;
    sitemapXmlByUrl?: Record<string, string>;
    sitemapRedirectMap?: Record<string, string>;
    network?: { allowedOrigins?: string[], blockedOrigins?: string[] };
    sitemapFetch?: typeof globalThis.fetch;
    browserProxy?: boolean;
    remoteEndpoint?: string;
    cdpEndpoint?: string;
    browserContextFactory?: { name?: string; sharedContext?: boolean };
    requestContext?: any;
    cookiesForUrl?: (url: string) => { name: string, domain?: string, path?: string, expires?: number }[];
    navigationFailsFor?: (url: string) => boolean;
    navigationAbortsFor?: (url: string) => boolean;
  }
) {
  const startUrl = options?.startUrl ?? 'https://example.com/';
  let currentUrl = 'about:blank';
  const navLinkMap = options?.navLinkMap ?? {};
  const redirectMap = options?.redirectMap ?? {};

  let abortedNavigationClearedCookies = false;
  // Mirrors context.cookies(urls): only cookies whose path covers one of the
  // asked-for URLs are returned, so path-scoped session cookies stay invisible
  // until a URL below their path is part of the query. Path matching is
  // boundary-aware like the browser's: /app covers /app and /app/x, not
  // /application.
  const cookiesMock = vi.fn(async (urls?: string[]) =>
    (abortedNavigationClearedCookies ? [] : options?.cookiesForUrl?.(currentUrl) ?? [])
        .map(cookie => ({ domain: 'example.com', path: '/', expires: -1, ...cookie }))
        .filter(cookie => !urls || urls.some(url => {
          const pathname = new URL(url).pathname;
          return pathname === cookie.path
            || pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`);
        })));

  // A committed navigation reports its response, navigates the main frame and
  // runs init scripts in the newly created document, as a real page does.
  const mainFrame = { url: () => currentUrl };
  const documentListeners = new Set<(url: string) => Promise<void>>();
  const emitNewDocument = () => {
    for (const listener of documentListeners)
      void listener(currentUrl);
  };
  const pageListeners = new Map<string, Set<(arg: unknown) => void>>();
  const emitPageEvent = (event: string, arg: unknown) => {
    for (const listener of pageListeners.get(event) ?? [])
      listener(arg);
  };
  // `requestedUrl` is where the chain started when the final URL was reached by redirect.
  const navigationRequest = (url: string, redirectedFrom: unknown = null) => ({ isNavigationRequest: () => true, url: () => url, redirectedFrom: () => redirectedFrom, redirectedTo: () => null });
  const navigationResponse = (url: string, requestedUrl = url) => ({
    request: () => navigationRequest(url, requestedUrl === url ? null : navigationRequest(requestedUrl)),
    frame: () => mainFrame, status: () => 200, url: () => url,
  });
  const commitNavigation = (requestedUrl: string) => {
    emitPageEvent('response', navigationResponse(currentUrl, requestedUrl));
    emitPageEvent('framenavigated', mainFrame);
    emitNewDocument();
  };
  const crawlPage = {
    mainFrame: vi.fn(() => mainFrame),
    addInitScript: vi.fn(async (_script: unknown, { onNewDocument }: { onNewDocument: (url: string) => Promise<void> }) => {
      documentListeners.add(onNewDocument);
      return { dispose: vi.fn(async () => { documentListeners.delete(onNewDocument); }) };
    }),
    on: vi.fn((event: string, listener: (arg: unknown) => void) => {
      pageListeners.set(event, (pageListeners.get(event) ?? new Set()).add(listener));
    }),
    off: vi.fn((event: string, listener: (arg: unknown) => void) => pageListeners.get(event)?.delete(listener)),
    context: vi.fn(() => ({ cookies: cookiesMock })),
    url: vi.fn(() => currentUrl),
    title: vi.fn(async () => `Title for ${currentUrl}`),
    // Mirrors readPage(): one evaluate per crawled page returning the title and,
    // when a link selector is passed, the links that selector would collect.
    evaluate: vi.fn(async (_callback: unknown, selector?: string) => {
      const links = !selector
        ? []
        : /navigation/.test(selector)
          ? navLinkMap[currentUrl] ?? []
          : linkMap[currentUrl] ?? [];
      return { title: `Title for ${currentUrl}`, links };
    }),
  };

  const crawlTab: any = {
    page: crawlPage,
    navigate: vi.fn(async (url: string) => {
      // A navigation that aborts leaves the tab on the previous page even though the
      // response — and its cookie changes — already landed.
      if (options?.navigationAbortsFor?.(url)) {
        abortedNavigationClearedCookies = true;
        throw new Error(`net::ERR_ABORTED navigating to ${url}`);
      }
      currentUrl = redirectMap[url] ?? url;
      commitNavigation(url);
      // The response landed and the page committed, but the load never finished,
      // which is how a hanging logout endpoint behaves.
      if (options?.navigationFailsFor?.(currentUrl))
        throw new Error(`Timeout 60000ms exceeded navigating to ${url}`);
    }),
    waitForTimeout: vi.fn(async () => undefined),
    // No dialog ever opens on these tabs; the crawl only watches for one.
    modalStates: vi.fn(() => []),
    on: vi.fn(),
    off: vi.fn(),
  };

  const defaultFetch = async (input: string | URL) => {
    const url = String(input);
    const redirect = options?.sitemapRedirectMap?.[url];
    if (redirect)
      return new globalThis.Response(null, { status: 302, headers: { location: redirect } });
    const xmlText = options?.sitemapXmlByUrl?.[url];
    return new globalThis.Response(xmlText ?? '', { status: xmlText ? 200 : 404 });
  };
  const fetchMock = vi.fn(options?.sitemapFetch ?? defaultFetch);
  vi.stubGlobal('fetch', fetchMock);

  const originalTab: any = {
    page: {
      url: vi.fn(() => startUrl),
    },
    modalStates: vi.fn(() => []),
  };

  const tabs: any[] = [originalTab];
  const context = {
    currentTabOrDie: vi.fn(() => originalTab),
    tabs: vi.fn(() => tabs),
    newTab: vi.fn(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }),
    closeTab: vi.fn(async (index: number) => {
      tabs.splice(index, 1);
      return '';
    }),
    selectTab: vi.fn(async () => undefined),
    outputFile: vi.fn(async () => '/tmp/audit-site.json'),
    config: {
      browser: {
        launchOptions: options?.browserProxy ? { proxy: { server: 'http://proxy.example' } } : {},
        contextOptions: {},
        remoteEndpoint: options?.remoteEndpoint,
        cdpEndpoint: options?.cdpEndpoint,
      },
      network: options?.network ?? {},
    },
    options: {
      browserContextFactory: options?.browserContextFactory ?? { name: 'chromium' },
    },
  };

  originalTab.context = context;
  crawlTab.context = context;

  const response = new Response(context as any, 'audit_site', {}, options?.requestContext);

  return {
    context,
    response,
    crawlTab,
    fetchMock,
    cookiesMock,
    emitPageEvent,
    emitNewDocument,
    mainFrame,
    navigationResponse,
    setCurrentUrl: (url: string) => { currentUrl = url; },
  };
}

const auditSiteTool = auditSiteTools.find(entry => entry.schema.name === 'audit_site')!;

describe('audit_site tool', () => {
  // The harness drives every crawl tab through one mock page with one current
  // URL, so these tests crawl one page at a time; concurrent crawls have their
  // own multi-tab harness below.
  const tool = {
    schema: auditSiteTool.schema,
    handle: (context: any, params: any, response: any) => auditSiteTool.handle(context, { ...params, concurrency: 1 }, response),
  };
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    writeFileSpy = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  it.each([undefined, 'chosen.json'])('cleans up a canceled site report write with reportFile=%s', async reportFile => {
    const { context, response } = createHarness({ 'https://example.com/': [] });
    const controller = new AbortController();
    const rm = vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', []));
    writeFileSpy.mockImplementation(async () => { controller.abort(new Error('cancel site write')); });
    await expect(auditSiteTool.handle(response.context, tool.schema.inputSchema.parse({ reportFile, concurrency: 1 }), response, controller.signal)).rejects.toThrow('cancel site write');
    response.addFileResourceLink('/tmp/unrelated.txt');
    await response.cleanupFilesOnError();
    expect(response.resourceLinks().map(link => link.uri)).toEqual(['file:///tmp/unrelated.txt']);
    expect(rm).toHaveBeenCalledExactlyOnceWith('/tmp/audit-site.json', { force: true });
    expect(context.tabs()).toHaveLength(1);
  });

  it.each(['initial', 'after scan'])('cancels a stalled cookie read (%s) and closes the owned tab', async stage => {
    const { context, response, cookiesMock } = createHarness({}, { cookiesForUrl: () => [{ name: 'sid' }] });
    const originalTab = context.currentTabOrDie();
    const siblingTab = { page: { url: () => 'about:blank' } };
    context.tabs().push(siblingTab);
    const controller = new AbortController();
    const readStarted = Promise.withResolvers<void>();
    const stall = () => {
      readStarted.resolve();
      return new Promise<never>(() => {});
    };
    if (stage === 'initial')
      cookiesMock.mockImplementationOnce(stall);
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async () => {
      cookiesMock.mockImplementationOnce(stall);
      return createAxeResult('https://example.com/', []);
    });
    const audit = auditSiteTool.handle(context, tool.schema.inputSchema.parse({ concurrency: 1 }), response, controller.signal);
    await readStarted.promise;
    controller.abort(new Error('cancel cookie read'));
    await expect(audit).rejects.toThrow('cancel cookie read');
    expect(context.tabs()).toEqual([originalTab, siblingTab]);
    expect(context.selectTab).toHaveBeenLastCalledWith(0);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('cancels pending dialog initialization without blocking owned-tab cleanup', async () => {
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': [] });
    const controller = new AbortController();
    crawlTab.page.addInitScript.mockImplementation(() => {
      controller.abort(new Error('cancel initialization'));
      return new Promise(() => {});
    });
    await expect(auditSiteTool.handle(response.context, tool.schema.inputSchema.parse({ concurrency: 1 }), response, controller.signal)).rejects.toThrow('cancel initialization');
    expect(context.tabs()).toHaveLength(1);
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('cancels pending work at any crawl step without closing caller tabs or publishing a report', async () => {
    const step = fc.constantFrom('init', 'cookie', 'navigate', 'settle', 'read', 'axe');
    await fc.assert(fc.asyncProperty(step, fc.nat(4), async (stage, siblings) => {
      const { context, response, crawlTab, cookiesMock } = createHarness({});
      const tabs = context.tabs();
      const caller = context.currentTabOrDie();
      tabs.unshift(...Array.from({ length: siblings }, () => ({ page: { url: () => 'about:blank' } })));
      const original = [...tabs];
      const controller = new AbortController();
      const stop = async () => {
        controller.abort(new Error('cancel crawl'));
        return new Promise<never>(() => {});
      };
      const scan = vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
      scan.mockClear();
      const stages = { init: crawlTab.page.addInitScript, cookie: cookiesMock, navigate: crawlTab.navigate,
        settle: crawlTab.waitForTimeout, read: crawlTab.page.evaluate, axe: scan };
      stages[stage].mockImplementationOnce(stop);
      await expect(auditSiteTool.handle(response.context, tool.schema.inputSchema.parse({ concurrency: 1 }), response, controller.signal))
          .rejects.toThrow('cancel crawl');
      expect(scan).toHaveBeenCalledTimes(stage === 'axe' ? 1 : 0);
      expect(context.tabs()).toEqual(original);
      expect(context.selectTab).toHaveBeenLastCalledWith(original.indexOf(caller));
      expect(writeFileSpy).not.toHaveBeenCalled();
    }), { examples: [['navigate', 0], ['cookie', 2], ['read', 1], ['axe', 3]], numRuns: 24 });
  });

  it('reserves an explicit report before opening the crawl tab', async () => {
    const { context, response } = createHarness({ 'https://example.com/': [] });
    context.outputFile.mockRejectedValue(new Error('Output file already exists'));

    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ reportFile: 'taken.json' }), response))
        .rejects.toThrow('Output file already exists');

    expect(context.newTab).not.toHaveBeenCalled();
  });

  it('keeps crawling and restores the caller tab when a dialog-frozen crawl tab refuses to close', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 1, max: 4 }), async (closeFailures, afterCount) => {
      writeFileSpy.mockClear();
      const following = Array.from({ length: afterCount }, (_, i) => 'https://example.com/after-' + i);
      const { context, response, crawlTab } = createHarness({
        'https://example.com/': ['https://example.com/dialog', ...following],
        'https://example.com/dialog': [],
        ...Object.fromEntries(following.map(url => [url, []])),
      });
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
      // /dialog leaves a dialog open on the first crawl tab, which then cannot be closed.
      let frozen = false;
      crawlTab.modalStates.mockImplementation(() => frozen ? [{ type: 'dialog', description: '["alert" dialog with message "Hi"]' }] : []);
      const navigateImpl = crawlTab.navigate.getMockImplementation()!;
      crawlTab.navigate.mockImplementation(async (url: string) => {
        await navigateImpl(url);
        if (url.endsWith('/dialog'))
          frozen = true;
      });
      const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl) };
      const tabs = context.tabs();
      context.newTab.mockImplementationOnce(async () => {
        tabs.push(crawlTab);
        return crawlTab;
      }).mockImplementationOnce(async () => {
        tabs.push(replacement);
        return replacement;
      });
      let attempts = 0;
      context.closeTab.mockImplementation(async (index: number) => {
        if (tabs[index] === crawlTab && attempts++ < closeFailures)
          throw new Error('page.close: Timeout 5000ms exceeded');
        tabs.splice(index, 1);
        return '';
      });

      await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 2 + afterCount, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

      expect(replacement.navigate.mock.calls.map(([url]: [string]) => url)).toEqual(following);
      const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
      expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
        ['https://example.com/', 'scanned'],
        ['https://example.com/dialog', 'scanned'],
        ...following.map(url => [url, 'scanned']),
      ]);
      expect(context.closeTab).toHaveBeenCalledTimes(closeFailures ? 3 : 2);
      expect(tabs).toEqual(closeFailures >= 2 ? [expect.anything(), crawlTab] : [expect.anything()]);
      expect(context.selectTab).toHaveBeenCalledWith(0);
    }), { numRuns: 12, examples: [[2, 1], [1, 3], [0, 2]] });
  });

  it('retires a crawl tab whose dialog was answered elsewhere before the next page', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/dialog', 'https://example.com/after'],
      'https://example.com/dialog': [],
      'https://example.com/after': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    // /dialog commits, then raises its own dialog mid-load that someone else dismisses
    // at once, so no dialog is open by the next page; the abandoned load never settles.
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    crawlTab.navigate.mockImplementation(async (url: string) => {
      await navigateImpl(url);
      if (!url.endsWith('/dialog'))
        return;
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["confirm" dialog with message "Leave?"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 3, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(crawlTab.navigate).not.toHaveBeenCalledWith('https://example.com/after');
    expect(replacement.navigate).toHaveBeenCalledWith('https://example.com/after');
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/dialog', 'error'],
      ['https://example.com/after', 'scanned'],
    ]);
    expect(report.pages[1].error).toContain('The page opened a dialog that the crawl does not answer');
    expect(tabs).toHaveLength(1);
  });

  it.each(['setup', 'cleanup'])('retires the tab if a late dialog blocks init-script %s', async phase => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/after'],
      'https://example.com/after': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: (state: { type: string, description: string }) => void) => listeners.push(listener));
    const blockWithDialog = async () => {
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Late dialog"]' });
      return new Promise<never>(() => {});
    };
    const install = crawlTab.page.addInitScript.getMockImplementation()!;
    crawlTab.page.addInitScript.mockImplementationOnce(async (scriptBody: unknown, bindings: { onNewDocument: (url: string) => Promise<void> }) => {
      if (phase === 'setup')
        return blockWithDialog();
      const script = await install(scriptBody, bindings);
      script.dispose.mockImplementation(blockWithDialog);
      return script;
    });
    const replacement = { ...crawlTab, navigate: vi.fn(crawlTab.navigate.getMockImplementation()), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 2, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(replacement.navigate).toHaveBeenCalledWith('https://example.com/after');
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages.map((page: { status: string }) => page.status)).toEqual(['scanned', 'scanned']);
    expect(report.crawlTabRestarts).toEqual([{ url: phase === 'setup' ? 'https://example.com/' : 'https://example.com/after' }]);
    expect(tabs).toHaveLength(1);
  });

  it('audits a same-URL reload again when the outgoing document raised its dialog before the commit', async () => {
    // /first redirects to /canonical, so the queued /canonical reloads the URL already open.
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/first', 'https://example.com/canonical'],
      'https://example.com/canonical': [],
    }, { redirectMap: { 'https://example.com/first': 'https://example.com/canonical' } });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    // The /canonical document left open by /first alerts before the reload commits.
    crawlTab.navigate.mockImplementation(async (url: string) => {
      if (url !== 'https://example.com/canonical')
        return navigateImpl(url);
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Session ending"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 3, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(replacement.navigate).toHaveBeenCalledWith('https://example.com/canonical');
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/first', 'scanned'],
      ['https://example.com/canonical', 'scanned'],
    ]);
    expect(tabs).toHaveLength(1);
  });

  it('does not count a same-document navigation by the outgoing page as the next page committing', async () => {
    const { context, response, crawlTab, emitPageEvent, mainFrame } = createHarness({
      'https://example.com/': ['https://example.com/next'],
      'https://example.com/next': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    // While /next is loading, the outgoing page pushes a history entry (framenavigated
    // without a navigation response) and then alerts.
    crawlTab.navigate.mockImplementation(async (url: string) => {
      if (url !== 'https://example.com/next')
        return navigateImpl(url);
      emitPageEvent('framenavigated', mainFrame);
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Saved"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 2, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(replacement.navigate).toHaveBeenCalledWith('https://example.com/next');
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/next', 'scanned'],
    ]);
  });

  it('does not pair the next page\'s response with a same-document navigation by the outgoing page', async () => {
    const { context, response, crawlTab, emitPageEvent, mainFrame, navigationResponse } = createHarness({
      'https://example.com/': ['https://example.com/next'],
      'https://example.com/next': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    // While /next loads: the outgoing page pushes a history entry, /next's response
    // arrives, then the outgoing page alerts before /next commits.
    crawlTab.navigate.mockImplementation(async (url: string) => {
      if (url !== 'https://example.com/next')
        return navigateImpl(url);
      emitPageEvent('framenavigated', mainFrame);
      emitPageEvent('response', navigationResponse('https://example.com/next'));
      emitPageEvent('framenavigated', mainFrame);
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Saved"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 2, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(replacement.navigate).toHaveBeenCalledWith('https://example.com/next');
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/next', 'scanned'],
    ]);
  });

  it('does not count a followed redirect as a commit when the outgoing page changes to its URL', async () => {
    const nextUrl = 'https://example.com/next';
    const { context, response, crawlTab, emitPageEvent, mainFrame, navigationResponse, setCurrentUrl } = createHarness({
      'https://example.com/': [nextUrl],
      [nextUrl]: [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    crawlTab.navigate.mockImplementation(async (url: string) => {
      if (url !== nextUrl)
        return navigateImpl(url);
      const redirect = navigationResponse(nextUrl);
      emitPageEvent('response', {
        ...redirect,
        status: () => 302,
        request: () => ({ ...redirect.request(), redirectedTo: () => ({ url: () => 'https://example.com/final' }) }),
      });
      // The outgoing document's pushState matches the intermediate response URL,
      // but the redirect's successor has not responded or committed yet.
      setCurrentUrl(nextUrl);
      emitPageEvent('framenavigated', mainFrame);
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Outgoing"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 2, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(replacement.navigate).toHaveBeenCalledWith(nextUrl);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'], [nextUrl, 'scanned'],
    ]);
  });

  it('does not take a navigation the outgoing page started itself for the requested page committing', async () => {
    const { context, response, crawlTab, emitPageEvent, emitNewDocument, mainFrame, navigationResponse, setCurrentUrl } = createHarness({
      'https://example.com/': ['https://example.com/next'],
      'https://example.com/next': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    // While /next loads, a navigation the outgoing page started to /elsewhere commits
    // first, and that document alerts before /next commits.
    crawlTab.navigate.mockImplementation(async (url: string) => {
      if (url !== 'https://example.com/next')
        return navigateImpl(url);
      emitPageEvent('response', navigationResponse('https://example.com/elsewhere'));
      setCurrentUrl('https://example.com/elsewhere');
      emitPageEvent('framenavigated', mainFrame);
      emitNewDocument();
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Elsewhere"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 2, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(replacement.navigate).toHaveBeenCalledWith('https://example.com/next');
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/next', 'scanned'],
    ]);
    expect(report.crawlTabRestarts).toEqual([{ url: 'https://example.com/next' }]);
  });

  it.each(['hash change', 'exact-URL history update'])('does not treat %s on a same-URL reload as a new document committing', async update => {
    // /first redirects to /canonical, so the queued /canonical reloads the URL already open.
    const { context, response, crawlTab, emitPageEvent, mainFrame, navigationResponse, setCurrentUrl } = createHarness({
      'https://example.com/': ['https://example.com/first', 'https://example.com/canonical'],
      'https://example.com/canonical': [],
    }, { redirectMap: { 'https://example.com/first': 'https://example.com/canonical' } });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    // The /canonical reload's response arrives, then the old document updates
    // history (possibly keeping the identical URL) and alerts before the commit.
    crawlTab.navigate.mockImplementation(async (url: string) => {
      if (url !== 'https://example.com/canonical')
        return navigateImpl(url);
      emitPageEvent('response', navigationResponse('https://example.com/canonical'));
      setCurrentUrl(`https://example.com/canonical${update === 'hash change' ? '#top' : ''}`);
      emitPageEvent('framenavigated', mainFrame);
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Session ending"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 3, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    expect(replacement.navigate).toHaveBeenCalledWith('https://example.com/canonical');
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/first', 'scanned'],
      ['https://example.com/canonical', 'scanned'],
    ]);
  });

  it('counts a commit whose redirect Location added a fragment as the new document', async () => {
    const { context, response, crawlTab, emitPageEvent, emitNewDocument, mainFrame, navigationResponse, setCurrentUrl } = createHarness({
      'https://example.com/': ['https://example.com/old', 'https://example.com/next'],
      'https://example.com/next': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));
    const listeners: ((state: { type: string, description: string }) => void)[] = [];
    crawlTab.on.mockImplementation((_event: string, listener: any) => listeners.push(listener));
    const navigateImpl = crawlTab.navigate.getMockImplementation()!;
    // /old redirects to /landing#section: the response URL has no fragment, the
    // committed frame URL does. That document then raises its own dialog.
    crawlTab.navigate.mockImplementation(async (url: string) => {
      if (url !== 'https://example.com/old')
        return navigateImpl(url);
      emitPageEvent('response', navigationResponse('https://example.com/landing', 'https://example.com/old'));
      setCurrentUrl('https://example.com/landing#section');
      emitPageEvent('framenavigated', mainFrame);
      emitNewDocument();
      for (const listener of listeners)
        listener({ type: 'dialog', description: '["alert" dialog with message "Landing"]' });
      return new Promise(() => {});
    });
    const replacement: any = { ...crawlTab, modalStates: vi.fn(() => []), navigate: vi.fn(navigateImpl), on: vi.fn(), off: vi.fn() };
    const tabs = context.tabs();
    context.newTab.mockImplementationOnce(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }).mockImplementationOnce(async () => {
      tabs.push(replacement);
      return replacement;
    });

    await tool.handle(context as any, tool.schema.inputSchema.parse({ strategy: 'links', maxPages: 3, maxDepth: 1, waitAfterNavigationMs: 0 }), response);

    // Its own dialog: reported on /old, not retried; the crawl moves on to /next.
    expect(replacement.navigate).not.toHaveBeenCalledWith('https://example.com/old');
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => [page.url, page.status])).toEqual([
      ['https://example.com/', 'scanned'],
      ['https://example.com/old', 'error'],
      ['https://example.com/next', 'scanned'],
    ]);
    expect(report.pages[1].error).toContain('"alert" dialog with message "Landing"');
  });

  it('retries a dialog-interrupted navigation only when the requested document has not committed', async () => {
    const scenario = fc.record({
      requestedChain: fc.boolean(), terminalResponse: fc.boolean(), sameDocument: fc.boolean(),
      matchingUrl: fc.boolean(), fragment: fc.stringMatching(/^[a-z]{0,8}$/),
      historyUpdates: fc.nat(4),
    });
    await fc.assert(fc.asyncProperty(scenario, async s => {
      writeFileSpy.mockClear();
      const old = 'https://example.com/old';
      const next = 'https://example.com/next';
      const landing = 'https://example.com/landing';
      const { context, response, crawlTab, mainFrame, setCurrentUrl, emitPageEvent, emitNewDocument, navigationResponse } = createHarness({});
      const navigate = crawlTab.navigate.getMockImplementation();
      let notifyDialog: (event: { type: string, description: string }) => void;
      crawlTab.on.mockImplementation((_event: string, listener: typeof notifyDialog) => { notifyDialog = listener; });
      crawlTab.navigate.mockImplementation(async (url: string) => {
        if (url === old)
          return navigate(url);
        const response = navigationResponse(landing, s.requestedChain ? next : old);
        const request = { ...response.request(), redirectedTo: () => s.terminalResponse ? null : { url: () => next } };
        emitPageEvent('response', { ...response, status: () => s.terminalResponse ? 200 : 302, request: () => request });
        setCurrentUrl((s.matchingUrl ? landing : old) + (s.fragment && '#' + s.fragment));
        for (let i = 0; i < s.historyUpdates; i++)
          emitPageEvent('framenavigated', mainFrame);
        if (!s.sameDocument)
          emitNewDocument();
        notifyDialog({ type: 'dialog', description: 'Fixture dialog' });
        return new Promise<never>(() => {});
      });
      const replacement = { ...crawlTab, navigate: vi.fn(navigate), on: vi.fn(), off: vi.fn() };
      context.newTab.mockImplementationOnce(async () => { context.tabs().push(crawlTab); return crawlTab; })
          .mockImplementationOnce(async () => { context.tabs().push(replacement); return replacement; });
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
      await tool.handle(context, tool.schema.inputSchema.parse({ strategy: 'provided', urls: [old, next], waitAfterNavigationMs: 0 }), response);

      const ownDialog = s.requestedChain && s.terminalResponse && !s.sameDocument && s.matchingUrl;
      expect(replacement.navigate.mock.calls).toEqual(ownDialog ? [] : [[next]]);
      expect(JSON.parse(String(writeFileSpy.mock.calls[0][1])).pages).toMatchObject([
        { url: old, status: 'scanned' }, { url: next, status: ownDialog ? 'error' : 'scanned' },
      ]);
      expect(context.tabs()).toEqual([context.currentTabOrDie()]);
    }), { examples: [[{ requestedChain: true, terminalResponse: true, sameDocument: false, matchingUrl: true, fragment: 'section', historyUpdates: 1 }]] });
  });

  it('warns about pages whose frames the scan could not reach', async () => {
    // A page scanned with a frame missing reports fewer violations, so a reader
    // counting them has to know which pages those numbers are incomplete for.
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/embedded'],
      'https://example.com/embedded': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => ({
      ...createAxeResult(page.url(), []),
      unscannedFrames: page.url() === 'https://example.com/embedded' ? ['https://widget.example/embed'] : [],
    }));

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 1,
      sameOriginOnly: false,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(response.result()).toContain('WARNING: Axe could not be installed in frames on 1 page(s)');
    expect(response.result()).toContain('- https://example.com/embedded: https://widget.example/embed');

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const embedded = report.pages.find((page: any) => page.url === 'https://example.com/embedded');
    expect(embedded.unscannedFrames).toEqual(['https://widget.example/embed']);
    // A client reading only structured output must be able to tell the same.
    expect(response.structuredContent()!.pagesWithUnscannedFrames).toEqual([
      { url: 'https://example.com/embedded', unscannedFrames: ['https://widget.example/embed'] },
    ]);
  });

  it('keeps the requested route and the measured document after a redirect', async () => {
    const startUrl = 'https://example.com/';
    const requested = startUrl + 'old-checkout';
    const landing = startUrl + 'checkout';
    const { response } = createHarness({ [startUrl]: [requested], [landing]: [] }, { redirectMap: { [requested]: landing } });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page =>
      createAxeResult(page.url(), page.url() === landing ? [createViolation('button-name', '#pay')] : []));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 2, waitAfterNavigationMs: 0 }), response);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages).toMatchObject([{ url: startUrl, auditedUrl: startUrl }, { url: requested, auditedUrl: landing }]);
    expect(response.structuredContent()!.topPages).toMatchObject([{ url: requested, auditedUrl: landing, totalViolations: 1 }, { url: startUrl, auditedUrl: startUrl }]);
    expect(report.summary.violations[0].pagesAffected).toEqual([requested]);
  });

  it('says nothing about frames when every page was scanned in full', async () => {
    const { context, response } = createHarness({ 'https://example.com/': [] });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => createAxeResult(page.url(), []));

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 1,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(response.result()).not.toContain('could not be installed');
    expect(response.structuredContent()!.pagesWithUnscannedFrames).toEqual([]);
  });

  it('passes tags, rule filters and scope selectors through to the axe scan', async () => {
    const { context, response } = createHarness({ 'https://example.com/': [] });
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan')
        .mockImplementation(async (page: any) => createAxeResult(page.url(), []));

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 1,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
      includeSelectors: ['#main'],
      excludeSelectors: ['#chat-widget'],
      withRules: ['image-alt'],
      disableRules: ['color-contrast'],
    } as any, response);

    expect(runAxeScanSpy.mock.calls[0][1]).toEqual({
      tags: ['wcag2aa'],
      rules: ['image-alt'],
      disableRules: ['color-contrast'],
      include: ['#main'],
      exclude: ['#chat-widget'],
    });

    // The report has to say which rule filter produced it, or a stored audit
    // cannot be told apart from a full scan.
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.metadata.options.withRules).toEqual(['image-alt']);
    expect(report.metadata.options.disableRules).toEqual(['color-contrast']);
  });

  it('reports incomplete results per page and aggregated, and drops them when disabled', async () => {
    const runScan = async (page: any) => createAxeResult(
        page.url(),
        [createViolation('image-alt', '<img>')],
        [createViolation('color-contrast', '<h1>Hi</h1>', ['h1'])]
    );

    const included = createHarness({ 'https://example.com/': [] });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(runScan);
    const baseParams = {
      strategy: 'links',
      maxPages: 1,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    };

    await tool.handle(included.context as any, { ...baseParams, includeIncomplete: true } as any, included.response);
    const withIncomplete = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(withIncomplete.pages[0].incomplete.map((item: any) => item.id)).toEqual(['color-contrast']);
    expect(withIncomplete.summary.incomplete.map((item: any) => item.id)).toEqual(['color-contrast']);
    // Incomplete results must never leak into the violations list.
    expect(withIncomplete.summary.violations.map((item: any) => item.id)).toEqual(['image-alt']);

    writeFileSpy.mockClear();
    const excluded = createHarness({ 'https://example.com/': [] });
    await tool.handle(excluded.context as any, { ...baseParams, includeIncomplete: false } as any, excluded.response);
    const withoutIncomplete = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(withoutIncomplete.pages[0].incomplete).toEqual([]);
    expect(withoutIncomplete.summary.incomplete).toEqual([]);
  });

  it('keeps crawling through a page whose scan failed', async () => {
    // A scoped scan throws when includeSelectors is absent from one page. If
    // discovery hung off the scan succeeding, every descendant reachable only
    // through that page would vanish from the audit without a trace.
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/gate'],
      'https://example.com/gate': ['https://example.com/behind-the-gate'],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      if (page.url() === 'https://example.com/gate')
        throw new Error('No elements matched includeSelectors: #main');
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
      includeSelectors: ['#main'],
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const byUrl = new Map<string, any>(report.pages.map((page: any) => [page.url, page]));
    expect(byUrl.get('https://example.com/gate').status).toBe('error');
    expect(byUrl.get('https://example.com/behind-the-gate')?.status).toBe('scanned');
    expect(byUrl.get('https://example.com/behind-the-gate')?.discoveredFrom).toBe('https://example.com/gate');
  });

  it('skips a download without reading or scanning the document it left in the tab', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/export.csv', 'https://example.com/about'],
    });
    const navigate = crawlTab.navigate.getMockImplementation();
    // A confirmed download leaves the previous document in place.
    crawlTab.navigate.mockImplementation(async (url: string) => url.endsWith('.csv') ? 'download' : navigate(url));
    const scan = vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) =>
      createAxeResult(page.url(), [createViolation('image-alt', `<img src="${page.url()}">`)]));

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
      concurrency: 1,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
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

  it('respects BFS maxPages and maxDepth limits', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/': ['https://example.com/one', 'https://example.com/two', 'https://example.com/three'],
      'https://example.com/one': ['https://example.com/one/deep'],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 2,
      maxDepth: 1,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(crawlTab.navigate).toHaveBeenCalledTimes(2);
    const reportJson = writeFileSpy.mock.calls[0][1] as string;
    const report = JSON.parse(reportJson);
    expect(report.pages).toHaveLength(2);
    expect(report.pages.some((page: any) => page.url === 'https://example.com/one/deep')).toBe(false);
    expect(context.selectTab).toHaveBeenCalledWith(0);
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

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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
    }), { numRuns: 30 });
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
      expect(report.summary.violations).toMatchObject([{ uniqueOccurrences: distinct.size, totalOccurrences: nodes.length * 2 }]);
      for (const page of report.pages)
        expect(page.violations[0].nodes).toHaveLength(Math.min(nodes.length, cap));
    }), { examples: [[['<div data-x="ptf94o9axe7"></div>', '<div data-x="it56vl3te8"></div>'], 1]] });
  });

  it('aggregates violations and fingerprints unique occurrences across pages', async () => {
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/a'],
      'https://example.com/a': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      if (page.url() === 'https://example.com/')
        return createAxeResult(page.url(), [createViolation('color-contrast', '  <button>Label</button>  ')]);

      return createAxeResult(page.url(), [createViolation('color-contrast', '\n<button>Label</button>\n')]);
    });

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const summaryViolation = report.summary.violations.find((entry: any) => entry.id === 'color-contrast');
    expect(summaryViolation.pagesAffected).toHaveLength(2);
    expect(summaryViolation.totalOccurrences).toBe(2);
    expect(summaryViolation.uniqueOccurrences).toBe(1);
  });

  it('reports the same patterns and samples whatever order the pages were crawled in', async () => {
    // Grouped in arrival order, A,B,C gives two patterns and B,A,C gives one.
    const nodeByPath: Record<string, string> = { '/a': '<p>aa bb cc</p>', '/b': '<p>aa bb dd</p>', '/c': '<p>aa ee dd</p>' };
    const summaries = [];
    for (const order of [['/a', '/b', '/c'], ['/b', '/a', '/c']]) {
      const { response } = createHarness({ 'https://example.com/': order.map(path => `https://example.com${path}`) });
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
        const html = nodeByPath[new URL(page.url()).pathname];
        return createAxeResult(page.url(), html ? [createViolation('color-contrast', html, [new URL(page.url()).pathname])] : []);
      });
      await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 4, waitAfterNavigationMs: 0 }), response);
      expect(JSON.parse(String(writeFileSpy.mock.calls.at(-1)![1])).pages.map((page: { url: string }) => new URL(page.url).pathname)).toEqual(['/', ...order]);
      const report = JSON.parse(String(writeFileSpy.mock.calls.at(-1)![1]));
      const { similarPatterns, similarPatternsCapped, sampleNodes } = report.summary.violations[0];
      summaries.push({ similarPatterns, similarPatternsCapped, samples: sampleNodes.map((node: { html: string }) => node.html) });
      vi.restoreAllMocks();
      writeFileSpy = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
    }
    expect(summaries[0]).toEqual(summaries[1]);
    expect(summaries[0]).toMatchObject({ similarPatterns: 2, similarPatternsCapped: false });
  });

  it('groups unique occurrences into similar patterns and samples different ones', async () => {
    const { response } = createHarness({ 'https://example.com/': [] });
    const priceNodes = ['a', 'b', 'c', 'd'].map(id => createViolation('color-contrast', `<span id="price-${id}" class="price">$10</span>`, [`#price-${id}`]).nodes[0]);
    const linkNode = createViolation('color-contrast', '<a href="/plans" class="footer-link">Compare all pricing plans</a>', ['a.footer-link']).nodes[0];
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', [
      { ...createViolation('color-contrast', ''), nodes: [...priceNodes, linkNode] },
    ]));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 1, waitAfterNavigationMs: 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    const summaryViolation = report.summary.violations[0];
    expect(summaryViolation).toMatchObject({ uniqueOccurrences: 5, similarPatterns: 2, similarPatternsCapped: false });
    expect(summaryViolation.sampleNodes).toHaveLength(3);
    expect(summaryViolation.sampleNodes.map((node: { html: string }) => node.html)).toContain(linkNode.html);
    expect(response.structuredContent()!.topViolations).toEqual([
      expect.objectContaining({ id: 'color-contrast', similarPatterns: 2, similarPatternsCapped: false }),
    ]);
    expect(response.result()).toContain('- color-contrast (serious): 1 pages, 5 nodes, 2 patterns');
  });

  it('says when a rule has more distinct patterns than it tracks', async () => {
    const { response } = createHarness({ 'https://example.com/': [] });
    const tags = Array.from({ length: 51 }, (_, index) => `x-widget-${index}`);
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', [
      { ...createViolation('region', ''), nodes: tags.map(tag => createViolation('region', `<${tag} role="${tag}">${tag}</${tag}>`, [tag]).nodes[0]) },
    ]));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 1, waitAfterNavigationMs: 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.summary.violations[0]).toMatchObject({ uniqueOccurrences: 51, similarPatterns: 50, similarPatternsCapped: true });
    expect(response.result()).toContain('51 nodes, 50 patterns (partial)');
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
    const { response } = createHarness({}, { navigationFailsFor: url => url === urls[5] });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => {
      const url = page.url();
      const rules = [
        ['image-alt', 'label', 'link-name'], ['image-alt', 'label', 'link-name'],
        ['button-name'], ['label', 'button-name', 'document-title'], [],
      ][urls.indexOf(url)];
      return createAxeResult(url, rules.map(rule => createViolation(rule, '<div>')), [createViolation('contrast-review', '<span>')]);
    });

    await tool.handle(response.context, tool.schema.inputSchema.parse({
      strategy: 'provided', urls, concurrency: 1, waitAfterNavigationMs: 0,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    const witnesses = [
      { url: urls[0], newRuleIds: ['image-alt', 'label', 'link-name'] },
      { url: urls[3], newRuleIds: ['button-name', 'document-title'] },
    ];
    expect(report.summary.violationWitnessPages).toEqual(witnesses);
    expect(response.structuredContent()).toMatchObject({ violationWitnessPages: witnesses });
  });

  it.each([1, 2, 10])('keeps full deduplicated counts when node details are capped at %i', async maxNodesPerViolation => {
    const { response } = createHarness({ 'https://example.com/': [] });
    const imageNodes = ['first', 'second', 'third'].map(id => createViolation('image-alt', `<img id="${id}">`, [`#${id}`]).nodes[0]);
    const contrastNodes = ['light', 'dark'].map(id => createViolation('color-contrast', `<span id="${id}">Text</span>`, [`#${id}`]).nodes[0]);
    const incompleteNodes = ['name', 'email', 'phone'].map(id => createViolation('label', `<input id="${id}">`, [`#${id}`]).nodes[0]);
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', [
      { ...createViolation('image-alt', ''), nodes: [...imageNodes, imageNodes[0]] },
      { ...createViolation('color-contrast', ''), impact: 'moderate', nodes: [...contrastNodes, contrastNodes[0]] },
    ], [
      { ...createViolation('label', ''), nodes: [...incompleteNodes, incompleteNodes[0]] },
    ]));

    await tool.handle(response.context, tool.schema.inputSchema.parse({ maxPages: 1, maxNodesPerViolation, waitAfterNavigationMs: 0 }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.pages[0].summary).toEqual({
      totalRules: 2,
      totalNodes: 5,
      byImpact: { serious: 3, moderate: 2 },
      byRuleId: { 'image-alt': 3, 'color-contrast': 2 },
    });
    expect(report.pages[0].violations.map((violation: axe.AxeViolation) => violation.nodes.length))
        .toEqual([Math.min(maxNodesPerViolation, 3), Math.min(maxNodesPerViolation, 2)]);
    expect(report.pages[0].incomplete[0].nodes).toHaveLength(Math.min(maxNodesPerViolation, 3));
    expect(report.summary.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'image-alt', totalOccurrences: 3, uniqueOccurrences: 3 }),
      expect.objectContaining({ id: 'color-contrast', totalOccurrences: 2, uniqueOccurrences: 2 }),
    ]));
    expect(report.summary.incomplete).toEqual([
      expect.objectContaining({ id: 'label', totalOccurrences: 3, uniqueOccurrences: 3 }),
    ]);
    expect(response.structuredContent()).toMatchObject({
      topPages: [{ url: 'https://example.com/', totalViolations: 2, totalNodes: 5 }],
      topViolations: expect.arrayContaining([
        expect.objectContaining({ id: 'image-alt', totalOccurrences: 3 }),
        expect.objectContaining({ id: 'color-contrast', totalOccurrences: 2 }),
      ]),
      topIncomplete: [expect.objectContaining({ id: 'label', totalOccurrences: 3 })],
    });
    expect(response.result()).toContain('https://example.com/: 2 violations, 5 nodes');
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

  it('emits progress notifications during crawl execution', async () => {
    const sendNotification = vi.fn(async () => undefined);
    const { context, response } = createHarness({
      'https://example.com/': ['https://example.com/one'],
      'https://example.com/one': [],
    }, {
      requestContext: {
        _meta: { progressToken: 'progress-site' },
        sendNotification,
        signal: new AbortController().signal,
        requestId: 1,
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 2,
      maxDepth: 1,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(sendNotification).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({
        progressToken: 'progress-site',
        progress: 0,
        total: 2,
      }),
    }));
    expect(sendNotification).toHaveBeenLastCalledWith(expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({
        progressToken: 'progress-site',
        progress: 2,
        total: 2,
      }),
    }));
  });

  it('throws a clear error when the active tab URL is not http(s)', async () => {
    const { context, response } = createHarness({}, { startUrl: 'about:blank' });

    await expect(tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow('Start URL must use http:// or https://');
  });

  it('rejects invalid excludePathPatterns', async () => {
    const { context, response } = createHarness({});

    await expect(tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['(a)\\1'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow('Invalid regex in excludePathPatterns[0]');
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

  it('rejects excludePathPatterns that exceed maximum length', async () => {
    const { context, response } = createHarness({});

    await expect(tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['a'.repeat(201)],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow('excludePathPatterns[0] is too long');
  });

  it('rejects unknown rule ids before crawling anything, instead of erroring every page', async () => {
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': [] });
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan');

    await expect(tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/', 'https://example.com/pricing', 'https://example.com/contact'],
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
      withRules: ['image-altt'],
    } as any, response)).rejects.toThrow('Unknown Axe rule id(s) in withRules: image-altt');

    // The point of the up-front check: no tab opened, no page visited, no
    // report claiming a completed audit.
    expect(context.newTab).not.toHaveBeenCalled();
    expect(crawlTab.navigate).not.toHaveBeenCalled();
    expect(runAxeScanSpy).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('rejects a disableRules set that empties withRules before crawling anything', async () => {
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': [] });

    await expect(tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/'],
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
      withRules: ['image-alt'],
      disableRules: ['image-alt'],
    } as any, response)).rejects.toThrow('disableRules disabled every rule in withRules (image-alt)');

    expect(context.newTab).not.toHaveBeenCalled();
    expect(crawlTab.navigate).not.toHaveBeenCalled();
  });

  it('still validates scope selectors per page, not up front', async () => {
    // A component may legitimately be missing from some crawled pages, so an
    // unmatched selector is a page-level error — unlike a bad rule id.
    const { context, response, crawlTab } = createHarness({ 'https://example.com/': [] });
    vi.spyOn(axe, 'runAxeScan').mockRejectedValue(new Error('No elements matched includeSelectors: #missing'));

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/'],
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
      includeSelectors: ['#missing'],
    } as any, response);

    expect(crawlTab.navigate).toHaveBeenCalledTimes(1);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages[0].status).toBe('error');
    expect(report.pages[0].error).toContain('No elements matched includeSelectors');
  });

  it('includes subdomains when sameOriginOnly=true and includeSubdomains=true', async () => {
    const { context, response } = createHarness({
      'https://example.com/': ['https://sub.example.com/page', 'https://external.example.org/path'],
      'https://sub.example.com/page': [],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 5,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: true,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/start', 'https://example.com/about', 'https://other.example.org/offsite'],
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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

    await tool.handle(context as any, {
      strategy: 'nav',
      maxPages: 10,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/a', 'https://example.com/b'],
      maxPages: 10,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    const crawledUrls = report.pages.map((page: any) => page.url);
    expect(crawledUrls).toEqual(['https://example.com/a', 'https://example.com/b']);
    // The page is still read for its title - `every` alone would also pass if
    // that read disappeared - and what must not happen is link discovery, which
    // is what a non-empty selector argument would mean.
    expect(crawlTab.page.evaluate.mock.calls.length).toBeGreaterThan(0);
    expect(crawlTab.page.evaluate.mock.calls.every((call: unknown[]) => !call[1])).toBe(true);
  });

  it('supports sitemap strategy by parsing loc entries', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const { context, response, fetchMock } = createHarness({
      'https://example.com/one': [],
      'https://example.com/two': [],
    }, {
      sitemapXmlByUrl: {
        [sitemapUrl]: '<urlset><url><loc>https://example.com/one</loc></url><url><loc>https://example.com/two</loc></url></urlset>',
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(fetchMock).toHaveBeenCalledWith(sitemapUrl, expect.objectContaining({ redirect: 'manual', credentials: 'omit' }));
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages.map((page: any) => page.url)).toEqual(['https://example.com/one', 'https://example.com/two']);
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
    { target: 'https://private.example.com:8443/map', reason: /network policy/ },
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
      strategy: 'sitemap', maxPages: 10, maxDepth: 0, sameOriginOnly: true, includeSubdomains: false,
      excludePathPatterns: [], ignoreQueryParams: [], violationsTag: ['wcag2aa'], maxNodesPerViolation: 10, waitAfterNavigationMs: 0,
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

  it.each([
    { remoteEndpoint: 'ws://remote.example/browser' },
    { cdpEndpoint: 'https://remote.example:9222' },
    { cdpEndpoint: 'wss://remote.example/devtools/browser/session' },
    { cdpEndpoint: 'http://127.0.0.1:9222' },
  ])('rejects sitemap strategy for an attached browser: %j', async endpoint => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      ...endpoint,
    });

    await expect(tool.handle(context as any, tool.schema.inputSchema.parse({
      strategy: 'sitemap',
      sitemapUrl,
      sameOriginOnly: false,
    }), response)).rejects.toThrow(/Use the provided URL strategy/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(context.newTab).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('rejects sitemap strategy for the browser_connect provider', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      browserContextFactory: { name: 'vscode' },
    });

    await expect(tool.handle(context as any, tool.schema.inputSchema.parse({
      strategy: 'sitemap',
      sitemapUrl,
      sameOriginOnly: false,
    }), response)).rejects.toThrow(/remoteEndpoint|browser_connect/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(context.newTab).not.toHaveBeenCalled();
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
      await expect(tool.handle(response.context, params, response)).rejects.toThrow(/Use the provided URL strategy/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(context.newTab).not.toHaveBeenCalled();
      expect(writeFileSpy).not.toHaveBeenCalled();
    }), { numRuns: 20, examples: settings.map(setting => [[setting], false]) });
  });

  it('rejects sitemap strategy for shared-context extension providers', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      browserContextFactory: { sharedContext: true },
    });

    await expect(tool.handle(context as any, tool.schema.inputSchema.parse({
      strategy: 'sitemap',
      sitemapUrl,
      sameOriginOnly: false,
    }), response)).rejects.toThrow(/Use the provided URL strategy/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(context.newTab).not.toHaveBeenCalled();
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

    await tool.handle(context as any, tool.schema.inputSchema.parse({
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

    await expect(tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl: 'https://169.254.169.254/latest/sitemap.xml',
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow(/outside the allowed crawl scope/);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(context.newTab).not.toHaveBeenCalled();
  });

  it('rejects a sitemap URL with a non-http scheme', async () => {
    const { context, response } = createHarness({});

    await expect(tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl: 'file:///etc/sitemap.xml',
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow(/Sitemap URL must use http/);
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

    await tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl: 'https://blog.example.com/sitemap.xml',
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: true,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(fetchMock).toHaveBeenCalledWith('https://blog.example.com/sitemap.xml', expect.objectContaining({ redirect: 'manual', credentials: 'omit' }));
  });

  it('applies the server network blocklist even when the caller disables crawl scoping', async () => {
    const sitemapUrl = 'https://blocked.example/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      network: { blockedOrigins: ['blocked.example'] },
    });

    await expect(tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: false,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow(/blocked|network|policy|origin/i);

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

    await expect(tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: false,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow(/outside|blocked|network|policy|origin/i);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses the server allowlist when the caller disables crawl scoping', async () => {
    const sitemapUrl = 'https://allowed.example/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      network: { allowedOrigins: ['allowed.example'] },
    });

    await tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: false,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('follows an approved sitemap redirect', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const redirectTarget = 'https://example.com/sitemap-redirected.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapRedirectMap: { [sitemapUrl]: redirectTarget },
      sitemapXmlByUrl: { [redirectTarget]: '<urlset />' },
    });

    await tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([sitemapUrl, redirectTarget]);
  });

  it('rejects sitemap fetching when the browser uses a proxy', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: '<urlset />' },
      browserProxy: true,
    });

    await expect(tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow(/proxy/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops following a sitemap redirect chain after 20 hops', async () => {
    const sitemapUrl = 'https://example.com/sitemap-0.xml';
    const sitemapRedirectMap: Record<string, string> = {};
    for (let index = 0; index <= 20; index++)
      sitemapRedirectMap[`https://example.com/sitemap-${index}.xml`] = `https://example.com/sitemap-${index + 1}.xml`;
    const { context, response, fetchMock } = createHarness({}, { sitemapRedirectMap });

    await expect(tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow(/exceeds 20 redirects/);

    expect(fetchMock).toHaveBeenCalledTimes(21);
  });

  it('rejects a sitemap body larger than 10 MiB', async () => {
    const sitemapUrl = 'https://example.com/sitemap.xml';
    const { context, response, fetchMock } = createHarness({}, {
      sitemapXmlByUrl: { [sitemapUrl]: 'x'.repeat(10 * 1024 * 1024 + 1) },
    });

    await expect(tool.handle(context as any, {
      strategy: 'sitemap',
      sitemapUrl,
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: [],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response)).rejects.toThrow(/10 MiB/);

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

      await tool.handle(context as any, {
        startUrl: `${baseUrl}/`,
        strategy: 'sitemap',
        sitemapUrl,
        maxPages: 10,
        maxDepth: 0,
        sameOriginOnly: true,
        includeSubdomains: false,
        excludePathPatterns: [],
        ignoreQueryParams: [],
        violationsTag: ['wcag2aa'],
        maxNodesPerViolation: 10,
        waitAfterNavigationMs: 0,
      } as any, response);

      expect(fetchMock).toHaveBeenCalledWith(sitemapUrl, expect.objectContaining({ credentials: 'omit' }));
      expect(receivedCookie).toBeUndefined();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('records errored pages while continuing to scan remaining URLs', async () => {
    const { context, response, crawlTab } = createHarness({
      'https://example.com/good': [],
      'https://example.com/bad': [],
    });
    const originalNavigate = crawlTab.navigate;
    crawlTab.navigate = vi.fn(async (url: string) => {
      await originalNavigate(url);
      if (url === 'https://example.com/bad')
        throw new Error('Navigation timeout');
    });

    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/good', 'https://example.com/bad'],
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.summary.totals.erroredPages).toBe(1);
    expect(report.summary.totals.scannedPages).toBe(1);
    expect(report.pages.some((page: any) => page.status === 'error')).toBe(true);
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

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 10,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 10,
      maxDepth: 1,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 3000,
    } as any, response);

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

    await tool.handle(context as any, {
      startUrl: 'https://example.com/protected',
      strategy: 'links',
      maxPages: 10,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(crawlTab.navigate).toHaveBeenCalledTimes(2);
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.pages).toHaveLength(2);
  });

  it('handles SPA-style hash links without crashing', async () => {
    const { context, response } = createHarness({
      'https://example.com/app': [
        'https://example.com/app#/dashboard',
        'https://example.com/app#/settings',
        'https://example.com/app?view=home',
      ],
      'https://example.com/app?view=home': [],
    }, {
      startUrl: 'https://example.com/app',
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'links',
      maxPages: 10,
      maxDepth: 2,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.summary.totals.scannedPages).toBeGreaterThanOrEqual(1);
  });

  it('reports the page where the authenticated session was lost', async () => {
    const { context, response } = createHarness({}, {
      cookiesForUrl: url => url.endsWith('/account/close') || url.endsWith('/profile') ? [] : [{ name: 'sid' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/account/close', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/account/close', cookies: ['sid'] }]);
    expect(response.result()).toContain('WARNING: cookie(s) sid present when the crawl started disappeared while loading https://example.com/account/close.');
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
    }), { examples: [[[{ loss: 1, expired: false, pathScoped: true }, { loss: 2, expired: false, pathScoped: false }], 1]], numRuns: 32 });
  });

  it('scopes the cookie baseline to the crawled URLs', async () => {
    const { context, response, cookiesMock } = createHarness({}, {
      cookiesForUrl: () => [{ name: 'sid' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    expect(cookiesMock).toHaveBeenCalledWith(['https://example.com/dashboard', 'https://example.com/profile']);
  });

  it('reports a deleted auth cookie masked by a same-named cookie on another domain', async () => {
    const { context, response } = createHarness({}, {
      cookiesForUrl: url => url.endsWith('/account/close')
        ? [{ name: 'sid', domain: 'cdn.example.com' }]
        : [{ name: 'sid', domain: 'example.com' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/account/close'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/account/close', cookies: ['sid'] }]);
  });

  it('reports the URL reached after a redirect as the page that lost the session', async () => {
    const { context, response } = createHarness({}, {
      redirectMap: { 'https://example.com/account/close': 'https://example.com/signed-out' },
      cookiesForUrl: url => url.endsWith('/signed-out') ? [] : [{ name: 'sid' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/account/close'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/signed-out', cookies: ['sid'] }]);
    expect(response.result()).toContain('while loading https://example.com/signed-out.');
  });

  it('reports the page that lost the session even when its navigation failed', async () => {
    const { context, response } = createHarness({}, {
      navigationFailsFor: url => url.endsWith('/slow-logout'),
      cookiesForUrl: url => url.endsWith('/slow-logout') || url.endsWith('/profile') ? [] : [{ name: 'sid' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/slow-logout', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/slow-logout', cookies: ['sid'] }]);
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

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/failing-logout', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/failing-logout', cookies: ['sid'] }]);
  });

  it('does not report session loss for a cookie the browser dropped at its own expiry', async () => {
    const expired = Math.floor(Date.now() / 1000) - 60;
    const { context, response } = createHarness({}, {
      cookiesForUrl: url => url.endsWith('/profile')
        ? [{ name: 'sid' }]
        : [{ name: 'sid' }, { name: '__cf_bm', expires: expired }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([]);
  });

  it('still reports a cookie deleted before its expiry passed', async () => {
    const notYetExpired = Math.floor(Date.now() / 1000) + 3600;
    const { context, response } = createHarness({}, {
      cookiesForUrl: url => url.endsWith('/profile') ? [] : [{ name: 'sid', expires: notYetExpired }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([{ url: 'https://example.com/profile', cookies: ['sid'] }]);
  });

  it('does not report session loss when cookies survive the crawl', async () => {
    const { context, response } = createHarness({}, {
      cookiesForUrl: () => [{ name: 'sid' }],
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: ['https://example.com/dashboard', 'https://example.com/profile'],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: ['logout|signout'],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([]);
  });

  it('keeps monitoring after a cookie loss, so an unrelated one cannot mask the session cookie', async () => {
    // `metrics` disappears first on /features; if monitoring stopped there, the
    // real session cookie vanishing later on /account/close would go unreported.
    const { context, response } = createHarness({}, {
      cookiesForUrl: url => {
        if (url.endsWith('/features') || url.endsWith('/pricing'))
          return [{ name: 'sid' }];
        if (url.endsWith('/account/close') || url.endsWith('/profile'))
          return [];
        return [{ name: 'sid' }, { name: 'metrics' }];
      },
    });
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async (page: any) => {
      return createAxeResult(page.url(), []);
    });

    await tool.handle(context as any, {
      strategy: 'provided',
      urls: [
        'https://example.com/dashboard',
        'https://example.com/features',
        'https://example.com/pricing',
        'https://example.com/account/close',
        'https://example.com/profile',
      ],
      maxPages: 5,
      maxDepth: 0,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    // Each cookie is reported once, at the URL where it vanished.
    expect(report.sessionLosses).toEqual([
      { url: 'https://example.com/features', cookies: ['metrics'] },
      { url: 'https://example.com/account/close', cookies: ['sid'] },
    ]);
    expect(response.result()).toContain('cookie(s) metrics present when the crawl started disappeared while loading https://example.com/features.');
    expect(response.result()).toContain('cookie(s) sid present when the crawl started disappeared while loading https://example.com/account/close.');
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

    await tool.handle(context as any, {
      strategy: 'links',
      startUrl: 'https://example.com/',
      maxPages: 5,
      maxDepth: 3,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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

    await tool.handle(context as any, {
      strategy: 'links',
      startUrl: 'https://example.com/',
      maxPages: 5,
      maxDepth: 3,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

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

    await tool.handle(context as any, {
      strategy: 'links',
      startUrl: 'https://example.com/',
      maxPages: 5,
      maxDepth: 3,
      sameOriginOnly: true,
      includeSubdomains: false,
      excludePathPatterns: [],
      ignoreQueryParams: ['utm_source'],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterNavigationMs: 0,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.sessionLosses).toEqual([]);
  });
});

// Every crawl tab gets a page of its own, with its own current URL, and
// navigations take as long as `delayFor` says, so pages finish out of order.
function createConcurrentHarness(linkMap: Record<string, string[]>, options: {
  delayFor?: (url: string) => number;
  cookies?: () => { name: string, path?: string }[];
  beforeCookieRead?: (urls?: string[]) => Promise<void>;
  onNavigate?: (url: string) => void | Promise<void>;
  newTabFails?: (opened: number) => boolean;
} = {}) {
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
  const originalTab: any = { page: { url: () => 'https://example.com/' }, modalStates: () => [] };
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
    outputFile: vi.fn(async () => '/tmp/audit-site.json'),
    config: { browser: { launchOptions: {}, contextOptions: {} }, network: {} },
    options: { browserContextFactory: { name: 'chromium' } },
  };
  originalTab.context = context;
  const response = new Response(context, 'audit_site', {});
  return { context, response, tabs, originalTab, maxNavigating: () => maxNavigating };
}

describe('audit_site concurrent crawl', () => {
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    writeFileSpy = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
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

  it('opens at most one tab per worker, closes them all and reselects the caller tab', async () => {
    const { harness } = await crawl(3);

    expect(harness.context.newTab).toHaveBeenCalledTimes(3);
    expect(harness.tabs).toEqual([harness.originalTab]);
    expect(harness.context.selectTab).toHaveBeenLastCalledWith(0);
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

  it.each([3, 4, 5, 6])('includes every later navigation while a cookie read is pending across %i pages', async count => {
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
