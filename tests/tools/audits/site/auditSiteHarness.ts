import fs from 'fs';
import { EventEmitter } from 'node:events';
import * as axe from '../../../../src/tools/audits/axe.js';
import { vi } from 'vitest';
import auditSiteTools from '../../../../src/tools/audits/auditSite.js';
import { Context } from '../../../../src/browser/context.js';
import { Response } from '../../../../src/response.js';
import { createAxeResult } from '../axeFixtures.js';

export function createHarness(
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

  const modalEvents = new EventEmitter();
  const crawlTab: any = {
    page: crawlPage,
    url: () => crawlPage.url(),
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
    modalStates: vi.fn(() => []),
    on: vi.fn(modalEvents.on.bind(modalEvents)),
    off: vi.fn(modalEvents.off.bind(modalEvents)),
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
    url: () => originalTab.page.url(),
    modalStates: vi.fn(() => []),
  };

  const tabs: any[] = [originalTab];
  const context = {
    currentTabOrDie: vi.fn(() => originalTab),
    tabs: vi.fn(() => tabs),
    _tabs: tabs,
    newTab: vi.fn(async () => {
      tabs.push(crawlTab);
      return crawlTab;
    }),
    closeTab: vi.fn(async (index: number) => {
      tabs.splice(index, 1);
      return '';
    }),
    selectTab: vi.fn(async () => undefined),
    closeTabIfOpen: Context.prototype.closeTabIfOpen,
    selectTabIfOpen: Context.prototype.selectTabIfOpen,
    sharesExternalBrowserContext: Context.prototype.sharesExternalBrowserContext,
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
    _browserContextFactory: options?.browserContextFactory ?? { name: 'chromium' },
  };

  originalTab.context = context;
  crawlTab.context = context;

  const response = new Response(context as any, 'audit_site', {}, options?.requestContext);

  // Prepare the replacement before the test interrupts navigation on the first tab.
  function queueReplacement() {
    const navigate = crawlTab.navigate.getMockImplementation();
    const replacement = { ...crawlTab, navigate: vi.fn(navigate), modalStates: vi.fn(() => []), on: vi.fn(), off: vi.fn() };
    for (const tab of [crawlTab, replacement]) {
      context.newTab.mockImplementationOnce(async () => {
        tabs.push(tab);
        return tab;
      });
    }
    return { navigate, replacement, tabs };
  }

  function blockWithDialog(description: string): Promise<never> {
    modalEvents.emit('modalState', { type: 'dialog', description });
    return new Promise(() => {});
  }

  return {
    context,
    response,
    crawlTab,
    queueReplacement,
    blockWithDialog,
    fetchMock,
    cookiesMock,
    emitPageEvent,
    emitNewDocument,
    mainFrame,
    navigationResponse,
    setCurrentUrl: (url: string) => { currentUrl = url; },
  };
}

export const auditSiteTool = auditSiteTools.find(entry => entry.schema.name === 'audit_site')!;

export const tool = {
  schema: auditSiteTool.schema,
  handle: (context: any, params: any, response: any) => auditSiteTool.handle(context, { ...params, concurrency: 1 }, response),
};

export const parseParams = (overrides: Record<string, unknown> = {}) =>
  tool.schema.inputSchema.parse({
    ignoreQueryParams: ['utm_source'],
    violationsTag: ['wcag2aa'],
    includeIncomplete: false,
    waitAfterNavigationMs: 0,
    ...overrides,
  });

export function mockCleanScan() {
  return vi.spyOn(axe, 'runAxeScan').mockImplementation(async page => createAxeResult(page.url(), []));
}

export function resetAuditSiteMocks() {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  return vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
}
