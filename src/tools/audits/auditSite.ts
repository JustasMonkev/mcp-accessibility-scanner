import { createHash } from 'node:crypto';
import RE2 from 'fast-re2';
import { z } from 'zod';
import type { Cookie, Page, Request, Response } from 'playwright-core';
import type { FullConfig } from '@/config';
import type { Response as ToolResponse } from '@/response';
import type { Context } from '@/browser/context';
import type { Tab } from '@/browser/tab';
import { observations, measure } from '@/utils/telemetry';
import { rejectOnAbort } from '@/utils/timeout';
import { truncateDataUrls } from '@/utils/dataUrl';
import { errorMessage, logUnhandledError } from '@/utils/log';
import { isHttpUrl } from '@/utils/url/httpUrl';
import { isUrlAllowedByOriginPolicy } from '@/utils/url/originPolicy';
import { HtmlPatternGroups } from '@/utils/crawl/htmlPatterns';
import { extractSitemapPages } from '@/utils/crawl/sitemap';
import { selectRepresentativeUrls } from '@/utils/crawl/representativeUrls';
import { defineTabTool, navigationWaitUntil } from '@/tools/tool';
import { orNone, reserveReportPath, writeJsonReport } from '@/tools/audits/report';
import {
  assertRuleOptionsValid,
  axeReportOptions,
  axeScanOptions,
  axeScanSchema,
  prepareAxeResults,
  runAxeScan,
  summarizeAxeViolations,
  unscannedFrameLines,
  type AxeNode,
  type AxeViolation,
} from '@/tools/audits/axe';

type CrawlItem = { url: string; depth: number; discoveredFrom: string | null };
type PageScanStatus = 'scanned' | 'error' | 'skipped';
type PageReport = CrawlItem & {
  auditedUrl: string | null;
  title: string;
  status: PageScanStatus;
  error: string | null;
  skipReason: string | null;
  summary: ReturnType<typeof summarizeAxeViolations> | null;
  violations: AxeViolation[];
  incomplete: AxeViolation[];
  unscannedFrames: string[];
  ruleWarning?: string;
};
type SummaryViolation = Omit<AxeViolation, 'nodes'> & {
  pagesAffected: string[];
  totalOccurrences: number;
  uniqueOccurrences: number;
  similarPatterns: number;
  similarPatternsCapped: boolean;
  sampleNodes: (AxeNode & { pageUrl: string })[];
};
type ViolationAggregate = {
  rule: Omit<AxeViolation, 'nodes'>;
  pagesAffected: Set<string>;
  totalOccurrences: number;
  fingerprints: Set<string>;
  patterns: HtmlPatternGroups<SummaryViolation['sampleNodes'][number]>;
};
type RepresentativeSelection = { candidates: number; selected: number; complete: boolean };
type ListedPage = Pick<CrawlItem, 'url' | 'discoveredFrom'>;
type SessionLoss = { url: string; cookies: string[]; concurrentUrls?: string[] };

const impactPriority: Record<string, number> = { critical: 0, serious: 1, moderate: 2, minor: 3, unknown: 4 };
const progressVerbs: Record<PageScanStatus, string> = { scanned: 'Scanned', error: 'Failed', skipped: 'Skipped' };
const defaultSettleMs = 250;

const auditSiteSchema = z.object({
  startUrl: z.string().optional().describe('URL to start the crawl from. Defaults to the current tab URL.'),
  strategy: z.enum(['links', 'nav', 'sitemap', 'provided']).default('links').describe('How to discover pages to scan.'),
  urls: z.array(z.string()).optional().describe('Explicit URL list when strategy is "provided".'),
  sitemapUrl: z.string().optional().describe('URL of the sitemap to fetch when strategy is "sitemap".'),
  maxPages: z.number().int().min(1).max(200).default(25).describe('Maximum pages to scan.'),
  maxDepth: z.number().int().min(0).max(5).default(2).describe('Maximum crawl depth for link strategy.'),
  pageSelection: z.enum(['discovery', 'representative']).default('discovery').describe('Which URLs fill maxPages when strategy is "sitemap" or "provided" lists more. "discovery" takes them in listed order; "representative" builds a tree of URL templates (host, path, query; id-like parts masked). Every branch of a group gets a page when its share of the budget covers its branches (so every top-level section is scanned when maxPages is at least their number); the rest go by exact k-median, which favors populous groups.'),
  sameOriginOnly: z.boolean().default(true).describe('Restrict crawl to the start origin/host.'),
  includeSubdomains: z.boolean().default(false).describe('When sameOriginOnly=true, allow the start hostname and its subdomains on any port using the same protocol. Ignored when sameOriginOnly=false.'),
  excludePathPatterns: z.array(z.string()).default(['logout|signout']).describe('Regex patterns applied to pathname+query. Avoid complex nested quantifiers to prevent performance issues.'),
  ignoreQueryParams: z.array(z.string()).default(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'fbclid']).describe('Query parameters dropped during URL normalization.'),
  includeIncomplete: z.boolean().default(true).describe('Also collect Axe "incomplete" results — checks Axe could not decide automatically. They are reported separately from violations.'),
  waitUntil: navigationWaitUntil,
  waitAfterNavigationMs: z.number().int().min(0).max(5000).optional().describe('Fixed wait before discovering links and scanning. Omit to wait up to 250 ms, finishing early when a server-launched crawl tab is idle. Set 250 for the full delay or 0 to skip it.'),
  concurrency: z.number().int().min(1).max(8).default(4).describe('Pages audited at the same time, each in its own temporary tab. Discovered links are queued in visit order, so the same pages are chosen as with 1. Use 1 when pages depend on sessionStorage set by earlier crawled pages, or to pin a lost session cookie on exactly one page.'),
  ...axeScanSchema.shape,
}).superRefine((value, ctx) => {
  if (value.strategy === 'provided' && !value.urls?.length)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['urls'], message: 'urls is required when strategy="provided"' });
  if (value.pageSelection === 'representative' && value.strategy !== 'sitemap' && value.strategy !== 'provided')
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['pageSelection'], message: 'pageSelection="representative" requires strategy="sitemap" or strategy="provided"' });
});

type AuditSiteParams = z.output<typeof auditSiteSchema> & { waitAfterNavigationMs: number; smartSettle: boolean };

function resolveStartUrl(params: AuditSiteParams, activeTabUrl: string): URL {
  if (params.startUrl === undefined && params.strategy === 'provided') {
    for (const rawUrl of params.urls ?? []) {
      const candidate = URL.parse(rawUrl);
      if (candidate && isHttpUrl(candidate))
        return candidate;
    }
  }
  const value = params.startUrl ?? activeTabUrl;
  const startUrl = URL.parse(value);
  if (!startUrl)
    throw new Error(`Invalid start URL "${value}". Provide params.startUrl with an absolute http(s) URL or navigate the active tab (currently "${activeTabUrl}") first.`);
  if (!isHttpUrl(startUrl))
    throw new Error(`Start URL must use http:// or https://. Received "${value}" (active tab: "${activeTabUrl}").`);
  return startUrl;
}

function createCrawlScope(startUrl: URL, params: AuditSiteParams) {
  const ignoredParams = new Set(params.ignoreQueryParams.map(param => param.toLowerCase()));
  const excludePatterns = params.excludePathPatterns.map((pattern, index) => {
    if (pattern.length > 200)
      throw new Error(`excludePathPatterns[${index}] is too long (${pattern.length}). Maximum supported length is 200.`);
    try {
      return new RE2(pattern, 'i');
    } catch (error) {
      throw new Error(`Invalid regex in excludePathPatterns[${index}] ("${pattern}"): ${errorMessage(error)}`, { cause: error });
    }
  });
  const allowsOrigin = (url: URL): boolean => {
    if (!params.sameOriginOnly)
      return true;
    if (!params.includeSubdomains)
      return url.origin === startUrl.origin;
    return (url.hostname === startUrl.hostname || url.hostname.endsWith(`.${startUrl.hostname}`)) && url.protocol === startUrl.protocol;
  };
  const excludesPath = (url: URL) => excludePatterns.some(pattern => pattern.test(url.pathname + url.search));
  return {
    startUrl,
    assertIncludes: (url: URL, description: string) => {
      if (!allowsOrigin(url) || excludesPath(url))
        throw new Error(`${description} is outside the allowed crawl scope (start origin ${startUrl.origin}).`);
    },
    admit: (rawUrl: string): string | null => {
      const url = URL.parse(rawUrl, startUrl);
      if (!url || !isHttpUrl(url))
        return null;
      url.hash = '';
      for (const key of [...url.searchParams.keys()]) {
        if (ignoredParams.has(key.toLowerCase()))
          url.searchParams.delete(key);
      }
      url.searchParams.sort();
      return allowsOrigin(url) && !excludesPath(url) ? url.toString() : null;
    },
  };
}

type CrawlScope = ReturnType<typeof createCrawlScope>;

function createFrontier(scope: CrawlScope, maxPages: number) {
  const queue: CrawlItem[] = [];
  const seen = new Set<string>();
  const state = { queue, skippedUrls: 0, representativeSelection: null as RepresentativeSelection | null };
  const admitUnseen = (rawUrl: string): string | null => {
    const url = scope.admit(rawUrl);
    if (!url || seen.has(url)) {
      state.skippedUrls++;
      return null;
    }
    return url;
  };
  const enqueue = (pages: string[] | ListedPage[], depth = 0, discoveredFrom: string | null = null) => {
    for (let index = 0; index < pages.length; index++) {
      if (seen.size >= maxPages) {
        state.skippedUrls += pages.length - index;
        return;
      }
      const raw = pages[index];
      const page = typeof raw === 'string' ? { url: raw, discoveredFrom } : raw;
      const url = admitUnseen(page.url);
      if (!url)
        continue;
      queue.push({ url, depth, discoveredFrom: page.discoveredFrom });
      seen.add(url);
    }
  };
  const enqueueListed = (pages: string[] | ListedPage[], pageSelection: AuditSiteParams['pageSelection']) => {
    if (pageSelection !== 'representative')
      return enqueue(pages);
    const candidates = new Map<string, string | null>();
    for (const raw of pages) {
      const { url, discoveredFrom } = typeof raw === 'string' ? { url: raw, discoveredFrom: null } : raw;
      const admitted = admitUnseen(url);
      if (!admitted)
        continue;
      if (candidates.has(admitted))
        state.skippedUrls++;
      else
        candidates.set(admitted, discoveredFrom);
    }
    const { urls: selected, complete } = selectRepresentativeUrls([...candidates.keys()], maxPages);
    state.skippedUrls += candidates.size - selected.length;
    enqueue(selected.map(url => ({ url, discoveredFrom: candidates.get(url) ?? null })));
    state.representativeSelection = { candidates: candidates.size, selected: selected.length, complete };
  };
  return { state, enqueue, enqueueListed };
}

function parseSitemapUrl(input: string, base: URL, scope: CrawlScope, config: FullConfig): string {
  const url = URL.parse(input, base);
  if (!url)
    throw new Error(`Invalid sitemap URL "${input}".`);
  if (!isHttpUrl(url))
    throw new Error(`Sitemap URL must use http:// or https://. Received "${input}".`);
  if (url.username || url.password)
    throw new Error('Sitemap URL must not contain credentials.');
  scope.assertIncludes(url, `Sitemap URL "${input}"`);
  if (!isUrlAllowedByOriginPolicy(config.network, url.href))
    throw new Error(`Sitemap URL "${input}" is blocked by the server network policy.`);
  url.hash = '';
  return url.href;
}

function aggregateIntoSummary(summaryByRuleId: Map<string, ViolationAggregate>, violations: AxeViolation[], pageUrl: string) {
  for (const { nodes, ...rule } of violations) {
    let summary = summaryByRuleId.get(rule.id);
    if (!summary) {
      summary = { rule: { ...rule, tags: [...rule.tags] }, pagesAffected: new Set(), totalOccurrences: 0, fingerprints: new Set(), patterns: new HtmlPatternGroups(50, 500) };
      summaryByRuleId.set(rule.id, summary);
    }
    summary.pagesAffected.add(pageUrl);
    summary.totalOccurrences += nodes.length;
    for (const node of nodes) {
      const normalizedHtml = node.html.replace(/\s+/g, ' ').trim();
      const fingerprint = createHash('sha256').update(normalizedHtml, 'utf16le').digest('base64');
      if (summary.fingerprints.has(fingerprint))
        continue;
      summary.fingerprints.add(fingerprint);
      summary.patterns.add(normalizedHtml, { pageUrl, target: [...node.target], html: node.html, failureSummary: node.failureSummary });
    }
  }
}

function toSortedSummaryViolations(summaryByRuleId: Map<string, ViolationAggregate>): SummaryViolation[] {
  return [...summaryByRuleId.values()].map(summary => {
    const patterns = summary.patterns.summarize(3);
    return {
      ...summary.rule,
      pagesAffected: [...summary.pagesAffected],
      totalOccurrences: summary.totalOccurrences,
      uniqueOccurrences: summary.fingerprints.size,
      similarPatterns: patterns.count,
      similarPatternsCapped: patterns.capped,
      sampleNodes: patterns.samples,
    };
  }).sort((a, b) =>
    impactPriority[a.impact ?? 'unknown'] - impactPriority[b.impact ?? 'unknown']
    || b.pagesAffected.length - a.pagesAffected.length);
}

function selectViolationWitnesses(pages: PageReport[]) {
  const candidates = pages.flatMap(page => page.status === 'scanned' ? [{ url: page.url, remaining: new Set(page.violations.map(violation => violation.id)) }] : []);
  const witnesses: { url: string; newRuleIds: string[] }[] = [];
  while (candidates.length) {
    const best = candidates.reduce((a, b) => b.remaining.size > a.remaining.size ? b : a);
    if (!best.remaining.size)
      break;
    const newRuleIds = [...best.remaining].sort();
    witnesses.push({ url: best.url, newRuleIds });
    for (const candidate of candidates) {
      for (const id of newRuleIds)
        candidate.remaining.delete(id);
    }
  }
  return witnesses;
}

const openDialog = (tab: Tab) => tab.modalStates().find(state => state.type === 'dialog');

function watchForDialog(tab: Tab, requestedUrl: string) {
  const page = tab.page;
  const withoutFragment = (url: string) => url.split('#')[0];
  const requested = withoutFragment(new URL(requestedUrl).href);
  let navResponse: Response | undefined;
  let committed = false;
  let fired = false;
  let raisedByOutgoing = false;
  const hasOutgoing = tab.url() !== 'about:blank';
  let navMayHaveStarted = false;

  const onResponse = (response: Response) => {
    const req = response.request();
    if (!req.isNavigationRequest() || response.frame() !== page.mainFrame())
      return;
    for (let hop: Request | null = req; hop; hop = hop.redirectedFrom()) {
      if (withoutFragment(hop.url()) === requested) {
        navResponse = response;
        return;
      }
    }
  };
  page.on('response', onResponse);

  const { promise: failed, reject } = Promise.withResolvers<never>();
  const listener = (state: { type: string; description: string }) => {
    if (state.type !== 'dialog')
      return;
    fired = true;
    raisedByOutgoing = !navMayHaveStarted || (hasOutgoing && !committed);
    const named = truncateDataUrls(state.description);
    reject(new Error(`The page opened a dialog that the crawl does not answer, so it was not audited: ${named.length > 200 ? `${named.slice(0, 200)}…` : named}`));
  };
  const present = openDialog(tab);
  if (present)
    listener(present);
  else
    tab.on('modalState', listener);
  failed.catch(() => {});

  const initScript = page.addInitScript(({ onNewDocument }) => {
    if (window === window.top)
      void onNewDocument(location.href).catch(() => {});
  }, {
    onNewDocument: async (url: string) => {
      if (navResponse && !navResponse.request().redirectedTo() && withoutFragment(url) === withoutFragment(navResponse.url()))
        committed = true;
    },
  }, { exposeFunctions: true });
  initScript.catch(() => {});

  return {
    ready: (tracking?: Promise<void>) => Promise.race([Promise.all([initScript, tracking]).then(() => { navMayHaveStarted = true; }), failed]),
    guard: <T>(work: Promise<T>): Promise<T> => Promise.race([work, failed]),
    fired: () => fired,
    raisedByOutgoingDocument: () => raisedByOutgoing,
    stop: async (signal?: AbortSignal) => {
      if (!fired) {
        const disposal = initScript.then(script => script.dispose()).catch(logUnhandledError);
        await rejectOnAbort(() => Promise.race([disposal, failed]), signal).catch(() => {});
      }
      page.off('response', onResponse);
      if (!present)
        tab.off('modalState', listener);
    },
  };
}

const cookieIdentity = (cookie: Cookie) => JSON.stringify([cookie.name, cookie.domain, cookie.path, cookie.partitionKey]);

// The same rules as the URL filter of BrowserContext.cookies(), which cannot be asked about a cookie that is gone.
function cookieMatchesUrl({ domain, path, secure }: Cookie, { hostname, pathname, protocol }: URL): boolean {
  const local = /^(?:localhost|.*\.localhost|\[::1\]|127\.\d+\.\d+\.\d+)$/.test(hostname);
  return (hostname === domain || (domain.startsWith('.') && `.${hostname}`.endsWith(domain)))
    && (pathname === path || pathname.startsWith(path.endsWith('/') ? path : `${path}/`))
    && (!secure || protocol === 'https:' || local);
}

async function createSessionLossDetector(page: Page, scopeUrls: string[], signal?: AbortSignal) {
  const readCookies = async (target: Page) => new Map((await rejectOnAbort(() => target.context().cookies().catch(() => {
    throw new Error('Site audit stopped: could not read browser cookies to monitor session loss.');
  }), signal)).map(cookie => [cookieIdentity(cookie), cookie]));
  const baseline = await readCookies(page);
  const scope = new Set(scopeUrls);
  const activeSinceCheck = new Map<number, string>();
  const inFlight = new Set<number>();
  const losses: { url: string; cookies: Cookie[]; concurrentUrls: string[] }[] = [];
  let checks: Promise<void> = Promise.resolve();

  return {
    // A redirect can widen the scope after the loss was seen, so the scope is applied only here.
    losses: (): SessionLoss[] => {
      const urls = [...scope].map(url => new URL(url));
      return losses.flatMap(({ url, cookies, concurrentUrls }) => {
        const names = [...new Set(cookies.filter(cookie => urls.some(scopeUrl => cookieMatchesUrl(cookie, scopeUrl))).map(cookie => cookie.name))];
        return names.length ? [{ url, cookies: names, ...(concurrentUrls.length && { concurrentUrls }) }] : [];
      });
    },
    widenScope: (cookieUrl: string) => { scope.add(cookieUrl); },
    pageStarted: (seq: number, url: string) => { inFlight.add(seq); activeSinceCheck.set(seq, url); },
    pageFinished: (seq: number) => { inFlight.delete(seq); },
    check: (targetPage: Page, seq: number, url: string, finished: boolean) => {
      const next = checks.then(async () => {
        const activeDuringWindow = [...activeSinceCheck];
        if (baseline.size) {
          const current = await readCookies(targetPage);
          const now = Date.now();
          const gone = [...baseline].filter(([id]) => !current.has(id));
          const missing = gone.filter(([, cookie]) => !(cookie.expires > 0 && cookie.expires * 1000 <= now));
          if (missing.length) {
            const concurrentUrls = activeSinceCheck.entries().filter(([other]) => other !== seq).map(([, activeUrl]) => activeUrl).toArray();
            losses.push({ url, cookies: missing.map(([, cookie]) => cookie), concurrentUrls });
          }
          for (const [id] of gone)
            baseline.delete(id);
          for (const [id, cookie] of current) {
            if (baseline.has(id))
              baseline.set(id, cookie);
          }
        }
        if (finished)
          inFlight.delete(seq);
        for (const [other] of activeDuringWindow) {
          if (!inFlight.has(other))
            activeSinceCheck.delete(other);
        }
      });
      checks = next.catch(() => {});
      return next;
    },
  };
}

async function seedFrontier(frontier: ReturnType<typeof createFrontier>, scope: CrawlScope, params: AuditSiteParams, context: Context, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (params.strategy === 'provided')
    return frontier.enqueueListed(params.urls ?? [], params.pageSelection);
  if (params.strategy === 'sitemap') {
    const { browser } = context.config;
    if (browser.remoteEndpoint || browser.cdpEndpoint || context.sharesExternalBrowserContext())
      throw new Error('Sitemap fetches run on the MCP host and do not support remoteEndpoint, cdpEndpoint, --extension, browser_connect providers, or custom contexts from createConnection(config, contextGetter). Use the provided URL strategy instead.');
    if (browser.launchOptions.proxy || browser.contextOptions.proxy)
      throw new Error('Sitemap fetches do not support browser proxies. Use the provided URL strategy when a proxy is required.');
    const validateUrl = (input: string, base: URL) => parseSitemapUrl(input, base, scope, context.config);
    const sitemapUrl = validateUrl(params.sitemapUrl ?? new URL('sitemap.xml', scope.startUrl).toString(), scope.startUrl);
    return frontier.enqueueListed(await extractSitemapPages(sitemapUrl, validateUrl, signal), params.pageSelection);
  }
  frontier.enqueue([scope.startUrl.toString()]);
}

async function scanCrawledPage(
  visit: { tab: Tab; item: CrawlItem; report: PageReport; dialogWatch: ReturnType<typeof watchForDialog>; session: Awaited<ReturnType<typeof createSessionLossDetector>> },
  scope: CrawlScope,
  params: AuditSiteParams,
  commitLinks: (links: string[]) => void,
  signal?: AbortSignal
) {
  const { tab, item, report, dialogWatch, session } = visit;
  await rejectOnAbort(() => dialogWatch.ready(params.smartSettle ? tab.trackPendingWork() : undefined), signal);
  const outcome = await rejectOnAbort(() => dialogWatch.guard(measure('page.navigate', () => tab.navigate(item.url, { waitUntil: params.waitUntil }))), signal);
  if (outcome === 'download') {
    report.status = 'skipped';
    report.skipReason = 'The URL started a file download instead of loading a document, so there was no page to audit.';
    return null;
  }
  if (params.waitAfterNavigationMs > 0) {
    const settle = () => params.smartSettle ? tab.waitForIdle(params.waitAfterNavigationMs) : tab.waitForTimeout(params.waitAfterNavigationMs);
    await rejectOnAbort(() => dialogWatch.guard(measure('page.ready', settle, true)), signal);
  }

  const reachedUrl = tab.url();
  const admittedUrl = scope.admit(reachedUrl);
  if (!admittedUrl)
    throw new Error(`Requested URL "${item.url}" reached "${truncateDataUrls(reachedUrl)}", which is outside the allowed crawl scope or matches excludePathPatterns. The destination was not audited.`);
  session.widenScope(admittedUrl);

  let linkSelector = '';
  if (params.strategy === 'links' && item.depth < params.maxDepth)
    linkSelector = 'a[href]';
  else if (params.strategy === 'nav' && item.depth === 0)
    linkSelector = 'nav a[href], header a[href], [role="navigation"] a[href]';
  const { title, links } = await rejectOnAbort(() => dialogWatch.guard(tab.page.evaluate(selector => ({
    title: document.title,
    links: selector ? Array.from(document.querySelectorAll(selector)).flatMap(anchor => {
      const href = anchor.getAttribute('href');
      const url = href === null ? null : URL.parse(href, anchor.baseURI);
      return url ? [url.href] : [];
    }) : [],
  }), linkSelector)), signal);
  signal?.throwIfAborted();
  report.title = title;
  commitLinks(links);

  const axeResult = await rejectOnAbort(() => dialogWatch.guard(runAxeScan(tab.page, axeScanOptions(params))), signal);
  signal?.throwIfAborted();
  const violations = prepareAxeResults(axeResult.violations, params.maxNodesPerViolation);
  report.unscannedFrames = axeResult.unscannedFrames;
  report.ruleWarning = axeResult.ruleWarning;
  report.violations = violations.trimmed;
  report.summary = summarizeAxeViolations(violations.deduped);
  const incomplete = params.includeIncomplete ? prepareAxeResults(axeResult.incomplete, params.maxNodesPerViolation) : null;
  report.incomplete = incomplete?.trimmed ?? [];
  report.status = 'scanned';
  report.auditedUrl = axeResult.url;
  await observations.getStore()?.page(tab.page, false, report.summary);
  return { violations: violations.deduped, incomplete: incomplete?.deduped ?? null };
}

async function runSiteCrawl(setup: { context: Context; params: AuditSiteParams; scope: CrawlScope; frontier: ReturnType<typeof createFrontier>; response: ToolResponse; signal?: AbortSignal }) {
  const { context, params, scope, frontier, response, signal } = setup;
  const firstTab = await context.newTab();
  let session: Awaited<ReturnType<typeof createSessionLossDetector>>;
  try {
    session = await createSessionLossDetector(firstTab.page, frontier.state.queue.map(item => item.url), signal);
  } catch (error) {
    await context.closeTabIfOpen(firstTab).catch(logUnhandledError);
    throw error;
  }

  const workers = Array.from({ length: Math.min(params.concurrency, params.maxPages) }, (_, i) => ({ tab: i === 0 ? firstTab : undefined, abandoned: false }));
  const retiredTabs: Tab[] = [];
  const pages: PageReport[] = [];
  const crawlTabRestarts: { url: string }[] = [];
  const pageFindings = new Map<PageReport, { violations: AxeViolation[]; incomplete: AxeViolation[] | null }>();
  const pendingCommits = new Map<number, { links: string[]; depth: number; discoveredFrom: string }>();
  const commitWaiters: (() => void)[] = [];
  const failures: unknown[] = [];
  let dequeued = 0;
  let committed = 0;
  let processedPages = 0;

  const wakeWaiters = () => {
    for (const wake of commitWaiters.splice(0))
      wake();
  };

  const attemptPage = async (worker: typeof workers[number], item: CrawlItem, seq: number, commitLinks: (links: string[]) => void, allowRetry = true): Promise<'done' | 'retry'> => {
    const report: PageReport = {
      url: item.url, auditedUrl: null, title: '', depth: item.depth, discoveredFrom: item.discoveredFrom,
      status: 'error', error: null, skipReason: null, summary: null, violations: [], incomplete: [], unscannedFrames: [],
    };
    pages[seq] = report;
    worker.tab ??= await context.newTab();
    session.widenScope(item.url);
    if (worker.abandoned || openDialog(worker.tab)) {
      const frozenTab = worker.tab;
      worker.abandoned = false;
      retiredTabs.push(frozenTab);
      worker.tab = await context.newTab();
      crawlTabRestarts.push({ url: item.url });
      await context.closeTabIfOpen(frozenTab).catch(logUnhandledError);
    }
    const tab = worker.tab;
    const urlBefore = tab.url();
    const dialogWatch = watchForDialog(tab, item.url);
    let retry = false;
    try {
      const findings = await measure('page.scan', () => scanCrawledPage({ tab, item, report, dialogWatch, session }, scope, params, commitLinks, signal), true);
      if (findings)
        pageFindings.set(report, findings);
      else
        frontier.state.skippedUrls++;
    } catch (error) {
      signal?.throwIfAborted();
      retry = allowRetry && dialogWatch.raisedByOutgoingDocument();
      if (!retry) {
        report.status = 'error';
        report.error = errorMessage(error);
      }
    } finally {
      await dialogWatch.stop(signal);
      worker.abandoned = dialogWatch.fired();
      if (!signal?.aborted) {
        const reachedUrl = tab.url();
        let url = item.url;
        if (dialogWatch.raisedByOutgoingDocument())
          url = urlBefore;
        else if (reachedUrl !== urlBefore && /^https?:\/\//i.test(reachedUrl))
          url = reachedUrl;
        // A navigation that failed can still have reached its destination.
        const admittedUrl = scope.admit(url);
        if (admittedUrl)
          session.widenScope(admittedUrl);
        await session.check(tab.page, seq, url, !retry);
      }
      if (!retry && !signal?.aborted) {
        processedPages++;
        await response.reportProgress({ progress: processedPages, total: params.maxPages, message: `${progressVerbs[report.status]} page ${processedPages}/${params.maxPages}: ${item.url}` });
      }
    }
    return retry ? 'retry' : 'done';
  };

  const runWorker = async (worker: typeof workers[number]) => {
    while (!failures.length) {
      signal?.throwIfAborted();
      const item = frontier.state.queue.shift();
      if (!item) {
        if (committed === dequeued)
          return;
        await rejectOnAbort(() => new Promise<void>(resolve => commitWaiters.push(resolve)), signal);
        continue;
      }
      const seq = dequeued++;
      let didCommit = false;
      const commitLinks = (links: string[]) => {
        if (didCommit)
          return;
        didCommit = true;
        pendingCommits.set(seq, { links, depth: item.depth + 1, discoveredFrom: item.url });
        for (let next = pendingCommits.get(committed); next; next = pendingCommits.get(committed)) {
          pendingCommits.delete(committed++);
          frontier.enqueue(next.links, next.depth, next.discoveredFrom);
        }
        wakeWaiters();
      };
      session.pageStarted(seq, item.url);
      try {
        if (await attemptPage(worker, item, seq, commitLinks) === 'retry')
          await attemptPage(worker, item, seq, commitLinks, false);
      } finally {
        session.pageFinished(seq);
        commitLinks([]);
      }
    }
  };

  try {
    await Promise.all(workers.map(worker => runWorker(worker).catch(error => {
      failures.push(error);
      wakeWaiters();
    })));
    if (failures.length)
      throw failures[0];
  } finally {
    for (const tab of [...workers.map(worker => worker.tab), ...retiredTabs]) {
      if (tab)
        await context.closeTabIfOpen(tab).catch(logUnhandledError);
    }
  }

  const violations = new Map<string, ViolationAggregate>();
  const incomplete = new Map<string, ViolationAggregate>();
  for (const page of pages) {
    const findings = pageFindings.get(page);
    if (!findings)
      continue;
    aggregateIntoSummary(violations, findings.violations, page.url);
    if (findings.incomplete)
      aggregateIntoSummary(incomplete, findings.incomplete, page.url);
  }
  return { pages, crawlTabRestarts, sessionLosses: session.losses(), violations: toSortedSummaryViolations(violations), incomplete: toSortedSummaryViolations(incomplete) };
}

const topSummaryEntries = (violations: SummaryViolation[]) => violations.slice(0, 5).map(violation => ({
  id: violation.id, impact: violation.impact ?? null, pagesAffected: violation.pagesAffected.length, totalOccurrences: violation.totalOccurrences,
  similarPatterns: violation.similarPatterns, similarPatternsCapped: violation.similarPatternsCapped, helpUrl: violation.helpUrl,
}));

const summarizeTopViolations = (violations: SummaryViolation[], count: number) => violations.slice(0, count).map(violation =>
  `- ${violation.id} (${violation.impact ?? 'unknown'}): ${violation.pagesAffected.length} pages, ${violation.totalOccurrences} nodes, ${violation.similarPatterns} ${violation.similarPatterns === 1 ? 'pattern' : 'patterns'}${violation.similarPatternsCapped ? ' (partial)' : ''}`);

const auditSite = defineTabTool({
  capability: 'core',
  schema: {
    name: 'audit_site',
    title: 'Audit multiple pages',
    description: 'Crawl internal pages and aggregate accessibility violations across the site.',
    inputSchema: auditSiteSchema,
    type: 'destructive',
  },
  handle: async (tab, input, response, signal) => {
    signal?.throwIfAborted();
    const context = response.context;
    const params = {
      ...input,
      waitAfterNavigationMs: input.waitAfterNavigationMs ?? defaultSettleMs,
      smartSettle: input.waitAfterNavigationMs === undefined && context.ownsBrowser,
    };
    assertRuleOptionsValid(axeScanOptions(params));
    const reportPath = await reserveReportPath(context, response, params.reportFile, 'audit-site');
    const scanStartedAt = Date.now();
    const startUrl = resolveStartUrl(params, tab.url());
    const scope = createCrawlScope(startUrl, params);
    const frontier = createFrontier(scope, params.maxPages);
    await seedFrontier(frontier, scope, params, context, signal);

    signal?.throwIfAborted();
    await response.reportProgress({ progress: 0, total: params.maxPages, message: `Initialized site audit with ${frontier.state.queue.length} queued URL(s).` });

    signal?.throwIfAborted();
    let crawl: Awaited<ReturnType<typeof runSiteCrawl>>;
    try {
      crawl = await runSiteCrawl({ context, params, scope, frontier, response, signal });
    } finally {
      await context.selectTabIfOpen(tab).catch(logUnhandledError);
    }

    signal?.throwIfAborted();
    const { pages, sessionLosses, crawlTabRestarts } = crawl;
    const pagesWithUnscannedFrames = pages.filter(page => page.unscannedFrames.length);
    const pagesWithoutRules = pages.filter(page => page.ruleWarning);
    const scannedPagesByViolations = pages.filter(page => page.status === 'scanned').sort((a, b) => (b.summary?.totalRules ?? 0) - (a.summary?.totalRules ?? 0));
    const summary = {
      violationWitnessPages: selectViolationWitnesses(pages),
      totals: {
        scannedPages: scannedPagesByViolations.length,
        erroredPages: pages.filter(page => page.status === 'error').length,
        skippedUrls: frontier.state.skippedUrls,
        queuedUrls: pages.length,
      },
      violations: crawl.violations,
      incomplete: crawl.incomplete,
    };

    const report = {
      version: 'v2',
      metadata: {
        startUrl: startUrl.toString(),
        strategy: params.strategy,
        options: {
          maxPages: params.maxPages,
          maxDepth: params.maxDepth,
          pageSelection: params.pageSelection,
          sameOriginOnly: params.sameOriginOnly,
          includeSubdomains: params.includeSubdomains,
          excludePathPatterns: params.excludePathPatterns,
          ignoreQueryParams: params.ignoreQueryParams,
          ...axeReportOptions(params),
          waitUntil: params.waitUntil,
          waitAfterNavigationMs: params.waitAfterNavigationMs,
          smartSettle: params.smartSettle,
          concurrency: params.concurrency,
        },
        startedAt: new Date(scanStartedAt).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - scanStartedAt,
      },
      pages,
      summary,
      representativeSelection: frontier.state.representativeSelection,
      sessionLosses,
      crawlTabRestarts,
    };

    response.deleteFileOnError(reportPath);
    const reportResource = await writeJsonReport(response, reportPath, report, {
      name: 'audit-site-report',
      title: 'Audit site JSON report',
      description: 'Aggregated JSON report for the site accessibility crawl.',
    });
    signal?.throwIfAborted();

    const sel = frontier.state.representativeSelection;
    const markdown = [
      ...(pagesWithoutRules.length ? [`${pagesWithoutRules[0].ruleWarning} Affected pages: ${pagesWithoutRules.length}.`, ''] : []),
      ...unscannedFrameLines(pagesWithUnscannedFrames.map(page => `${page.url}: ${page.unscannedFrames.join(', ')}`), { unit: 'page(s)', maxEntries: 10, trailingLines: [''] }),
      ...(sessionLosses.length ? [
        ...sessionLosses.map(loss => `WARNING: cookie(s) ${loss.cookies.join(', ')} present when the crawl started disappeared while loading ${loss.url}${loss.concurrentUrls ? `, or one of the pages loading at the same time: ${loss.concurrentUrls.join(', ')}` : ''}.`),
        'If one of these was a session cookie, pages scanned after the URL that dropped it were audited as a signed-out user. Add that URL to excludePathPatterns, sign in again, and re-run.',
        '',
      ] : []),
      ...(crawlTabRestarts.length ? [
        ...crawlTabRestarts.map(restart => `WARNING: a dialog froze the crawl tab, so the crawl continued in a fresh tab from ${restart.url}.`),
        'Per-tab state such as sessionStorage from earlier pages was not carried over; if the site keeps its session there, pages from that URL on may have been audited in a different session.',
        '',
      ] : []),
      ...(sel ? [sel.complete
        ? `Representative selection: queued ${sel.selected} of ${sel.candidates} listed URLs, spread across site sections and URL templates.`
        : `WARNING: representative selection exceeded its work budget for ${sel.candidates} listed URLs, so the first ${sel.selected} in listed order were queued instead of a spread across site sections and URL templates.`] : []),
      ...(params.waitUntil === 'domcontentloaded' ? ['Navigation waited for DOMContentLoaded, not full load. Late content and links may be missing.'] : []),
      `Scanned pages: ${summary.totals.scannedPages}`,
      `Errored pages: ${summary.totals.erroredPages}`,
      `Skipped URLs: ${summary.totals.skippedUrls}`,
      '',
      'Top violations by pages affected:',
      ...orNone(summarizeTopViolations(summary.violations, 10)),
      ...(params.includeIncomplete ? ['', 'Top incomplete (needs review — verify these on the page):', ...orNone(summarizeTopViolations(summary.incomplete, 10))] : []),
      '',
      'Per-page summary (top 20 by violation count):',
      ...orNone(scannedPagesByViolations.slice(0, 20).map(page => `- ${page.url}: ${page.summary?.totalRules ?? 0} violations, ${page.summary?.totalNodes ?? 0} nodes`)),
      '',
      `JSON report: ${reportResource.path}`,
    ].join('\n');

    response.addCode('// Crawled pages in a temporary tab and aggregated Axe violations.');
    response.addResult(markdown, {
      kind: 'audit_site',
      version: 'v2',
      report: reportResource,
      crawl: { startUrl: report.metadata.startUrl, strategy: report.metadata.strategy, durationMs: report.metadata.durationMs },
      totals: summary.totals,
      representativeSelection: report.representativeSelection,
      sessionLosses,
      crawlTabRestarts,
      pagesWithoutRules: pagesWithoutRules.map(page => page.url),
      pagesWithUnscannedFrames: pagesWithUnscannedFrames.map(page => ({ url: page.url, unscannedFrames: page.unscannedFrames })),
      violationWitnessPages: summary.violationWitnessPages,
      topViolations: topSummaryEntries(summary.violations),
      topIncomplete: topSummaryEntries(summary.incomplete),
      topPages: scannedPagesByViolations.slice(0, 5).map(page => ({
        url: page.url, auditedUrl: page.auditedUrl, title: page.title, totalViolations: page.summary?.totalRules ?? 0, totalNodes: page.summary?.totalNodes ?? 0,
      })),
    });
  },
});

export default [auditSite];
