import fs from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import * as axe from '../../../../src/tools/audits/axe.js';
import { createAxeResult, createHarness, auditSiteTool, tool, resetAuditSiteMocks } from './auditSiteHarness.js';

describe('audit_site cancellation and crawl-tab cleanup', () => {
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    writeFileSpy = resetAuditSiteMocks();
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

  it('cancels a stalled cookie read after the scan and closes the owned tab', async () => {
    const { context, response, cookiesMock } = createHarness({}, { cookiesForUrl: () => [{ name: 'sid' }] });
    const originalTab = context.currentTabOrDie();
    const siblingTab = { page: { url: () => 'about:blank' } };
    context.tabs().push(siblingTab);
    const controller = new AbortController();
    const readStarted = Promise.withResolvers<void>();
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async () => {
      cookiesMock.mockImplementationOnce(() => {
        readStarted.resolve();
        return new Promise<never>(() => {});
      });
      return createAxeResult('https://example.com/', []);
    });
    const audit = auditSiteTool.handle(response.context, tool.schema.inputSchema.parse({ concurrency: 1 }), response, controller.signal);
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
});
