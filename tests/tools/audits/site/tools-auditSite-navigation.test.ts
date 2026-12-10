import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as axe from '../../../../src/tools/audits/axe.js';
import { createAxeResult, createHarness, tool, resetAuditSiteMocks } from './auditSiteHarness.js';

describe('audit_site navigation commits', () => {
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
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
});
