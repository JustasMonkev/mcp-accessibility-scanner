import fc from 'fast-check';
import fs from 'fs';
import type { Page } from 'playwright-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import scanPageMatrixTools from '@/tools/audits/scanPageMatrix';
import { Context } from '@/browser/context';
import type { CallToolRequestContext } from '@/mcp/server';
import { Response } from '@/response';
import { renderModalStates, type Tab } from '@/browser/tab';
import * as axe from '@/tools/audits/axe';
import { observations } from '@/utils/telemetry';
import { createAxeResult as axeResult, createViolation } from '@tests/tools/audits/axeFixtures';

const defaultMedia = {
  colorScheme: 'light',
  forcedColors: 'none',
  contrast: 'no-preference',
  reducedMotion: 'no-preference',
};

function claimPage() {
  return { release: () => {}, canceled: new AbortController().signal };
}

function pageState(zoom = '', media: Record<string, unknown> = {}) {
  return { zoom: { value: zoom, priority: '' }, media: { ...defaultMedia, ...media } };
}

function createAxeResult(url: string, violationIds: string[], incompleteIds: string[] = []) {
  const rule = (id: string) => ({ ...createViolation(id, `<div>${id}</div>`), impact: 'moderate' as const });
  return axeResult(url, violationIds.map(rule), incompleteIds.map(rule));
}

function createMatrixHarness(outputFile = '/tmp/scan-matrix.json', requestContext?: CallToolRequestContext) {
  const mockPage = {
    viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
    setViewportSize: vi.fn(async () => undefined),
    emulateMedia: vi.fn<Page['emulateMedia']>().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValueOnce(pageState('')).mockResolvedValue(undefined),
    reload: vi.fn(async () => undefined),
  };
  const resolveOutputFile = vi.fn(async (_name?: string) => outputFile);
  const context = {
    currentTabOrDie: vi.fn(() => mockTab),
    config: {},
    outputFile: resolveOutputFile,
    holdExclusiveUntil: vi.fn(),
    claimPage,
    hasTool: Context.prototype.hasTool,
  };
  const mockTab = {
    page: mockPage,
    waitForTimeout: vi.fn<Tab['waitForTimeout']>().mockResolvedValue(undefined),
    modalStates: vi.fn(() => []),
    on: vi.fn(),
    off: vi.fn(),
    context,
  };
  return { context, mockPage, mockTab, response: new Response(context as any, 'scan_page_matrix', {}, requestContext) };
}

describe('scan_page_matrix tool', () => {
  const tool = scanPageMatrixTools.find(entry => entry.schema.name === 'scan_page_matrix')!;
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    writeFileSpy = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  async function runMatrix(
    params: Record<string, unknown> = {},
    options: { outputFile?: string; requestContext?: CallToolRequestContext; setup?: (harness: ReturnType<typeof createMatrixHarness>) => void } = {},
  ) {
    const harness = createMatrixHarness(options.outputFile, options.requestContext);
    options.setup?.(harness);
    writeFileSpy.mockClear();
    await tool.handle(harness.response.context, tool.schema.inputSchema.parse({ waitAfterApplyMs: 0, ...params }), harness.response);
    expect(writeFileSpy).toHaveBeenCalledTimes(1);
    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    return { ...harness, report };
  }

  it('property: a rule can be called new or resolved only with comparable documents, coverage, and rule evidence', async () => {
    const rules = ['label', 'image-alt', 'button-name'];
    const scan = fc.record({
      violations: fc.subarray(rules), incomplete: fc.subarray(rules), partial: fc.boolean(), path: fc.constantFrom('/a', '/b'),
    });
    const baseline = { violations: ['label'], incomplete: [], partial: false, path: '/a' as const };
    const variant = { ...baseline, violations: [] };
    const run = vi.spyOn(axe, 'runAxeScan');
    await fc.assert(fc.asyncProperty(scan, scan, fc.constantFrom(true, false, undefined), async (before, after, includeIncomplete) => {
      for (const s of [before, after]) {
        run.mockResolvedValueOnce({
          ...createAxeResult('https://matrix.test' + s.path, s.violations, s.incomplete),
          unscannedFrames: s.partial ? ['https://frames.test/child'] : [],
        });
      }
      const { response, report } = await runMatrix({ variants: [{ name: 'baseline' }, { name: 'variant' }], includeIncomplete }, { outputFile: '/tmp/matrix-evidence.json' });
      const effectiveIncludeIncomplete = includeIncomplete ?? true;
      const observed = report.variants[1];
      const confirmed = new Set([...before.violations, ...after.violations]);
      const uncertainRules = [...new Set([...before.incomplete, ...after.incomplete].filter(id => confirmed.has(id)))].sort();
      const comparable = before.path === after.path && !before.partial && !after.partial && !uncertainRules.length;
      const added = comparable ? after.violations.filter(id => !before.violations.includes(id)).sort() : null;
      const resolved = comparable ? before.violations.filter(id => !after.violations.includes(id)).sort() : null;
      expect(observed.comparisonIncompleteRuleIds).toEqual(uncertainRules);
      if (comparable) {
        expect(observed.diffFromBaseline.newViolationIds.toSorted()).toEqual(added);
        expect(observed.diffFromBaseline.resolvedViolationIds.toSorted()).toEqual(resolved);
        expect(observed.diffFromBaseline.changedCounts).toEqual(Object.fromEntries([
          ...added!.map(id => [id, { baseline: 0, variant: 1 }]),
          ...resolved!.map(id => [id, { baseline: 1, variant: 0 }]),
        ]));
        expect(observed.targetChangesFromBaseline).toEqual(Object.fromEntries([
          ...added!.map(id => [id, { added: { count: 1, samples: [['#target']] }, removed: { count: 0, samples: [] } }]),
          ...resolved!.map(id => [id, { added: { count: 0, samples: [] }, removed: { count: 1, samples: [['#target']] } }]),
        ]));
      } else {
        expect(observed.diffFromBaseline).toBeNull();
        expect(observed.targetChangesFromBaseline).toBeNull();
        if (before.path === after.path && !before.partial && !after.partial && uncertainRules.length)
          expect(response.result()).toContain(`n/a (incomplete checks: ${uncertainRules.join(', ')})`);
      }
      expect(response.structuredContent()).toMatchObject({ variants: [{}, {
        comparisonIncompleteRuleIds: uncertainRules,
        newViolationIds: observed.diffFromBaseline?.newViolationIds ?? null,
        resolvedViolationIds: observed.diffFromBaseline?.resolvedViolationIds ?? null,
        totalIncomplete: effectiveIncludeIncomplete ? after.incomplete.length : null,
      }] });
    }), { numRuns: 56, examples: [
      [baseline, { ...variant, path: '/b' }, false],
      [{ ...baseline, partial: true }, variant, true],
      [baseline, { ...variant, incomplete: ['label'] }, undefined],
      [baseline, { ...variant, incomplete: ['label'] }, false],
      [{ ...baseline, violations: ['label', 'image-alt'] }, { ...variant, violations: ['button-name'], incomplete: ['image-alt'] }, undefined],
      [baseline, { ...variant, violations: ['button-name'], incomplete: ['image-alt'] }, false],
    ] });
  });

  it('property: every exit from a variant sequence restores the caller’s viewport, media and zoom, including native sizing', async () => {
    const zooms = fc.array(fc.integer({ min: 50, max: 400 }), { minLength: 1, maxLength: 5 });
    const scan = vi.spyOn(axe, 'runAxeScan');
    await fc.assert(fc.asyncProperty(zooms, fc.boolean(), fc.boolean(), fc.constantFrom('complete', 'error', 'cancel'), fc.nat(4),
        async (zooms, native, reload, exit, failIndex) => {
          writeFileSpy.mockClear();
          const { mockPage, response } = createMatrixHarness('/tmp/matrix-restore.json');
          const originalMedia = { ...defaultMedia, colorScheme: null, forcedColors: 'active', reducedMotion: 'reduce' };
          mockPage.viewportSize.mockReturnValue(native ? null : { width: 731, height: 511 });
          mockPage.evaluate.mockReset().mockResolvedValueOnce(pageState('125%', originalMedia)).mockResolvedValue(undefined);
          const controller = new AbortController();
          let count = 0;
          scan.mockImplementation(async () => {
            if (count++ === failIndex % zooms.length) {
              if (exit === 'error')
                throw new Error('scan interrupted');
              if (exit === 'cancel')
                controller.abort(new Error('scan interrupted'));
            }
            return createAxeResult('https://matrix.test/', []);
          });
          const variants = zooms.map((zoomPercent, i) => ({
            name: 'v' + i, zoomPercent, media: i === 0 ? undefined : { colorScheme: i % 2 ? 'dark' : 'light' },
            viewport: native ? undefined : { width: 300 + i, height: 500 },
          }));
          const pending = tool.handle(response.context, tool.schema.inputSchema.parse({ variants, waitAfterApplyMs: 0, reloadBetweenVariants: reload }),
              response, controller.signal);
          if (exit === 'complete')
            await pending;
          else
            await expect(pending).rejects.toThrow('scan interrupted');
          expect(count).toBe(exit === 'complete' ? variants.length : failIndex % variants.length + 1);
          expect(writeFileSpy).toHaveBeenCalledTimes(exit === 'complete' ? 1 : 0);
          if (native)
            expect(mockPage.setViewportSize).not.toHaveBeenCalled();
          else
            expect(mockPage.setViewportSize).toHaveBeenLastCalledWith({ width: 731, height: 511 });
          expect(mockPage.emulateMedia).toHaveBeenNthCalledWith(1, originalMedia);
          expect(mockPage.emulateMedia).toHaveBeenLastCalledWith(originalMedia);
          expect(mockPage.evaluate.mock.calls.slice(1).map(call => call[1])).toEqual([
            ...zooms.slice(0, count).flatMap(percent => [{ value: percent + '%', priority: 'important' }, percent]),
            { value: '125%', priority: '' },
          ]);
          expect(mockPage.reload).toHaveBeenCalledTimes(reload ? count : 0);
          for (const [i, reloadOrder] of mockPage.reload.mock.invocationCallOrder.entries())
            expect(reloadOrder).toBeLessThan(mockPage.evaluate.mock.invocationCallOrder[2 * i + 1]);
        }), { numRuns: 28, examples: [[[200], true, false, 'complete', 0], [[200], true, true, 'cancel', 0], [[50, 125], false, true, 'error', 1]] });
  });

  it('property: a dialog during any progress notification preempts the report and owns the page until restore settles', async () => {
    const scan = vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://matrix.test/', []));
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.nat(4), fc.boolean(), fc.boolean(),
        async (count, at, stuck, contextCloses) => {
          const { context, mockPage, mockTab, response } = createMatrixHarness('/tmp/matrix-dialog.json');
          writeFileSpy.mockClear();
          scan.mockClear();
          const release = vi.fn();
          const canceled = new AbortController();
          Object.assign(context, { tools: [], modalStateTools: [], config: {}, claimPage: () => ({ release, canceled: canceled.signal }) });
          Object.assign(mockTab, { modalStatesMarkdown: () => ['Dialog waiting.'] });
          let open!: (state: { type: string; description: string }) => void;
          mockTab.on.mockImplementation((_event, listener) => { open = listener; });
          const index = at % count;
          let sent = 0;
          let blocked = false;
          const restoreGate = Promise.withResolvers<undefined>();
          mockPage.setViewportSize.mockImplementation(async () => blocked ? restoreGate.promise : undefined);
          vi.spyOn(response, 'reportProgress').mockImplementation(async () => {
            if (sent++ !== index)
              return;
            blocked = true;
            if (stuck) {
              setTimeout(() => open({ type: 'dialog', description: 'Dialog waiting.' }), 0);
              await new Promise<void>(() => {});
            }
            open({ type: 'dialog', description: 'Dialog waiting.' });
          });
          const variants = Array.from({ length: count }, (_, i) => ({ name: 'v' + i }));
          const pending = tool.handle(response.context, tool.schema.inputSchema.parse({ variants, waitAfterApplyMs: 0 }), response);
          const where = index === count - 1 ? 'after the last variant was scanned' : `during variant "v${index}"`;
          await expect(pending).rejects.toThrow(
              new RegExp(`opened a dialog ${where}.*the server will attempt to restore the original viewport, media and zoom once it does, so verify them before continuing`, 's'));
          expect(sent).toBe(index + 1);
          expect(scan).toHaveBeenCalledTimes(index + 1);
          expect(mockPage.setViewportSize).toHaveBeenCalledTimes(index + 2);
          expect(writeFileSpy).not.toHaveBeenCalled();
          expect(release).not.toHaveBeenCalled();
          const restoring = context.holdExclusiveUntil.mock.calls[0][1] as Promise<void>;
          if (contextCloses)
            canceled.abort();
          restoreGate.resolve(undefined);
          if (contextCloses)
            await expect(restoring).rejects.toThrow();
          else
            await restoring;
          await Promise.resolve();
          expect(release).toHaveBeenCalledTimes(1);
          expect(mockPage.emulateMedia).toHaveBeenCalledTimes(index + 1 + Number(!contextCloses));
        }), { numRuns: 14, examples: [[1, 0, true, false], [2, 0, true, false], [3, 2, false, true]] });
  });

  it('property: target deltas count distinct frame/shadow paths across the entire scan, not HTML changes or detail samples', async () => {
    const paths: axe.AxeNode['target'][] = [['#frame', ['#host', 'img']], ['#frame', '#host', 'img'], ['#item'], ['#before'], ['#after']];
    const sequence = fc.array(fc.integer({ min: 0, max: paths.length - 1 }), { maxLength: 16 });
    const scan = vi.spyOn(axe, 'runAxeScan');
    await fc.assert(fc.asyncProperty(sequence, sequence, fc.integer({ min: 1, max: 3 }), async (before, after, cap) => {
      const reordered = before.toReversed();
      for (const [variant, indexes] of [before, after, reordered].entries()) {
        const result = createAxeResult('https://matrix.test/', indexes.length ? ['image-alt'] : []);
        if (indexes.length) {
          result.violations[0].nodes = indexes.map((i, position) => ({
            target: paths[i], html: '<img data-state="' + variant + '-' + position + '">', failureSummary: null,
          }));
        }
        scan.mockResolvedValueOnce(result);
      }
      const { response, report } = await runMatrix({
        variants: [{ name: 'before' }, { name: 'after' }, { name: 'reordered' }], maxNodesPerViolation: cap,
      }, { outputFile: '/tmp/matrix-paths.json' });
      const difference = (source: number[], other: number[]) => {
        const changed = [...new Set(source)].filter(id => !other.includes(id));
        return { count: changed.length, samples: changed.slice(0, cap).map(id => paths[id]) };
      };
      const added = difference(after, before);
      const removed = difference(before, after);
      const hasTargetChange = Boolean(added.count || removed.count);
      expect(report.variants[1].targetChangesFromBaseline).toEqual(hasTargetChange ? { 'image-alt': { added, removed } } : {});
      expect(report.variants[2].targetChangesFromBaseline).toEqual({});
      expect(response.structuredContent()).toMatchObject({ variants: [
        { changedTargetRuleIds: [] },
        { changedTargetRuleIds: hasTargetChange ? ['image-alt'] : [] },
        { changedTargetRuleIds: [] },
      ] });
      expect(response.result()).toContain(`after | ${after.length ? 1 : 0} | ${after.length} | 0 | ${!before.length && after.length ? 'image-alt' : '-'} | ${Number(hasTargetChange)}`);
      expect(response.result()).toContain(`reordered | ${reordered.length ? 1 : 0} | ${reordered.length} | 0 | - | 0`);
    }), { numRuns: 30, examples: [[[2, 0, 3, 3], [2, 1, 4, 4], 1], [[0, 1, 2], [2, 1, 0], 1]] });
  });

  it('checks cancellation at wait boundaries, during active scan, and cleans up canceled report writes', async () => {
    // Boundary cancel after completed passive wait
    const boundary = createMatrixHarness('/tmp/aborted.json');
    const c1 = new AbortController();
    boundary.mockTab.waitForTimeout.mockImplementation(() => {
      const completed = Promise.resolve();
      void completed.then(() => c1.abort(new Error('cancel at boundary')));
      return completed;
    });
    const scan = vi.spyOn(axe, 'runAxeScan');
    await expect(tool.handle(boundary.response.context, tool.schema.inputSchema.parse({}), boundary.response, c1.signal)).rejects.toThrow('cancel at boundary');
    expect(scan).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();

    // Cancel pending wait restores state without scanning
    const pendingWait = createMatrixHarness('/tmp/aborted.json');
    const c2 = new AbortController();
    pendingWait.mockTab.waitForTimeout.mockImplementation(async () => {
      c2.abort(new Error('cancel matrix'));
      await new Promise(() => {});
    });
    await expect(tool.handle(pendingWait.response.context, tool.schema.inputSchema.parse({}), pendingWait.response, c2.signal)).rejects.toThrow('cancel matrix');
    expect(pendingWait.mockPage.setViewportSize).toHaveBeenLastCalledWith({ width: 1024, height: 768 });
    expect(pendingWait.mockPage.emulateMedia).toHaveBeenLastCalledWith(defaultMedia);
    expect(scan).not.toHaveBeenCalled();

    // Active Axe scan finishes before restore starts
    const active = createMatrixHarness('/tmp/aborted.json');
    const c3 = new AbortController();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<ReturnType<typeof createAxeResult>>();
    scan.mockImplementationOnce(() => { started.resolve(); return finished.promise; });
    const work = tool.handle(active.response.context, tool.schema.inputSchema.parse({}), active.response, c3.signal);
    const rejection = expect(work).rejects.toThrow('cancel active scan');
    await started.promise;
    c3.abort(new Error('cancel active scan'));
    // slop-check-ignore no-await-promise-resolve -- flush abort microtasks before checking that restoration has not started
    await Promise.resolve();
    expect(active.mockPage.setViewportSize).toHaveBeenCalledTimes(1);
    finished.resolve(createAxeResult('https://example.com/page', []));
    await rejection;
    expect(active.mockPage.setViewportSize).toHaveBeenCalledTimes(2);
    expect(writeFileSpy).not.toHaveBeenCalled();

    // Canceled report write cleans up only the report file
    const path = '/tmp/canceled-matrix.json';
    const writeCancel = createMatrixHarness(path);
    const c4 = new AbortController();
    const rm = vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    scan.mockResolvedValueOnce(createAxeResult('https://example.com/page', []));
    writeFileSpy.mockImplementationOnce(async () => { c4.abort(new Error('cancel write')); });
    await expect(tool.handle(writeCancel.response.context, tool.schema.inputSchema.parse({ variants: [{ name: 'baseline' }] }), writeCancel.response, c4.signal)).rejects.toThrow('cancel write');
    writeCancel.response.addFileResourceLink('/tmp/unrelated.txt');
    await writeCancel.response.cleanupFilesOnError();
    expect(writeCancel.response.resourceLinks().map(link => link.uri)).toEqual(['file:///tmp/unrelated.txt']);
    expect(rm).toHaveBeenCalledExactlyOnceWith(path, { force: true });
  });

  it('restores and releases the page without sending progress when canceled during telemetry capture', async () => {
    const controller = new AbortController();
    const sendNotification = vi.fn();
    const { context, mockPage, response } = createMatrixHarness(undefined, { _meta: { progressToken: 1 }, sendNotification, signal: controller.signal });
    const release = vi.fn();
    vi.spyOn(context, 'claimPage').mockReturnValue({ ...claimPage(), release });
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));
    const params = tool.schema.inputSchema.parse({ variants: [{ name: 'zoomed', zoomPercent: 200 }] });
    const pending = observations.run({
      step: (_, work) => work(),
      page: async () => controller.abort(new Error('cancel during capture')),
      failure: vi.fn(),
    }, () => tool.handle(response.context, params, response, controller.signal));

    await expect(pending).rejects.toThrow('cancel during capture');
    expect(sendNotification).not.toHaveBeenCalled();
    expect(mockPage.evaluate).toHaveBeenLastCalledWith(expect.any(Function), { value: '', priority: '' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('rejects viewport variants before changing a native viewport and reserves explicit reports up front', async () => {
    const scan = vi.spyOn(axe, 'runAxeScan');
    const native = createMatrixHarness('/tmp/native.json');
    native.mockPage.viewportSize.mockReturnValue(null);
    await expect(tool.handle(native.response.context, tool.schema.inputSchema.parse({}), native.response)).rejects.toThrow('Native viewport sizing cannot be restored');
    expect(native.mockPage.setViewportSize).not.toHaveBeenCalled();
    expect(native.mockPage.emulateMedia).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();

    const taken = createMatrixHarness('/tmp/taken.json');
    taken.context.outputFile.mockRejectedValue(new Error('Output file already exists'));
    await expect(tool.handle(taken.response.context, tool.schema.inputSchema.parse({ reportFile: 'taken.json' }), taken.response)).rejects.toThrow('Output file already exists');
    expect(taken.mockPage.viewportSize).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('names a blocked dialog tool and skips the rest of a dialog-delayed restore once the browser context closes', async () => {
    const { context, mockPage, mockTab, response } = createMatrixHarness('/tmp/dialog.json');
    const canceled = new AbortController();
    Object.assign(context, {
      tools: [{ schema: { name: 'browser_close' } }],
      config: { blockedTools: ['browser_handle_dialog'] },
      modalStateTools: [{ schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' }],
      claimPage: () => ({ release: () => {}, canceled: canceled.signal }),
    });
    const modalStates: unknown[] = [];
    let openDialog!: (state: unknown) => void;
    Object.assign(mockTab, { modalStatesMarkdown: () => renderModalStates(context as any, modalStates as any) });
    mockTab.modalStates.mockImplementation(() => modalStates as never[]);
    mockTab.on.mockImplementation((_event: string, listener: (state: unknown) => void) => { openDialog = listener; });
    mockTab.waitForTimeout.mockImplementation(() => {
      const dialog = { type: 'dialog', description: '"alert" dialog with message "narrow layout"' };
      modalStates.push(dialog);
      openDialog(dialog);
      return new Promise(() => {});
    });
    const dialogClosed = Promise.withResolvers<undefined>();
    mockPage.setViewportSize.mockResolvedValueOnce(undefined).mockReturnValueOnce(dialogClosed.promise);

    const failure = await tool.handle(response.context, tool.schema.inputSchema.parse({ variants: [{ name: 'narrow' }] }), response).catch((error: Error) => error);
    expect(String(failure)).toContain('opened a dialog during variant "narrow"');
    expect(String(failure)).toContain('- ["alert" dialog with message "narrow layout"]: would be handled by the "browser_handle_dialog" tool, but this server blocks it (blockedTools)');
    expect(String(failure)).toContain('browser_close cancels the restore');
    expect(String(failure)).not.toContain('answer it with');
    expect(mockPage.setViewportSize).toHaveBeenCalledTimes(2);

    canceled.abort(new Error('The browser context closed.'));
    dialogClosed.resolve(undefined);
    await expect(context.holdExclusiveUntil.mock.calls[0][1] as Promise<void>).rejects.toThrow('The browser context closed.');
    expect(mockPage.emulateMedia).toHaveBeenCalledTimes(1);
    expect(mockPage.evaluate).toHaveBeenCalledTimes(2);
  });

  it('stops changing the page once the browser context closes and cancels its claim', async () => {
    const { context, mockPage, mockTab, response } = createMatrixHarness('/tmp/canceled-claim.json');
    const canceled = new AbortController();
    Object.assign(context, { claimPage: () => ({ release: () => {}, canceled: canceled.signal }) });
    mockTab.waitForTimeout.mockImplementation(async () => { canceled.abort(new Error('The browser context closed.')); });
    const scan = vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));

    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 375, height: 812 } }],
    }), response)).rejects.toThrow('The browser context closed.');
    expect(scan).not.toHaveBeenCalled();
    expect([mockPage.setViewportSize.mock.calls.length, mockPage.emulateMedia.mock.calls.length, mockPage.evaluate.mock.calls.length]).toEqual([1, 1, 2]);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('passes tags, rule filters and scope selectors through to the axe scan', async () => {
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));
    const { report } = await runMatrix({
      variants: [{ name: 'baseline' }],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      includeSelectors: ['#checkout'],
      excludeSelectors: ['#cookie-banner'],
      withRules: ['image-alt'],
      disableRules: ['color-contrast'],
    });

    expect(runAxeScanSpy.mock.calls[0][1]).toEqual({
      includeIncomplete: false,
      tags: ['wcag2aa'],
      rules: ['image-alt'],
      disableRules: ['color-contrast'],
      include: ['#checkout'],
      exclude: ['#cookie-banner'],
    });
    expect(report.metadata.options.withRules).toEqual(['image-alt']);
    expect(report.metadata.options.disableRules).toEqual(['color-contrast']);
  });

  it.each([
    [{ withRules: ['image-altt'] }, /Unknown Axe rule id\(s\) in withRules: image-altt/],
    [{ withRules: ['image-alt'], disableRules: ['image-alt'] }, /disabled every rule in withRules/],
  ])('rejects run-wide rule filters before applying any variant (%o)', async (ruleParams, message) => {
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan');
    const { mockPage, response } = createMatrixHarness('/tmp/scan-invalid-rules.json');

    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({
      waitAfterApplyMs: 0, reloadBetweenVariants: true, ...ruleParams,
    }), response)).rejects.toThrow(message);

    expect(mockPage.setViewportSize).not.toHaveBeenCalled();
    expect(mockPage.emulateMedia).not.toHaveBeenCalled();
    expect(mockPage.reload).not.toHaveBeenCalled();
    expect(runAxeScanSpy).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('records incomplete results per variant only when enabled', async () => {
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', ['color-contrast'], ['aria-hidden-focus']));

    const included = await runMatrix({ variants: [{ name: 'baseline' }], includeIncomplete: true });
    expect(included.report.variants[0].incomplete.map((item: any) => item.id)).toEqual(['aria-hidden-focus']);
    expect(included.report.variants[0].violations.map((item: any) => item.id)).toEqual(['color-contrast']);
    expect(included.report.variants[0].nodeCountByRuleId['aria-hidden-focus']).toBeUndefined();
    expect(included.response.result()).toMatch(/^baseline \| 1 \| 1 \| 1 \| /m);
    expect(included.response.structuredContent()).toHaveProperty('variants.0.totalIncomplete', 1);

    const excluded = await runMatrix({ variants: [{ name: 'baseline' }], includeIncomplete: false });
    expect(excluded.report.variants[0].incomplete).toEqual([]);
    expect(excluded.response.result()).toMatch(/^baseline \| 1 \| 1 \| - \| /m);
    expect(excluded.response.structuredContent()).toHaveProperty('variants.0.totalIncomplete', null);
  });

  it.each([1, 2, 50])('keeps full deduplicated totals and deltas when the node detail cap is %i', async maxNodesPerViolation => {
    const baseline = createAxeResult('https://example.com/page', ['image-alt']);
    const mobile = createAxeResult('https://example.com/page', ['image-alt', 'label']);
    for (const [result, count] of [[baseline, 3], [mobile, 4]] as const) {
      const violation = result.violations[0];
      violation.nodes = Array.from({ length: count }, (_, index) => ({ ...violation.nodes[0], target: [`#image-${index}`] }));
      violation.nodes.push({ ...violation.nodes[0] });
    }
    mobile.violations[1].nodes.push({ ...mobile.violations[1].nodes[0], target: ['#second-label'] });
    vi.spyOn(axe, 'runAxeScan').mockResolvedValueOnce(baseline).mockResolvedValueOnce(mobile);

    const { response, report } = await runMatrix({ variants: [{ name: 'baseline' }, { name: 'mobile' }], maxNodesPerViolation });
    expect(report.variants[0].summary).toEqual({ totalRules: 1, totalNodes: 3, byImpact: { moderate: 3 }, byRuleId: { 'image-alt': 3 } });
    expect(report.variants[1].summary).toEqual({ totalRules: 2, totalNodes: 6, byImpact: { moderate: 6 }, byRuleId: { 'image-alt': 4, 'label': 2 } });
    expect([report.variants[0].violations[0].nodes.length, report.variants[1].violations[0].nodes.length, report.variants[1].violations[1].nodes.length])
        .toEqual([Math.min(maxNodesPerViolation, 3), Math.min(maxNodesPerViolation, 4), Math.min(maxNodesPerViolation, 2)]);
    expect(report.variants[1].nodeCountByRuleId).toEqual({ 'image-alt': 4, 'label': 2 });
    expect(report.variants[1].diffFromBaseline).toEqual({
      newViolationIds: ['label'], resolvedViolationIds: [],
      changedCounts: { 'image-alt': { baseline: 3, variant: 4 }, 'label': { baseline: 0, variant: 2 } },
    });
    expect(response.structuredContent()).toMatchObject({ variants: [{ totalNodes: 3 }, { totalNodes: 6 }] });
    expect(response.result()).toContain('baseline | 1 | 3 | 0 | -');
    expect(response.result()).toContain('mobile | 2 | 6 | 0 | label');
  });

  it('withholds baseline self-comparison deltas when baseline has overlapping incomplete rules', async () => {
    const baseline = createAxeResult('https://example.com/page', ['image-alt'], ['image-alt']);
    const variant = createAxeResult('https://example.com/page', ['image-alt'], []);
    variant.violations[0].nodes.push({ ...variant.violations[0].nodes[0], target: ['#second-image'] });
    vi.spyOn(axe, 'runAxeScan').mockResolvedValueOnce(baseline).mockResolvedValueOnce(variant);

    const { response, report } = await runMatrix({ variants: [{ name: 'baseline' }, { name: 'mobile' }], includeIncomplete: false });
    expect(report.version).toBe('v2');
    expect([report.variants[0].diffFromBaseline, report.variants[1].diffFromBaseline, report.variants[1].targetChangesFromBaseline]).toEqual([null, null, null]);
    expect([report.variants[0].comparisonIncompleteRuleIds, report.variants[1].comparisonIncompleteRuleIds]).toEqual([['image-alt'], ['image-alt']]);
    expect([report.variants[0].incomplete, report.variants[1].incomplete]).toEqual([[], []]);
    expect(response.structuredContent()).toMatchObject({
      version: 'v2',
      variants: [{}, { totalIncomplete: null, comparisonIncompleteRuleIds: ['image-alt'], newViolationIds: null, resolvedViolationIds: null, changedRuleIds: null, changedTargetRuleIds: null }],
    });
    expect(response.result()).toContain('n/a (incomplete checks: image-alt)');
    expect(response.result()).not.toContain('coverage differs');
  });

  it('reports both missing coverage and incomplete comparisons without hiding incomplete details', async () => {
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['label', 'image-alt']))
        .mockResolvedValueOnce({ ...createAxeResult('https://example.com/page', [], ['label', 'image-alt', 'label']), unscannedFrames: ['https://widget.example/'] });

    const { response, report } = await runMatrix({ variants: [{ name: 'baseline' }, { name: 'mobile' }] });
    expect(report.variants[1].diffFromBaseline).toBeNull();
    expect(report.variants[1].comparisonIncompleteRuleIds).toEqual(['image-alt', 'label']);
    expect(report.variants[1].incomplete).toHaveLength(3);
    expect(response.structuredContent()).toMatchObject({ variants: [{}, {
      unscannedFrames: ['https://widget.example/'], comparisonIncompleteRuleIds: ['image-alt', 'label'],
      newViolationIds: null, resolvedViolationIds: null, changedRuleIds: null,
    }] });
    expect(response.result()).toContain('n/a (coverage differs; incomplete checks: image-alt, label)');
  });

  it('reports no delta on a complete variant when the baseline is the incomplete one', async () => {
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce({ ...createAxeResult('https://example.com/page', ['color-contrast']), unscannedFrames: ['https://widget.example/'] })
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']));

    const { response, report } = await runMatrix({ variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 375, height: 812 } }], includeIncomplete: false });
    expect([report.variants[0].targetChangesFromBaseline, report.variants[1].targetChangesFromBaseline, report.variants[0].diffFromBaseline, report.variants[1].diffFromBaseline])
        .toEqual([null, null, null, null]);
    expect(report.variants[1].unscannedFrames).toEqual([]);
    expect(response.structuredContent()).toHaveProperty('variants.1.newViolationIds', null);
    expect(response.result()).not.toContain('partial scan');
    expect(response.result()).toContain('n/a (coverage differs)');
  });

  it('runs default baseline-first matrix and custom variants with applied media/zoom metadata', async () => {
    const results = ['color-contrast', 'label', 'color-contrast', 'aria-roles', 'color-contrast', 'color-contrast']
        .map((id, i) => createAxeResult('https://example.com/page', i === 1 ? ['color-contrast', 'label'] : [id]));
    const scan = vi.spyOn(axe, 'runAxeScan');
    for (const r of results)
      scan.mockResolvedValueOnce(r);

    const def = await runMatrix();
    expect(def.report.variants).toMatchObject([
      { name: 'baseline', applied: { viewport: null, media: defaultMedia, zoomPercent: null } },
      { name: 'mobile', applied: { viewport: { width: 375, height: 812 } } },
      { name: 'desktop', applied: { viewport: { width: 1280, height: 720 } } },
      { name: 'forced-colors', applied: { media: { forcedColors: 'active', contrast: 'more' } } },
      { name: 'reduced-motion', applied: { media: { reducedMotion: 'reduce' } } },
      { name: 'zoom-200', applied: { zoomPercent: 200 } },
    ]);
    expect(def.report.variants[1].diffFromBaseline.newViolationIds).toContain('label');
    expect(def.report.variants[3].diffFromBaseline.resolvedViolationIds).toContain('color-contrast');

    scan.mockResolvedValueOnce(createAxeResult('https://example.com/page', ['aria-roles']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['aria-roles', 'label']));
    const custom = await runMatrix({
      variants: [
        { name: 'forced-colors', viewport: { width: 320, height: 568 }, media: { forcedColors: 'active', contrast: 'more' } },
        { name: 'zoom-400', viewport: { width: 1920, height: 1080 }, zoomPercent: 400 },
      ],
    });
    expect(custom.report.variants.map((v: any) => v.name)).toEqual(['forced-colors', 'zoom-400']);
    expect(custom.report.variants[0].applied.media).toMatchObject({ forcedColors: 'active', contrast: 'more' });
    expect(custom.report.variants[1].applied.zoomPercent).toBe(400);
    expect(custom.report.variants[1].diffFromBaseline.newViolationIds).toContain('label');
  });

  it('keeps the session’s own media emulation across the scan', async () => {
    const configured = { colorScheme: 'dark', reducedMotion: 'reduce' };
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));
    const { mockPage, report } = await runMatrix({
      variants: [{ name: 'baseline' }, { name: 'forced-colors', media: { forcedColors: 'active' } }],
      includeIncomplete: false,
    }, {
      setup: h => { h.mockPage.evaluate.mockReset().mockResolvedValueOnce(pageState('', configured)).mockResolvedValue(undefined); },
    });

    const media = { ...defaultMedia, ...configured };
    expect(mockPage.emulateMedia.mock.calls[0][0]).toEqual(media);
    expect(mockPage.emulateMedia.mock.calls[1][0]).toEqual({ ...media, forcedColors: 'active' });
    expect(mockPage.emulateMedia.mock.calls.at(-1)?.[0]).toEqual(media);
    expect(report.variants[0].applied.media.colorScheme).toBe('dark');
  });

  it('writes report using custom reportFile name and emits progress notifications', async () => {
    const sendNotification = vi.fn(async () => undefined);
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['label']));

    const { response } = await runMatrix({
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 390, height: 844 } }],
      reportFile: 'my-matrix.json',
    }, {
      requestContext: { _meta: { progressToken: 'progress-matrix' }, sendNotification, signal: new AbortController().signal },
      setup: h => { h.context.outputFile.mockImplementation(async name => `/tmp/${name}`); },
    });

    expect(writeFileSpy).toHaveBeenCalledWith('/tmp/my-matrix.json', expect.any(String), 'utf-8');
    expect(response.result()).toContain('JSON report: /tmp/my-matrix.json');
    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(sendNotification).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({ progressToken: 'progress-matrix', progress: 1, total: 2, message: expect.stringContaining('baseline') }),
    }));
    expect(sendNotification).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({ progressToken: 'progress-matrix', progress: 2, total: 2, message: expect.stringContaining('mobile') }),
    }));
  });
});
