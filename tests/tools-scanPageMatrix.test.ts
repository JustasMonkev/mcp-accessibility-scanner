import fc from 'fast-check';
import fs from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import scanPageMatrixTools from '../src/tools/scanPageMatrix.js';
import { Response } from '../src/response.js';
import { renderModalStates } from '../src/tab.js';
import * as axe from '../src/tools/axe.js';

// The page's media emulation as an unconfigured browser reports it. Variants
// fall back to this rather than to null, so emulation the session was created
// with survives both the scan and the restore.
const defaultMedia = {
  colorScheme: 'light',
  forcedColors: 'none',
  contrast: 'no-preference',
  reducedMotion: 'no-preference',
};

// What the single setup evaluate returns: the page's zoom and media state.
// The page claim the tool takes through its context; never canceled here.
function claimPage() {
  return { release: () => {}, canceled: new AbortController().signal };
}

function pageState(zoom = '', media: Record<string, unknown> = {}) {
  return { zoom, media: { ...defaultMedia, ...media } };
}

function createViolation(id: string) {
  return {
    id,
    impact: 'moderate' as const,
    tags: ['wcag2aa'],
    help: `${id} help`,
    helpUrl: `https://example.com/rules/${id}`,
    description: `${id} description`,
    nodes: [
      {
        target: ['#target'],
        html: `<div>${id}</div>`,
        failureSummary: `${id} failure`,
      },
    ],
  };
}

function createAxeResult(url: string, violationIds: string[], incompleteIds: string[] = []) {
  return {
    url,
    violations: violationIds.map(id => createViolation(id)),
    incomplete: incompleteIds.map(id => createViolation(id)),
    passes: [],
    inapplicable: [],
    unscannedFrames: [],
  } as any;
}

function createMatrixHarness(outputFile: string) {
  const mockPage = {
    url: vi.fn(() => 'https://example.com/page'),
    viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
    setViewportSize: vi.fn(async () => undefined),
    emulateMedia: vi.fn(async () => undefined),
    evaluate: vi.fn().mockResolvedValueOnce(pageState('')).mockResolvedValue(undefined),
    reload: vi.fn(async () => undefined),
  };
  const resolveOutputFile = vi.fn(async () => outputFile);
  const mockTab = {
    page: mockPage,
    waitForTimeout: vi.fn(async () => undefined),
    modalStates: vi.fn(() => []),
    on: vi.fn(),
    off: vi.fn(),
    context: { outputFile: resolveOutputFile, holdExclusiveUntil: vi.fn(), claimPage },
  };
  const context = { currentTabOrDie: vi.fn(() => mockTab), config: {} };
  return { context, mockPage, response: new Response(context as any, 'scan_page_matrix', {}) };
}

describe('scan_page_matrix tool', () => {
  const tool = scanPageMatrixTools.find(entry => entry.schema.name === 'scan_page_matrix')!;
  let writeFileSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    writeFileSpy = vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  it('property: a rule can be called new or resolved only with comparable documents, coverage, and rule evidence', async () => {
    const rules = ['label', 'image-alt', 'button-name'];
    const scan = fc.record({
      violations: fc.subarray(rules), incomplete: fc.subarray(rules), partial: fc.boolean(), path: fc.constantFrom('/a', '/b'),
    });
    const baseline = { violations: ['label'], incomplete: [], partial: false, path: '/a' };
    const variant = { ...baseline, violations: [] };
    const run = vi.spyOn(axe, 'runAxeScan');
    await fc.assert(fc.asyncProperty(scan, scan, fc.boolean(), async (before, after, includeIncomplete) => {
      for (const s of [before, after]) {
        run.mockResolvedValueOnce({
          ...createAxeResult('https://matrix.test' + s.path, s.violations, s.incomplete),
          unscannedFrames: s.partial ? ['https://frames.test/child'] : [],
        });
      }
      const { response } = createMatrixHarness('/tmp/matrix-evidence.json');
      await tool.handle(response.context, tool.schema.inputSchema.parse({
        variants: [{ name: 'baseline' }, { name: 'variant' }], waitAfterApplyMs: 0, includeIncomplete,
      }), response);
      const observed = JSON.parse(String(writeFileSpy.mock.lastCall![1])).variants[1];
      const confirmed = new Set([...before.violations, ...after.violations]);
      const uncertain = [...before.incomplete, ...after.incomplete].some(id => confirmed.has(id));
      const comparable = before.path === after.path && !before.partial && !after.partial && !uncertain;
      const added = comparable ? after.violations.filter(id => !before.violations.includes(id)).sort() : null;
      const resolved = comparable ? before.violations.filter(id => !after.violations.includes(id)).sort() : null;
      if (comparable) {
        expect(observed.diffFromBaseline.newViolationIds.toSorted()).toEqual(added);
        expect(observed.diffFromBaseline.resolvedViolationIds.toSorted()).toEqual(resolved);
      } else {
        expect(observed.diffFromBaseline).toBeNull();
        expect(observed.targetChangesFromBaseline).toBeNull();
      }
      expect(response.structuredContent()).toMatchObject({ variants: [{}, {
        newViolationIds: observed.diffFromBaseline?.newViolationIds ?? null,
        resolvedViolationIds: observed.diffFromBaseline?.resolvedViolationIds ?? null,
        totalIncomplete: includeIncomplete ? after.incomplete.length : null,
      }] });
    }), { numRuns: 56, examples: [
      [baseline, { ...variant, path: '/b' }, false],
      [{ ...baseline, partial: true }, variant, true],
      [baseline, { ...variant, incomplete: ['label'] }, false],
      [baseline, { ...variant, incomplete: ['image-alt'] }, false],
    ] });
  });

  it('checks cancellation after a completed passive wait before starting Axe', async () => {
    const { context, response } = createMatrixHarness('/tmp/aborted.json');
    const controller = new AbortController();
    context.currentTabOrDie().waitForTimeout.mockImplementation(() => {
      const completed = Promise.resolve();
      void completed.then(() => controller.abort(new Error('cancel at boundary')));
      return completed;
    });
    const scan = vi.spyOn(axe, 'runAxeScan');
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({}), response, controller.signal)).rejects.toThrow('cancel at boundary');
    expect(scan).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it.each([undefined, 'chosen.json'])('cleans up a canceled report write with reportFile=%s', async reportFile => {
    const path = '/tmp/canceled-matrix.json';
    const { response } = createMatrixHarness(path);
    const controller = new AbortController();
    const rm = vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));
    writeFileSpy.mockImplementation(async () => { controller.abort(new Error('cancel write')); });
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ reportFile, variants: [{ name: 'baseline' }] }), response, controller.signal)).rejects.toThrow('cancel write');
    response.addFileResourceLink('/tmp/unrelated.txt');
    await response.cleanupFilesOnError();
    expect(response.resourceLinks().map(link => link.uri)).toEqual(['file:///tmp/unrelated.txt']);
    expect(rm).toHaveBeenCalledExactlyOnceWith(path, { force: true });
  });

  it('preserves native viewport sizing for non-viewport variants', async () => {
    const { mockPage, response } = createMatrixHarness('/tmp/native.json');
    mockPage.viewportSize.mockReturnValue(null);
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));
    await tool.handle(response.context, tool.schema.inputSchema.parse({ variants: [{ name: 'baseline' }], waitAfterApplyMs: 0 }), response);
    expect(mockPage.setViewportSize).not.toHaveBeenCalled();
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
            name: 'v' + i, zoomPercent, media: { colorScheme: i % 2 ? 'dark' : 'light' },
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
          expect(mockPage.emulateMedia).toHaveBeenLastCalledWith(originalMedia);
          expect(mockPage.evaluate.mock.calls.slice(1).map(call => call[1])).toEqual([...zooms.slice(0, count).map(z => z + '%'), '125%']);
          for (const [i, reloadOrder] of mockPage.reload.mock.invocationCallOrder.entries())
            expect(reloadOrder).toBeLessThan(mockPage.evaluate.mock.invocationCallOrder[i + 1]);
        }), { numRuns: 28, examples: [[[200], true, true, 'cancel', 0], [[50, 125], false, true, 'error', 1]] });
  });

  it('rejects viewport variants before changing a native viewport', async () => {
    const { mockPage, response } = createMatrixHarness('/tmp/native.json');
    mockPage.viewportSize.mockReturnValue(null);
    const scan = vi.spyOn(axe, 'runAxeScan');
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({}), response)).rejects.toThrow('Native viewport sizing cannot be restored');
    expect(mockPage.setViewportSize).not.toHaveBeenCalled();
    expect(mockPage.emulateMedia).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('names a blocked dialog tool and skips the rest of a dialog-delayed restore once the browser context closes', async () => {
    const { context, mockPage, response } = createMatrixHarness('/tmp/dialog.json');
    const tab = context.currentTabOrDie();
    const canceled = new AbortController();
    const dialogTool = { schema: { name: 'browser_handle_dialog' }, clearsModalState: 'dialog' };
    const closeTool = { schema: { name: 'browser_close' } };
    Object.assign(tab.context, {
      // As filteredTools leaves it: the blocked dialog tool is not exposed.
      tools: [closeTool],
      config: { blockedTools: ['browser_handle_dialog'] },
      modalStateTools: [dialogTool],
      claimPage: () => ({ release: () => {}, canceled: canceled.signal }),
    });
    const modalStates: unknown[] = [];
    let openDialog!: (state: unknown) => void;
    Object.assign(tab, { modalStatesMarkdown: () => renderModalStates(tab.context as any, modalStates as any) });
    tab.modalStates.mockImplementation(() => modalStates as never[]);
    tab.on.mockImplementation((_event: string, listener: (state: unknown) => void) => { openDialog = listener; });
    // The dialog pauses the page during the variant's wait; the restore's
    // first step then waits for it to close.
    tab.waitForTimeout.mockImplementation(() => {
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
    const restored = tab.context.holdExclusiveUntil.mock.calls[0][1] as Promise<void>;
    await expect(restored).rejects.toThrow('The browser context closed.');
    // Only the variant's own media and zoom were applied; the restore stopped.
    expect(mockPage.emulateMedia).toHaveBeenCalledTimes(1);
    expect(mockPage.evaluate).toHaveBeenCalledTimes(2);
  });

  it('stops changing the page once the browser context closes and cancels its claim', async () => {
    const { context, mockPage, response } = createMatrixHarness('/tmp/canceled-claim.json');
    const tab = context.currentTabOrDie();
    const canceled = new AbortController();
    Object.assign(tab.context, { claimPage: () => ({ release: () => {}, canceled: canceled.signal }) });
    // The claim is released when the context closes, so another scan may own
    // the page by the time this one's wait ends.
    tab.waitForTimeout.mockImplementation(async () => {
      canceled.abort(new Error('The browser context closed.'));
    });
    const scan = vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));

    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 375, height: 812 } }],
    }), response)).rejects.toThrow('The browser context closed.');
    expect(scan).not.toHaveBeenCalled();
    // Only the first variant's own changes; neither the next variant nor the restore ran.
    expect(mockPage.setViewportSize).toHaveBeenCalledTimes(1);
    expect(mockPage.emulateMedia).toHaveBeenCalledTimes(1);
    expect(mockPage.evaluate).toHaveBeenCalledTimes(2);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('reports a dialog that opens while the last progress notification is sent instead of a report', async () => {
    const { context, mockPage, response } = createMatrixHarness('/tmp/late-dialog.json');
    const tab = context.currentTabOrDie();
    Object.assign(tab.context, { tools: [], config: {}, modalStateTools: [] });
    const modalStates: unknown[] = [];
    let openDialog!: (state: unknown) => void;
    Object.assign(tab, { modalStatesMarkdown: () => renderModalStates(tab.context as any, modalStates as any) });
    tab.modalStates.mockImplementation(() => modalStates as never[]);
    tab.on.mockImplementation((_event: string, listener: (state: unknown) => void) => { openDialog = listener; });
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));
    // Every variant step is already done; only the notification is unguarded.
    vi.spyOn(response, 'reportProgress').mockImplementation(async () => {
      const dialog = { type: 'dialog', description: '"alert" dialog with message "late"' };
      modalStates.push(dialog);
      openDialog(dialog);
    });
    // The paused page holds the restore's first step.
    const dialogClosed = Promise.withResolvers<undefined>();
    mockPage.setViewportSize.mockResolvedValueOnce(undefined).mockReturnValueOnce(dialogClosed.promise);

    const failure = await tool.handle(response.context, tool.schema.inputSchema.parse({ variants: [{ name: 'baseline' }], waitAfterApplyMs: 0 }), response).catch((error: Error) => error);
    expect(String(failure)).toContain('opened a dialog after the last variant was scanned');
    expect(String(failure)).toContain('the server will attempt to restore the original viewport, media and zoom once it does, so verify them before continuing');
    expect(String(failure)).not.toContain('are restored once it does');
    expect(writeFileSpy).not.toHaveBeenCalled();

    // The restore keeps running in the background and finishes once the dialog closes.
    const restored = tab.context.holdExclusiveUntil.mock.calls[0][1] as Promise<void>;
    dialogClosed.resolve(undefined);
    await restored;
    expect(mockPage.emulateMedia).toHaveBeenCalledTimes(2);
  });

  it('reports a dialog and starts the restore while a progress notification is stuck', async () => {
    const { context, mockPage, response } = createMatrixHarness('/tmp/stuck-progress.json');
    const tab = context.currentTabOrDie();
    Object.assign(tab.context, { tools: [], config: {}, modalStateTools: [] });
    const modalStates: unknown[] = [];
    let openDialog!: (state: unknown) => void;
    Object.assign(tab, { modalStatesMarkdown: () => renderModalStates(tab.context as any, modalStates as any) });
    tab.modalStates.mockImplementation(() => modalStates as never[]);
    tab.on.mockImplementation((_event: string, listener: (state: unknown) => void) => { openDialog = listener; });
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));
    // A client that stopped reading leaves the notification waiting for drain.
    const progress = vi.spyOn(response, 'reportProgress').mockImplementation(() => {
      setTimeout(() => {
        const dialog = { type: 'dialog', description: '"alert" dialog with message "stuck"' };
        modalStates.push(dialog);
        openDialog(dialog);
      }, 0);
      return new Promise<void>(() => {});
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const failure = await Promise.race([
      tool.handle(response.context, tool.schema.inputSchema.parse({ variants: [{ name: 'baseline' }, { name: 'dark', media: { colorScheme: 'dark' } }], waitAfterApplyMs: 0 }), response).catch((error: Error) => error),
      new Promise(resolve => timer = setTimeout(() => resolve('still waiting on progress'), 1000)),
    ]).finally(() => clearTimeout(timer));
    expect(String(failure)).toContain('opened a dialog during variant "baseline"');
    expect(progress).toHaveBeenCalledTimes(1);
    // The restore started as soon as the dialog was reported.
    expect(mockPage.setViewportSize).toHaveBeenCalledTimes(2);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('property: a dialog during any progress notification preempts the report and owns the page until restore settles', async () => {
    const scan = vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://matrix.test/', []));
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.nat(4), fc.boolean(), fc.boolean(),
        async (count, at, stuck, contextCloses) => {
          const { context, mockPage, response } = createMatrixHarness('/tmp/matrix-dialog.json');
          writeFileSpy.mockClear();
          scan.mockClear();
          const tab = context.currentTabOrDie();
          const release = vi.fn();
          const canceled = new AbortController();
          Object.assign(tab.context, { tools: [], modalStateTools: [], config: {} });
          tab.context.claimPage = () => ({ release, canceled: canceled.signal });
          Object.assign(tab, { modalStatesMarkdown: () => ['Dialog waiting.'] });
          let open!: (state: { type: string; description: string }) => void;
          tab.on.mockImplementation((_event, listener) => { open = listener; });
          let sent = 0;
          let blocked = false;
          const restoreGate = Promise.withResolvers<undefined>();
          mockPage.setViewportSize.mockImplementation(async () => blocked ? restoreGate.promise : undefined);
          vi.spyOn(response, 'reportProgress').mockImplementation(async () => {
            if (sent++ !== at % count)
              return;
            blocked = true;
            open({ type: 'dialog', description: 'Dialog waiting.' });
            if (stuck)
              await new Promise<void>(() => {});
          });
          const variants = Array.from({ length: count }, (_, i) => ({ name: 'v' + i }));
          const pending = tool.handle(response.context, tool.schema.inputSchema.parse({ variants, waitAfterApplyMs: 0 }), response);
          await expect(pending).rejects.toThrow(/opened a dialog.*will attempt to restore the original viewport, media and zoom/s);
          expect(scan).toHaveBeenCalledTimes(at % count + 1);
          expect(writeFileSpy).not.toHaveBeenCalled();
          expect(release).not.toHaveBeenCalled();
          const restoring = tab.context.holdExclusiveUntil.mock.calls[0][1] as Promise<void>;
          if (contextCloses)
            canceled.abort();
          restoreGate.resolve(undefined);
          await restoring.catch(() => {});
          await Promise.resolve();
          expect(release).toHaveBeenCalledTimes(1);
          expect(mockPage.emulateMedia).toHaveBeenCalledTimes(at % count + 1 + Number(!contextCloses));
        }), { numRuns: 14, examples: [[1, 0, true, false], [3, 2, false, true]] });
  });

  it('waits for active Axe before restoring the caller tab on cancellation', async () => {
    const { mockPage, response } = createMatrixHarness('/tmp/aborted.json');
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<ReturnType<typeof createAxeResult>>();
    const scan = vi.spyOn(axe, 'runAxeScan').mockImplementation(() => {
      started.resolve();
      return finished.promise;
    });
    const work = tool.handle(response.context, tool.schema.inputSchema.parse({}), response, controller.signal);
    const rejection = expect(work).rejects.toThrow('cancel active scan');
    await started.promise;
    controller.abort(new Error('cancel active scan'));
    // slop-check-ignore no-await-promise-resolve -- flush abort microtasks before checking that restoration has not started
    await Promise.resolve();
    expect(mockPage.setViewportSize).toHaveBeenCalledTimes(1);
    finished.resolve(createAxeResult('https://example.com/page', []));
    await rejection;
    expect(mockPage.setViewportSize).toHaveBeenCalledTimes(2);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('cancels a pending variant wait and restores state without scanning or writing', async () => {
    const { context, mockPage, response } = createMatrixHarness('/tmp/aborted.json');
    const controller = new AbortController();
    context.currentTabOrDie().waitForTimeout.mockImplementation(async () => {
      controller.abort(new Error('cancel matrix'));
      await new Promise(() => {});
    });
    const scan = vi.spyOn(axe, 'runAxeScan');
    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({}), response, controller.signal)).rejects.toThrow('cancel matrix');
    expect(mockPage.setViewportSize).toHaveBeenLastCalledWith({ width: 1024, height: 768 });
    expect(mockPage.emulateMedia).toHaveBeenLastCalledWith(defaultMedia);
    expect(scan).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('reserves an explicit report before changing the page', async () => {
    const { context, mockPage, response } = createMatrixHarness('/tmp/taken.json');
    context.currentTabOrDie().context.outputFile.mockRejectedValue(new Error('Output file already exists'));

    await expect(tool.handle(response.context, tool.schema.inputSchema.parse({ reportFile: 'taken.json' }), response))
        .rejects.toThrow('Output file already exists');

    expect(mockPage.viewportSize).not.toHaveBeenCalled();
  });

  it('passes tags, rule filters and scope selectors through to the axe scan', async () => {
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValue(createAxeResult('https://example.com/page', []));
    const { context, response } = createMatrixHarness('/tmp/scan-scope.json');

    await tool.handle(context as any, {
      variants: [{ name: 'baseline' }],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
      includeSelectors: ['#checkout'],
      excludeSelectors: ['#cookie-banner'],
      withRules: ['image-alt'],
      disableRules: ['color-contrast'],
    } as any, response);

    expect(runAxeScanSpy.mock.calls[0][1]).toEqual({
      tags: ['wcag2aa'],
      rules: ['image-alt'],
      disableRules: ['color-contrast'],
      include: ['#checkout'],
      exclude: ['#cookie-banner'],
    });

    // The report has to say which rule filter produced it, or a stored matrix
    // run cannot be told apart from a full scan.
    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.metadata.options.withRules).toEqual(['image-alt']);
    expect(report.metadata.options.disableRules).toEqual(['color-contrast']);
  });

  it.each([
    [{ withRules: ['image-altt'] }, /Unknown Axe rule id\(s\) in withRules: image-altt/],
    [{ withRules: ['image-alt'], disableRules: ['image-alt'] }, /disabled every rule in withRules/],
  ])('rejects run-wide rule filters before applying any variant (%o)', async (ruleParams, message) => {
    const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan');
    const { context, mockPage, response } = createMatrixHarness('/tmp/scan-invalid-rules.json');

    await expect(tool.handle(context as any, {
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: true,
      ...ruleParams,
    } as any, response)).rejects.toThrow(message);

    // The finally block restores emulation, but a reload has already discarded
    // form state by then, so nothing may touch the page before the check.
    expect(mockPage.setViewportSize).not.toHaveBeenCalled();
    expect(mockPage.emulateMedia).not.toHaveBeenCalled();
    expect(mockPage.reload).not.toHaveBeenCalled();
    expect(runAxeScanSpy).not.toHaveBeenCalled();
    expect(writeFileSpy).not.toHaveBeenCalled();
  });

  it('records incomplete results per variant only when enabled', async () => {
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(
        createAxeResult('https://example.com/page', ['color-contrast'], ['aria-hidden-focus'])
    );
    const baseParams = {
      variants: [{ name: 'baseline' }],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    };

    const included = createMatrixHarness('/tmp/scan-incomplete.json');
    await tool.handle(included.context as any, { ...baseParams, includeIncomplete: true } as any, included.response);
    const withIncomplete = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(withIncomplete.variants[0].incomplete.map((item: any) => item.id)).toEqual(['aria-hidden-focus']);
    // Incomplete rules must not be counted as violations or diffed as new.
    expect(withIncomplete.variants[0].violations.map((item: any) => item.id)).toEqual(['color-contrast']);
    expect(withIncomplete.variants[0].nodeCountByRuleId['aria-hidden-focus']).toBeUndefined();

    writeFileSpy.mockClear();
    const excluded = createMatrixHarness('/tmp/scan-no-incomplete.json');
    await tool.handle(excluded.context as any, { ...baseParams, includeIncomplete: false } as any, excluded.response);
    const withoutIncomplete = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(withoutIncomplete.variants[0].incomplete).toEqual([]);
    // "0" would be indistinguishable from "no needs-review findings".
    expect(included.response.result()).toMatch(/^baseline \| 1 \| 1 \| 1 \| /m);
    expect(excluded.response.result()).toMatch(/^baseline \| 1 \| 1 \| - \| /m);
    // Same reasoning for structuredContent, which carries no includeIncomplete
    // flag for consumers to disambiguate a 0 with.
    expect((included.response.structuredContent() as any).variants[0].totalIncomplete).toBe(1);
    expect((excluded.response.structuredContent() as any).variants[0].totalIncomplete).toBeNull();
  });

  it.each([1, 2, 50])('keeps full deduplicated totals and deltas when the node detail cap is %i', async maxNodesPerViolation => {
    const baseline = createAxeResult('https://example.com/page', ['image-alt']);
    const mobile = createAxeResult('https://example.com/page', ['image-alt', 'label']);
    for (const [result, count] of [[baseline, 3], [mobile, 4]] as const) {
      const violation = result.violations[0];
      violation.nodes = Array.from({ length: count }, (_, index) => ({
        ...violation.nodes[0], target: [`#image-${index}`],
      }));
      violation.nodes.push({ ...violation.nodes[0] });
    }
    mobile.violations[1].nodes.push({ ...mobile.violations[1].nodes[0], target: ['#second-label'] });
    vi.spyOn(axe, 'runAxeScan').mockResolvedValueOnce(baseline).mockResolvedValueOnce(mobile);
    const { response } = createMatrixHarness('/tmp/scan-counts.json');

    await tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile' }],
      maxNodesPerViolation,
      waitAfterApplyMs: 0,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.variants[0].summary).toEqual({
      totalRules: 1, totalNodes: 3, byImpact: { moderate: 3 }, byRuleId: { 'image-alt': 3 },
    });
    expect(report.variants[1].summary).toEqual({
      totalRules: 2, totalNodes: 6, byImpact: { moderate: 6 }, byRuleId: { 'image-alt': 4, 'label': 2 },
    });
    expect(report.variants[0].violations[0].nodes).toHaveLength(Math.min(maxNodesPerViolation, 3));
    expect(report.variants[1].violations[0].nodes).toHaveLength(Math.min(maxNodesPerViolation, 4));
    expect(report.variants[1].violations[1].nodes).toHaveLength(Math.min(maxNodesPerViolation, 2));
    expect(report.variants[1].nodeCountByRuleId).toEqual({ 'image-alt': 4, 'label': 2 });
    expect(report.variants[1].diffFromBaseline).toEqual({
      newViolationIds: ['label'], resolvedViolationIds: [],
      changedCounts: { 'image-alt': { baseline: 3, variant: 4 }, 'label': { baseline: 0, variant: 2 } },
    });
    expect(response.structuredContent()).toMatchObject({ variants: [{ totalNodes: 3 }, { totalNodes: 6 }] });
    expect(response.result()).toContain('baseline | 1 | 3 | 0 | -');
    expect(response.result()).toContain('mobile | 2 | 6 | 0 | label');
  });

  it('compares distinct, structured target paths beyond the node detail cap, independently of HTML and order', async () => {
    const common = ['#always'];
    // Each pair would collide if the frame/shadow path were flattened.
    const inShadow: axe.AxeNode['target'] = ['#frame', ['#host', 'img']];
    const inFrames = ['#frame', '#host', 'img'];
    const baselinePaths = [common, inShadow, ['#before'], ['#before']];
    const mobilePaths = [common, inFrames, ['#after'], ['#after']];
    const makeScan = (paths: axe.AxeNode['target'][], htmlPrefix: string) => {
      const scan = createAxeResult('https://example.com/page', ['image-alt']);
      scan.violations[0].nodes = paths.map((target, index) => ({
        target, html: `<img data-state="${htmlPrefix}-${index}">`, failureSummary: null,
      }));
      return scan;
    };
    const scan = vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(makeScan(baselinePaths, 'desktop'))
        .mockResolvedValueOnce(makeScan(mobilePaths, 'mobile'))
        .mockResolvedValueOnce(makeScan([...baselinePaths].reverse(), 'reordered'));
    const { response } = createMatrixHarness('/tmp/scan-target-changes.json');

    await tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile' }, { name: 'reordered' }],
      maxNodesPerViolation: 1,
      waitAfterApplyMs: 0,
    }), response);

    const { variants } = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(scan).toHaveBeenCalledTimes(3);
    for (const variant of variants) {
      expect(variant.summary.totalNodes).toBe(4);
      expect(variant.diffFromBaseline).toEqual({ newViolationIds: [], resolvedViolationIds: [], changedCounts: {} });
    }
    expect(variants[1].violations[0].nodes.map((node: axe.AxeNode) => node.target)).toEqual([common]);
    expect(variants[0].targetChangesFromBaseline).toEqual({});
    expect(variants[1].targetChangesFromBaseline).toEqual({
      'image-alt': { added: { count: 2, samples: [inFrames] }, removed: { count: 2, samples: [inShadow] } },
    });
    expect(variants[2].targetChangesFromBaseline).toEqual({});
    expect(response.structuredContent()).toMatchObject({ variants: [
      { changedTargetRuleIds: [] }, { changedRuleIds: [], changedTargetRuleIds: ['image-alt'] }, { changedTargetRuleIds: [] },
    ] });
    expect(response.result()).toContain('mobile | 1 | 4 | 0 | - | 1');
  });

  it('property: target deltas count distinct frame/shadow paths across the entire scan, not HTML changes or detail samples', async () => {
    const paths: axe.AxeNode['target'][] = [['#frame', ['#host', 'img']], ['#frame', '#host', 'img'], ['#item'], ['#before'], ['#after']];
    const sequence = fc.array(fc.integer({ min: 0, max: paths.length - 1 }), { maxLength: 16 });
    const scan = vi.spyOn(axe, 'runAxeScan');
    await fc.assert(fc.asyncProperty(sequence, sequence, fc.integer({ min: 1, max: 3 }), async (before, after, cap) => {
      for (const [variant, indexes] of [before, after].entries()) {
        const result = createAxeResult('https://matrix.test/', indexes.length ? ['image-alt'] : []);
        if (indexes.length) {
          result.violations[0].nodes = indexes.map((i, position) => ({
            target: paths[i], html: '<img data-state="' + variant + '-' + position + '">', failureSummary: null,
          }));
        }
        scan.mockResolvedValueOnce(result);
      }
      const { response } = createMatrixHarness('/tmp/matrix-paths.json');
      await tool.handle(response.context, tool.schema.inputSchema.parse({
        variants: [{ name: 'before' }, { name: 'after' }], maxNodesPerViolation: cap, waitAfterApplyMs: 0,
      }), response);
      const difference = (source: number[], other: number[]) => {
        const changed = [...new Set(source)].filter(id => !other.includes(id));
        return { count: changed.length, samples: changed.slice(0, cap).map(id => paths[id]) };
      };
      const added = difference(after, before);
      const removed = difference(before, after);
      const observed = JSON.parse(String(writeFileSpy.mock.lastCall![1])).variants[1];
      expect(observed.targetChangesFromBaseline).toEqual(added.count || removed.count ? { 'image-alt': { added, removed } } : {});
    }), { numRuns: 30, examples: [[[2, 0, 3, 3], [2, 1, 4, 4], 1], [[0, 1, 2], [2, 1, 0], 1]] });
  });

  it.each([
    { name: 'resolution', baselineViolations: ['image-alt'], baselineIncomplete: [], variantViolations: [], variantIncomplete: ['image-alt'] },
    { name: 'introduction', baselineViolations: [], baselineIncomplete: ['image-alt'], variantViolations: ['image-alt'], variantIncomplete: [] },
    { name: 'baseline count', baselineViolations: ['image-alt'], baselineIncomplete: ['image-alt'], variantViolations: ['image-alt'], variantIncomplete: [] },
    { name: 'variant count', baselineViolations: ['image-alt'], baselineIncomplete: [], variantViolations: ['image-alt'], variantIncomplete: ['image-alt'] },
  ])('withholds unsupported $name deltas even when incomplete details are hidden', async testCase => {
    const baseline = createAxeResult('https://example.com/page', testCase.baselineViolations, testCase.baselineIncomplete);
    const variant = createAxeResult('https://example.com/page', testCase.variantViolations, testCase.variantIncomplete);
    if (variant.violations.length)
      variant.violations[0].nodes.push({ ...variant.violations[0].nodes[0], target: ['#second-image'] });
    vi.spyOn(axe, 'runAxeScan').mockResolvedValueOnce(baseline).mockResolvedValueOnce(variant);
    const { response } = createMatrixHarness('/tmp/scan-incomplete-delta.json');

    await tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile' }],
      includeIncomplete: false,
      waitAfterApplyMs: 0,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.version).toBe('v2');
    expect(report.variants[1].diffFromBaseline).toBeNull();
    expect(report.variants[1].targetChangesFromBaseline).toBeNull();
    expect(report.variants[1].comparisonIncompleteRuleIds).toEqual(['image-alt']);
    expect(report.variants[0].comparisonIncompleteRuleIds).toEqual(
        testCase.baselineViolations.length && testCase.baselineIncomplete.length ? ['image-alt'] : []
    );
    if (testCase.baselineViolations.length && testCase.baselineIncomplete.length)
      expect(report.variants[0].diffFromBaseline).toBeNull();
    else
      expect(report.variants[0].diffFromBaseline).not.toBeNull();
    expect(report.variants[0].incomplete).toEqual([]);
    expect(report.variants[1].incomplete).toEqual([]);
    expect(response.structuredContent()).toMatchObject({
      version: 'v2',
      variants: [{}, {
        totalIncomplete: null,
        comparisonIncompleteRuleIds: ['image-alt'],
        newViolationIds: null, resolvedViolationIds: null, changedRuleIds: null, changedTargetRuleIds: null,
      }],
    });
    expect(response.result()).toContain('n/a (incomplete checks: image-alt)');
    expect(response.result()).not.toContain('coverage differs');
  });

  it('withholds default-mode comparisons for incomplete rules despite complete frame coverage', async () => {
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['image-alt']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', [], ['image-alt']));
    const { response } = createMatrixHarness('/tmp/scan-default-incomplete-delta.json');

    await tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile' }],
      waitAfterApplyMs: 0,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.variants.map((variant: { unscannedFrames: string[] }) => variant.unscannedFrames)).toEqual([[], []]);
    expect(report.variants[1].diffFromBaseline).toBeNull();
    expect(report.variants[1].comparisonIncompleteRuleIds).toEqual(['image-alt']);
    expect(report.variants[1].incomplete.map((entry: axe.AxeViolation) => entry.id)).toEqual(['image-alt']);
    expect(response.structuredContent()).toMatchObject({ variants: [{}, {
      totalIncomplete: 1,
      comparisonIncompleteRuleIds: ['image-alt'],
      newViolationIds: null, resolvedViolationIds: null, changedRuleIds: null,
    }] });
    expect(response.result()).toContain('n/a (incomplete checks: image-alt)');
    expect(response.result()).not.toContain('coverage differs');
  });

  it('compares confirmed violations despite unrelated incomplete rules', async () => {
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['image-alt'], ['color-contrast']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['label'], ['aria-hidden-focus']));
    const { response } = createMatrixHarness('/tmp/scan-unrelated-incomplete.json');

    await tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile' }],
      waitAfterApplyMs: 0,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.variants[1].comparisonIncompleteRuleIds).toEqual([]);
    expect(report.variants[1].diffFromBaseline).toEqual({
      newViolationIds: ['label'], resolvedViolationIds: ['image-alt'],
      changedCounts: { 'image-alt': { baseline: 1, variant: 0 }, 'label': { baseline: 0, variant: 1 } },
    });
    expect(report.variants[1].targetChangesFromBaseline).toEqual({
      'image-alt': { added: { count: 0, samples: [] }, removed: { count: 1, samples: [['#target']] } },
      'label': { added: { count: 1, samples: [['#target']] }, removed: { count: 0, samples: [] } },
    });
    expect(response.structuredContent()).toMatchObject({ variants: [{ comparisonIncompleteRuleIds: [] }, { comparisonIncompleteRuleIds: [] }] });
  });

  it('reports both missing coverage and incomplete comparisons without hiding incomplete details', async () => {
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['label', 'image-alt']))
        .mockResolvedValueOnce({
          ...createAxeResult('https://example.com/page', [], ['label', 'image-alt', 'label']),
          unscannedFrames: ['https://widget.example/'],
        });
    const { response } = createMatrixHarness('/tmp/scan-two-comparison-reasons.json');

    await tool.handle(response.context, tool.schema.inputSchema.parse({
      variants: [{ name: 'baseline' }, { name: 'mobile' }],
      waitAfterApplyMs: 0,
    }), response);

    const report = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(report.variants[1].diffFromBaseline).toBeNull();
    expect(report.variants[1].comparisonIncompleteRuleIds).toEqual(['image-alt', 'label']);
    expect(report.variants[1].incomplete).toHaveLength(3);
    expect(response.structuredContent()).toMatchObject({ variants: [{}, {
      unscannedFrames: ['https://widget.example/'], comparisonIncompleteRuleIds: ['image-alt', 'label'],
      newViolationIds: null, resolvedViolationIds: null, changedRuleIds: null,
    }] });
    expect(response.result()).toContain('n/a (coverage differs; incomplete checks: image-alt, label)');
  });

  it('runs variants in baseline-first order and computes baseline diffs', async () => {
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState(''))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async () => '/tmp/scan-matrix.json'),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {});

    const results = [
      createAxeResult('https://example.com/page', ['color-contrast']),
      createAxeResult('https://example.com/page', ['color-contrast', 'label']),
      createAxeResult('https://example.com/page', ['color-contrast']),
      createAxeResult('https://example.com/page', ['aria-roles']),
      createAxeResult('https://example.com/page', ['color-contrast']),
      createAxeResult('https://example.com/page', ['color-contrast']),
    ];

    let callIndex = 0;
    vi.spyOn(axe, 'runAxeScan').mockImplementation(async () => {
      const result = results[callIndex];
      callIndex++;
      return result;
    });

    await tool.handle(mockContext as any, {
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.variants[0].name).toBe('baseline');
    expect(report.variants).toHaveLength(6);
    expect(report.variants[1].diffFromBaseline.newViolationIds).toContain('label');
    expect(report.variants[3].diffFromBaseline.resolvedViolationIds).toContain('color-contrast');
  });

  it('restores viewport, media emulation, and zoom in finally', async () => {
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState('150%'))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn(() => ({ width: 1280, height: 720 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async () => '/tmp/scan-matrix.json'),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {});

    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', ['color-contrast']));

    await tool.handle(mockContext as any, {
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 375, height: 812 } }],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    const lastViewportCall = mockPage.setViewportSize.mock.calls.at(-1);
    const lastMediaCall = mockPage.emulateMedia.mock.calls.at(-1);
    const lastEvaluateCall = mockPage.evaluate.mock.calls.at(-1);

    expect(lastViewportCall?.[0]).toEqual({ width: 1280, height: 720 });
    expect(lastMediaCall?.[0]).toEqual(defaultMedia);
    expect(lastEvaluateCall?.[1]).toBe('150%');
  });

  it('keeps the session’s own media emulation across the scan', async () => {
    // A context created with colorScheme "dark" is the state this page is meant
    // to be audited in. Passing null for the properties a variant leaves unset
    // resets them to the browser default instead, so the baseline would be
    // scanned light and the page would stay light after the tool returned.
    const configured = { colorScheme: 'dark', reducedMotion: 'reduce' };
    const { context, mockPage, response } = createMatrixHarness('/tmp/scan-configured-media.json');
    mockPage.evaluate = vi.fn()
        .mockResolvedValueOnce(pageState('', configured))
        .mockResolvedValue(undefined) as any;

    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));

    await tool.handle(context as any, {
      variants: [{ name: 'baseline' }, { name: 'forced-colors', media: { forcedColors: 'active' } }],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    const media = { ...defaultMedia, ...configured };
    // The baseline variant sets nothing of its own, so it runs as configured.
    expect(mockPage.emulateMedia.mock.calls[0][0]).toEqual(media);
    // A variant overrides only the property it names.
    expect(mockPage.emulateMedia.mock.calls[1][0]).toEqual({ ...media, forcedColors: 'active' });
    // And the page is handed back in the state it arrived in.
    expect(mockPage.emulateMedia.mock.calls.at(-1)?.[0]).toEqual(media);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.variants[0].applied.media.colorScheme).toBe('dark');
  });

  it('reports no baseline delta when the two scans covered different documents', async () => {
    // A rule missing from a variant whose iframe went unscanned has not been
    // "resolved" - the document it lives in was never looked at. Reporting that
    // as a delta states an accessibility outcome the run cannot support.
    const { context, response } = createMatrixHarness('/tmp/scan-partial-delta.json');
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast', 'label']))
        .mockResolvedValueOnce({
          ...createAxeResult('https://example.com/page', ['color-contrast']),
          unscannedFrames: ['https://widget.example/'],
        });

    await tool.handle(context as any, {
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 375, height: 812 } }],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.version).toBe('v2');
    // The baseline itself was fully covered, so it still compares with itself.
    expect(report.variants[0].diffFromBaseline).not.toBeNull();
    // "label" is absent from the variant only because a frame went unscanned.
    expect(report.variants[1].diffFromBaseline).toBeNull();
    expect(report.variants[1].targetChangesFromBaseline).toBeNull();

    const structured = response.structuredContent() as any;
    expect(structured.version).toBe('v2');
    // null, not [] - an empty list would read as "compared, nothing changed".
    expect(structured.variants[1].resolvedViolationIds).toBeNull();
    expect(structured.variants[1].newViolationIds).toBeNull();
    expect(structured.variants[1].changedRuleIds).toBeNull();
    expect(structured.variants[1].changedTargetRuleIds).toBeNull();
    expect(response.result()).toContain('n/a (coverage differs) | n/a');
  });

  it('reports no delta on a complete variant when the baseline is the incomplete one', async () => {
    // The mirror of the case above. A fully scanned variant still cannot be
    // compared against a baseline that missed a frame, and the reason must not
    // read as though this variant were the partial one - the gap is upstream.
    const { context, response } = createMatrixHarness('/tmp/scan-partial-baseline.json');
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce({
          ...createAxeResult('https://example.com/page', ['color-contrast']),
          unscannedFrames: ['https://widget.example/'],
        })
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']));

    await tool.handle(context as any, {
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 375, height: 812 } }],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    // Neither row is comparable: the baseline is the one with the gap.
    expect(report.variants[0].targetChangesFromBaseline).toBeNull();
    expect(report.variants[1].targetChangesFromBaseline).toBeNull();
    expect(report.variants[0].diffFromBaseline).toBeNull();
    expect(report.variants[1].diffFromBaseline).toBeNull();
    expect(report.variants[1].unscannedFrames).toEqual([]);

    const structured = response.structuredContent() as any;
    expect(structured.variants[1].newViolationIds).toBeNull();
    // The wording must not blame the variant for the baseline's missing frame.
    expect(response.result()).not.toContain('partial scan');
    expect(response.result()).toContain('n/a (coverage differs)');
  });

  it('leaves an unnameable color scheme un-emulated rather than pinning it light', async () => {
    // If neither media query matches, the page is in a state emulateMedia
    // cannot name. Recording it as "light" would emulate a preference the page
    // never had, and leave it emulated after the tool returned.
    const { context, mockPage, response } = createMatrixHarness('/tmp/scan-unnamed-scheme.json');
    mockPage.evaluate = vi.fn()
        .mockResolvedValueOnce(pageState('', { colorScheme: null }))
        .mockResolvedValue(undefined) as any;

    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));

    await tool.handle(context as any, {
      variants: [{ name: 'baseline' }],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    expect(mockPage.emulateMedia.mock.calls[0][0].colorScheme).toBeNull();
    expect(mockPage.emulateMedia.mock.calls.at(-1)?.[0].colorScheme).toBeNull();
  });

  it('applies zoom after a reload, not before it', async () => {
    // Zoom is an inline style on documentElement, so a reload discards it while
    // the viewport and media emulation survive. Applying it first would scan the
    // variant unzoomed while applied.zoomPercent still claimed 200.
    const { context, mockPage, response } = createMatrixHarness('/tmp/scan-reload-zoom.json');
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', []));

    await tool.handle(context as any, {
      variants: [{ name: 'zoom-200', zoomPercent: 200 }],
      violationsTag: ['wcag2aa'],
      includeIncomplete: false,
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: true,
    } as any, response);

    const zoomCallIndex = mockPage.evaluate.mock.calls.findIndex(call => call[1] === '200%');
    expect(zoomCallIndex).toBeGreaterThan(-1);
    expect(mockPage.evaluate.mock.invocationCallOrder[zoomCallIndex])
        .toBeGreaterThan(mockPage.reload.mock.invocationCallOrder[0]);
  });

  it('runs only custom variants and treats first variant as baseline', async () => {
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState(''))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async () => '/tmp/scan-custom.json'),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {});
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['aria-roles']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['aria-roles', 'label']));

    await tool.handle(mockContext as any, {
      variants: [
        { name: 'narrow', viewport: { width: 320, height: 568 } },
        { name: 'wide', viewport: { width: 1920, height: 1080 } },
      ],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.variants).toHaveLength(2);
    expect(report.variants[0].name).toBe('narrow');
    expect(report.variants[1].name).toBe('wide');
    expect(report.variants[1].diffFromBaseline.newViolationIds).toContain('label');
  });

  it('records forced-colors/contrast media and zoomPercent metadata in report', async () => {
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState(''))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async () => '/tmp/scan-metadata.json'),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {});
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']));

    await tool.handle(mockContext as any, {
      variants: [
        { name: 'forced-colors', media: { forcedColors: 'active', contrast: 'more' } },
        { name: 'zoom-400', zoomPercent: 400 },
      ],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    const report = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(report.variants[0].applied.media.forcedColors).toBe('active');
    expect(report.variants[0].applied.media.contrast).toBe('more');
    expect(report.variants[1].applied.zoomPercent).toBe(400);
  });

  it('reloads page between variants when reloadBetweenVariants=true', async () => {
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState(''))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async () => '/tmp/scan-reload.json'),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {});
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']));

    await tool.handle(mockContext as any, {
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 390, height: 844 } }],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: true,
    } as any, response);

    expect(mockPage.reload).toHaveBeenCalledTimes(2);
  });

  it('restores page state even when axe scan fails mid-run', async () => {
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState('125%'))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn(() => ({ width: 1440, height: 900 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async () => '/tmp/scan-error.json'),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {});
    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']))
        .mockRejectedValueOnce(new Error('axe crashed'));

    await expect(tool.handle(mockContext as any, {
      variants: [{ name: 'baseline' }, { name: 'mobile', viewport: { width: 390, height: 844 } }],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response)).rejects.toThrow('axe crashed');

    const lastViewportCall = mockPage.setViewportSize.mock.calls.at(-1);
    const lastMediaCall = mockPage.emulateMedia.mock.calls.at(-1);
    const lastEvaluateCall = mockPage.evaluate.mock.calls.at(-1);
    expect(lastViewportCall?.[0]).toEqual({ width: 1440, height: 900 });
    expect(lastMediaCall?.[0]).toEqual(defaultMedia);
    expect(lastEvaluateCall?.[1]).toBe('125%');
  });

  it('writes report using custom reportFile name', async () => {
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState(''))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async (name: string) => `/tmp/${name}`),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {});
    vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/page', ['color-contrast']));

    await tool.handle(mockContext as any, {
      variants: [{ name: 'baseline' }],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
      reportFile: 'my-matrix.json',
    } as any, response);

    expect(writeFileSpy).toHaveBeenCalledWith('/tmp/my-matrix.json', expect.any(String), 'utf-8');
    expect(response.result()).toContain('JSON report: /tmp/my-matrix.json');
  });

  it('emits progress notifications as variants finish', async () => {
    const sendNotification = vi.fn(async () => undefined);
    const evaluateMock = vi.fn()
        .mockResolvedValueOnce(pageState(''))
        .mockResolvedValue(undefined);

    const mockPage = {
      url: vi.fn(() => 'https://example.com/page'),
      viewportSize: vi.fn((): { width: number, height: number } | null => ({ width: 1024, height: 768 })),
      setViewportSize: vi.fn(async () => undefined),
      emulateMedia: vi.fn(async () => undefined),
      evaluate: evaluateMock,
      reload: vi.fn(async () => undefined),
    };

    const mockTab = {
      page: mockPage,
      waitForTimeout: vi.fn(async () => undefined),
      modalStates: vi.fn(() => []),
      on: vi.fn(),
      off: vi.fn(),
      context: {
        outputFile: vi.fn(async () => '/tmp/scan-progress.json'),
        holdExclusiveUntil: vi.fn(),
        claimPage,
      },
    };

    const mockContext = {
      currentTabOrDie: vi.fn(() => mockTab),
      config: {},
    };

    const response = new Response(mockContext as any, 'scan_page_matrix', {}, {
      _meta: { progressToken: 'progress-matrix' },
      sendNotification,
      signal: new AbortController().signal,
      requestId: 1,
    });

    vi.spyOn(axe, 'runAxeScan')
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['color-contrast']))
        .mockResolvedValueOnce(createAxeResult('https://example.com/page', ['label']));

    await tool.handle(mockContext as any, {
      variants: [
        { name: 'baseline' },
        { name: 'mobile', viewport: { width: 390, height: 844 } },
      ],
      violationsTag: ['wcag2aa'],
      maxNodesPerViolation: 10,
      waitAfterApplyMs: 0,
      reloadBetweenVariants: false,
    } as any, response);

    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(sendNotification).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({
        progressToken: 'progress-matrix',
        progress: 1,
        total: 2,
        message: expect.stringContaining('baseline'),
      }),
    }));
    expect(sendNotification).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({
        progressToken: 'progress-matrix',
        progress: 2,
        total: 2,
        message: expect.stringContaining('mobile'),
      }),
    }));
  });
});
