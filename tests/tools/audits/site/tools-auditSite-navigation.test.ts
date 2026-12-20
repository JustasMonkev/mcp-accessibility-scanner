import { beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { mockCleanScan, createHarness, tool, resetAuditSiteMocks } from '@tests/tools/audits/site/auditSiteHarness';

describe('audit_site navigation commits', () => {
  let writeFileSpy: ReturnType<typeof resetAuditSiteMocks>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
  });

  const root = 'https://example.com/';
  const next = root + 'next';
  const canonical = root + 'canonical';
  const old = root + 'old';

  // Interrupt a load at a precise point in the response / commit sequence.
  // A dialog from the outgoing document must retry the URL on a fresh tab.
  async function interruptLoad(url: string, message: string, beforeDialog?: (harness: ReturnType<typeof createHarness>) => void) {
    const links = url === canonical ? [root + 'first', canonical] : [url];
    if (url === old)
      links.push(next);
    const harness = createHarness({ [root]: links, [next]: [], [canonical]: [] }, {
      redirectMap: { [root + 'first']: canonical },
    });
    const { crawlTab, context, response } = harness;
    const { navigate, replacement, tabs } = harness.queueReplacement();
    mockCleanScan();
    crawlTab.navigate.mockImplementation(async (requested: string) => {
      if (requested !== url)
        return navigate(requested);
      beforeDialog?.(harness);
      return harness.blockWithDialog(`["alert" dialog with message "${message}"]`);
    });

    await tool.handle(context, tool.schema.inputSchema.parse({
      strategy: 'links', maxPages: links.length + 1, maxDepth: 1, waitAfterNavigationMs: 0,
    }), response);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(tabs).toEqual([context.currentTabOrDie()]);
    return { report, replacement, links, url };
  }

  async function expectRetry(...args: Parameters<typeof interruptLoad>) {
    const { report, replacement, links, url } = await interruptLoad(...args);
    expect(replacement.navigate).toHaveBeenCalledWith(url, { waitUntil: 'load' });
    expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual(
        [root, ...links].map(url => [url, 'scanned']));
    expect(report.crawlTabRestarts).toEqual([{ url }]);
  }

  it('audits a same-URL reload again when the outgoing document raised its dialog before the commit', async () => {
    await expectRetry(canonical, 'Session ending');
  });

  it('does not count a same-document navigation by the outgoing page as the next page committing', async () => {
    await expectRetry(next, 'Saved', ({ emitPageEvent, mainFrame }) => {
      emitPageEvent('framenavigated', mainFrame);
    });
  });

  it("does not pair the next page's response with a same-document navigation by the outgoing page", async () => {
    await expectRetry(next, 'Saved', ({ emitPageEvent, mainFrame, navigationResponse }) => {
      emitPageEvent('framenavigated', mainFrame);
      emitPageEvent('response', navigationResponse(next));
      emitPageEvent('framenavigated', mainFrame);
    });
  });

  it('does not count a followed redirect as a commit when the outgoing page changes to its URL', async () => {
    await expectRetry(next, 'Outgoing', ({ emitPageEvent, mainFrame, navigationResponse, setCurrentUrl }) => {
      const redirect = navigationResponse(next);
      emitPageEvent('response', {
        ...redirect,
        status: () => 302,
        request: () => ({ ...redirect.request(), redirectedTo: () => ({ url: () => root + 'final' }) }),
      });
      setCurrentUrl(next);
      emitPageEvent('framenavigated', mainFrame);
    });
  });

  it('does not take a navigation the outgoing page started itself for the requested page committing', async () => {
    await expectRetry(next, 'Elsewhere', ({ emitPageEvent, mainFrame, navigationResponse, setCurrentUrl, emitNewDocument }) => {
      emitPageEvent('response', navigationResponse(root + 'elsewhere'));
      setCurrentUrl(root + 'elsewhere');
      emitPageEvent('framenavigated', mainFrame);
      emitNewDocument();
    });
  });

  it.each(['hash change', 'exact-URL history update'])('does not treat %s on a same-URL reload as a new document committing', async update => {
    await expectRetry(canonical, 'Session ending', ({ emitPageEvent, mainFrame, navigationResponse, setCurrentUrl }) => {
      emitPageEvent('response', navigationResponse(canonical));
      setCurrentUrl(canonical + (update === 'hash change' ? '#top' : ''));
      emitPageEvent('framenavigated', mainFrame);
    });
  });

  it('counts a commit whose redirect Location added a fragment as the new document', async () => {
    const { report, replacement } = await interruptLoad(old, 'Landing', ({ emitPageEvent, mainFrame, navigationResponse, setCurrentUrl, emitNewDocument }) => {
      emitPageEvent('response', navigationResponse(root + 'landing', old));
      setCurrentUrl(root + 'landing#section');
      emitPageEvent('framenavigated', mainFrame);
      emitNewDocument();
    });
    expect(replacement.navigate).not.toHaveBeenCalledWith(old, { waitUntil: 'load' });
    expect(report.pages.map((page: { url: string, status: string }) => [page.url, page.status])).toEqual([
      [root, 'scanned'], [old, 'error'], [next, 'scanned'],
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
      const landing = 'https://example.com/landing';
      const { context, response, crawlTab, queueReplacement, blockWithDialog, mainFrame, setCurrentUrl, emitPageEvent, emitNewDocument, navigationResponse } = createHarness({});
      const { navigate, replacement } = queueReplacement();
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
        return blockWithDialog('Fixture dialog');
      });
      mockCleanScan();
      await tool.handle(context, tool.schema.inputSchema.parse({ strategy: 'provided', urls: [old, next], waitAfterNavigationMs: 0 }), response);

      const ownDialog = s.requestedChain && s.terminalResponse && !s.sameDocument && s.matchingUrl;
      expect(replacement.navigate.mock.calls).toEqual(ownDialog ? [] : [[next, { waitUntil: 'load' }]]);
      expect(JSON.parse(String(writeFileSpy.mock.calls[0][1])).pages).toMatchObject([
        { url: old, status: 'scanned' }, { url: next, status: ownDialog ? 'error' : 'scanned' },
      ]);
      expect(context.tabs()).toEqual([context.currentTabOrDie()]);
    }), { examples: [[{ requestedChain: true, terminalResponse: true, sameDocument: false, matchingUrl: true, fragment: 'section', historyUpdates: 1 }]] });
  });
});
