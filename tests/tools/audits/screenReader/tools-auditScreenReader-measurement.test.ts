import fc from 'fast-check';
import fs from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import auditScreenReaderTools, { parseAriaSnapshot } from '../../../../src/tools/audits/auditScreenReader.js';
import { Response } from '../../../../src/response.js';
import { measureScreenReaderElements } from '../../../../src/tools/audits/screenReaderMeasurement.js';
import { createToolHarness, rect, snapshotOf } from './auditScreenReaderHarness.js';

describe('screen-reader measurement contract', () => {
  it('property: the Axe name build uses the actual owner’s deadline: ten seconds on main, one on children', async () => {
    const delay = fc.constantFrom(50, 999, 1001, 5000, 9999, 10001);
    await fc.assert(fc.asyncProperty(delay, delay, async (main, child) => {
      const snapshot = snapshotOf(['e1', 'f1e2', 'f2e3'].map(ref => ({ role: 'button', ref })));
      const harness = createToolHarness({ snapshot, frameCount: 3, installAxeDelayFor: i => [main, child, 0][i] });
      const pending = measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), { maxElements: 3, checkNames: true });
      await vi.runAllTimersAsync();
      const measured = await pending;
      const expected = [main < 10000, child < 1000, true];
      expect(expected.map((_, i) => measured.factsByIndex.get(i + 1)?.nameMeasured ?? false)).toEqual(expected);
      expect(measured.limitations.unresolvedElements).toBe(expected.filter(available => !available).length);
    }), { numRuns: 14, examples: [[5000, 5000], [10001, 999]] });
  });

  it('property: concurrent readers share the frame limit until actual settlement, and later audits can recover', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 2, max: 7 }), fc.boolean(),
        async (readers, frameCount, timeout) => {
          const snapshot = snapshotOf(Array.from({ length: frameCount }, (_, i) => ({ ref: 'b' + i, role: 'button' })));
          let delay = timeout ? 1500 : 10;
          const harness = createToolHarness({ snapshot, frameCount, childFrames: true, frameReadDelayFor: () => delay });
          const measure = () => measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot),
              { maxElements: frameCount, checkNames: false });
          const pending = Promise.allSettled(Array.from({ length: readers }, measure));
          await vi.runAllTimersAsync();
          const results = await pending;
          for (const result of results) {
            if (timeout) {
              expect(result.status).toBe('rejected');
            } else {
              expect(result).toMatchObject({ status: 'fulfilled', value: {
                analyzedElements: frameCount, limitations: { unresolvedElements: 0, stoppedAtFrameWorkLimit: null },
              } });
            }
          }
          expect(harness.frameConcurrency.max).toBeLessThanOrEqual(4);
          expect(harness.frameConcurrency.current).toBe(0);
          delay = 0;
          const retry = measure();
          await vi.runAllTimersAsync();
          expect((await retry).factsByIndex.size).toBe(frameCount);
        }), { numRuns: 14, examples: [[2, 6, true], [3, 5, false]] });
  });

  it('property: hidden and stale refs do not spend the reachable budget or shift evidence onto another snapshot node', async () => {
    const status = fc.constantFrom('visible', 'hidden', 'stale');
    await fc.assert(fc.asyncProperty(fc.array(status, { minLength: 1, maxLength: 32 }), fc.integer({ min: 1, max: 10 }),
        async (entries, limit) => {
          const byIndex = ['visible', ...entries]; // At least one ref resolves, so the audit can publish a partial result.
          const snapshot = snapshotOf(byIndex.map((_, i) => ({ ref: 'b' + i, role: 'button' })));
          const statusOf = (ref: string) => byIndex[Number(ref.slice(1))];
          const harness = createToolHarness({
            snapshot, frameCount: 3, staleRefs: ref => statusOf(ref) === 'stale',
            factsFor: ref => ({ selector: '#' + ref, ariaHidden: statusOf(ref) === 'hidden' }),
          });
          const nodes = parseAriaSnapshot(snapshot);
          const result = await measureScreenReaderElements(harness.context.currentTabOrDie().page, nodes, { maxElements: limit, checkNames: false });
          let count = 0;
          let visible = 0;
          while (visible < limit && count < Math.min(2 * limit, byIndex.length)) {
            if (byIndex[count] === 'visible')
              visible++;
            count++;
          }
          const considered = byIndex.slice(0, count);
          expect(result.analyzedElements).toBe(count);
          expect(result.limitations.unresolvedElements).toBe(considered.filter(status => status === 'stale').length);
          expect(result.limitations.truncatedElements).toBe(byIndex.length - count);
          const measuredRefs = nodes.flatMap((n, i) => result.factsByIndex.has(i) ? [result.factsByIndex.get(i)!.selector] : []);
          expect(measuredRefs).toEqual(considered.flatMap((status, i) => status === 'stale' ? [] : ['#b' + i]));
        }), { numRuns: 32, examples: [[['hidden', 'stale', 'visible', 'visible'], 2]] });
  });

  it('returns snapshot-indexed facts, limitations and reachable-budget progress', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf([
        { role: 'img', ref: 'h0' },
        ...Array.from({ length: 4 }, (_, index) => ({ role: 'button', ref: `b${index + 1}` })),
      ]),
      staleRefs: ref => ref === 'b2',
      factsFor: ref => ref === 'h0' ? { ariaHidden: true } : {},
    });
    const reportProgress = vi.fn<(progress: { progress: number; total: number; message: string }) => Promise<void>>().mockResolvedValue(undefined);

    const measured = await measureScreenReaderElements(
        harness.context.currentTabOrDie().page, parseAriaSnapshot(await harness.context.currentTabOrDie().page.ariaSnapshot()),
        { maxElements: 2, checkNames: false, reportProgress });

    expect([...measured.factsByIndex.keys()]).toEqual([1, 2, 4]);
    expect(measured).toMatchObject({
      totalElements: 5,
      analyzedElements: 4,
      limitations: {
        unresolvedElements: 1,
        unmeasuredNames: 0,
        truncatedElements: 1,
        stoppedAtFrameWorkLimit: null,
        stoppedAtRefWorkLimit: null,
      },
    });
    expect(reportProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { progress: 2, total: 4, message: 'Measured 2 accessibility tree elements (1/2 screen-reader-reachable)' },
      { progress: 3, total: 4, message: 'Measured 3 accessibility tree elements (1/2 screen-reader-reachable)' },
      { progress: 4, total: 4, message: 'Measured 4 accessibility tree elements (2/2 screen-reader-reachable)' },
    ]);
    expect(harness.disposals.count).toBe(3);
    expect(harness.installs.count).toBe(0);
  });

  it('bounds an entirely hidden snapshot independently of the reachable budget', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 12 }, (_, index) => ({ role: 'img', ref: `h${index}` }))),
      factsFor: () => ({ ariaHidden: true }),
    });

    const measured = await measureScreenReaderElements(
        harness.context.currentTabOrDie().page, parseAriaSnapshot(await harness.context.currentTabOrDie().page.ariaSnapshot()),
        { maxElements: 5, checkNames: false });

    expect(measured.analyzedElements).toBe(10);
    expect(measured.factsByIndex.size).toBe(10);
    expect(measured.limitations).toEqual({
      unresolvedElements: 0,
      unmeasuredNames: 0,
      truncatedElements: 2,
      stoppedAtFrameWorkLimit: null,
      stoppedAtRefWorkLimit: null,
    });
  });

  it('returns a stable partial measurement while late reads retain ownership until settlement', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      childFrames: true,
      frameReadDelayFor: frameIndex => frameIndex < 2 ? 0 : 1_500,
    });
    const page = harness.context.currentTabOrDie().page;
    const nodes = parseAriaSnapshot(await page.ariaSnapshot());
    const pending = measureScreenReaderElements(page, nodes, { maxElements: 8, checkNames: false });
    await vi.advanceTimersByTimeAsync(1_100);
    const measured = await pending;

    expect(measured.factsByIndex.size).toBe(2);
    expect(measured.limitations).toEqual({
      unresolvedElements: 6,
      unmeasuredNames: 0,
      truncatedElements: 0,
      stoppedAtFrameWorkLimit: 4,
      stoppedAtRefWorkLimit: null,
    });
    expect(harness.frameConcurrency.current).toBe(4);
    expect(harness.disposals.count).toBe(4);
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.frameConcurrency.current).toBe(0);
    expect(harness.disposals.count).toBe(8);
    expect(measured.factsByIndex.size).toBe(2);
    expect(measured.limitations.unresolvedElements).toBe(6);
  });
});

describe('audit_screen_reader tool measurement', () => {
  const tool = auditScreenReaderTools.find(entry => entry.schema.name === 'audit_screen_reader')!;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  async function run(harness: ReturnType<typeof createToolHarness>, maxElements: number, checkNames = true, checkReadingOrder = true) {
    const response = new Response(harness.context, 'audit_screen_reader', {});
    await tool.handle(harness.context, {
      checkNames,
      checkReadingOrder,
      maxElements,
      maxFindingsPerCheck: 20,
    }, response);
    return response.result();
  }

  it('reserves an explicit report before reading the accessibility tree', async () => {
    const harness = createToolHarness({ snapshot: '- button "Save" [ref=e1]' });
    harness.outputFile.mockRejectedValue(new Error('Output file already exists'));
    const response = new Response(harness.context, 'audit_screen_reader', {});

    await expect(tool.handle(harness.context, tool.schema.inputSchema.parse({ reportFile: 'taken.json' }), response))
        .rejects.toThrow('Output file already exists');

    expect(harness.context.currentTabOrDie().page.ariaSnapshot).not.toHaveBeenCalled();
  });

  it('spends the element budget on elements a screen reader can reach', async () => {
    // The AI snapshot also refs aria-hidden subtrees: slicing the raw ref list
    // let 60 decorative icons eat the whole budget and hide the two real defects.
    const harness = createToolHarness({
      snapshot: snapshotOf([
        ...Array.from({ length: 60 }, (_, index) => ({ role: 'img', ref: `h${index}` })),
        { role: 'button', ref: 'b1' },
        { role: 'button', ref: 'b2' },
      ]),
      factsFor: ref => ref.startsWith('h') ? { ariaHidden: true } : {},
    });

    const result = await run(harness, 50);
    expect(result).toContain('Elements analyzed: 62');
    expect(result).toContain('missing-accessible-name | 2');
  });

  it('still stops at the budget when every element is reachable', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 62 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    });

    const result = await run(harness, 50);
    expect(result).toContain('Elements analyzed: 50');
    expect(result).toContain('truncated: analyzed the first 50 of 62');
    expect(result).toContain('missing-accessible-name | 50');
  });

  it('stops at the budget when it is not a multiple of the chunk size', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    });

    // A whole extra chunk used to be taken: 100 elements analyzed for maxElements 51.
    expect(await run(harness, 51)).toContain('Elements analyzed: 51');
    expect(await run(createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    }), 5)).toContain('Elements analyzed: 5');
    expect(await run(createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 460 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    }), 201)).toContain('Elements analyzed: 201');
  });

  it('resolves refs in parallel batches so a stale snapshot cannot stall the audit', async () => {
    // Every ref of a rerendered page times out; resolving them one at a time
    // costs one full timeout per element.
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      staleRefs: () => true,
      staleDelayMs: 5,
    });

    // Nothing resolved means nothing was evaluated: reporting "Findings: 0"
    // here would present an unaudited page as clean.
    const rejection = expect(run(harness, 50)).rejects.toThrow(/None of the 100 accessibility tree elements could be resolved/);
    await vi.runAllTimersAsync();
    await rejection;
    expect(harness.concurrency.max).toBe(50);
  });

  it('keeps unsettled ref queries bounded across chunks, concurrent audits and retries', async () => {
    const held = Promise.withResolvers<void>();
    const disposeLate = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 202 }, (_, index) => ({ role: 'button', ref: `e${index}` }))),
      });
      const page = harness.context.currentTabOrDie().page;
      const resolveRef = page.$.getMockImplementation();
      page.$.mockImplementation(async () => {
        await held.promise;
        return { dispose: disposeLate };
      });

      const outcomes = [run(harness, 202), run(harness, 202)].map(audit => audit.then(() => null, error => error));
      await vi.advanceTimersByTimeAsync(2_100);
      expect(page.$).toHaveBeenCalledTimes(200);
      for (const outcome of outcomes)
        expect((await outcome)?.message).toMatch(/nothing was evaluated/);

      await expect(run(harness, 202)).rejects.toThrow(/Timed-out ref lookups reached the 200-operation limit/);
      expect(page.$).toHaveBeenCalledTimes(200);

      held.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(disposeLate).toHaveBeenCalledTimes(200);
      page.$.mockImplementation(resolveRef);
      const recovered = run(harness, 1);
      await vi.advanceTimersByTimeAsync(10);
      expect(await recovered).toContain('Elements analyzed: 1');
    } finally {
      held.resolve();
    }
  });

  it('reports the ref work limit without losing findings from resolved elements', async () => {
    const held = Promise.withResolvers<null>();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 460 }, (_, index) => ({ role: 'button', ref: `e${index}` }))),
      });
      const page = harness.context.currentTabOrDie().page;
      const resolveRef = page.$.getMockImplementation();
      page.$.mockImplementation((selector: string) => selector === 'aria-ref=e0' ? resolveRef(selector) : held.promise);

      const audit = run(harness, 460);
      await vi.advanceTimersByTimeAsync(2_100);

      const result = await audit;
      expect(page.$).toHaveBeenCalledTimes(201);
      expect(result).toContain('stopped after 201 of 460: timed-out ref lookups reached the 200-operation limit');
      expect(result).toContain('WARNING: 200 of these went stale before measurement');
      expect(result).toContain('missing-accessible-name | 1');
      const report = JSON.parse(String(vi.mocked(fs.promises.writeFile).mock.calls[0][1]));
      expect(report.elements).toMatchObject({ analyzed: 201, unresolved: 200, truncated: true });
    } finally {
      held.resolve(null);
    }
  });

  it.each([
    { name: 'fact reads', checkNames: false, frameReadDelayMs: 1_500 },
    { name: 'axe installations', checkNames: true, installAxe: 'hang' as const },
  ])('does not replace four timed-out $name with more frame work', async ({ checkNames, ...options }) => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      childFrames: true,
      ...options,
    });

    const audit = run(harness, 8, checkNames);
    const outcome = audit.then(() => 'resolved', () => 'rejected');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(harness.frameConcurrency.max).toBe(4);
    expect(harness.frameConcurrency.current).toBe(4);
    expect(harness.frames.reduce((sum, frame) => sum + frame.evaluate.mock.calls.length, 0)).toBe(4);
    expect(await outcome).toBe('rejected');
  });

  it('keeps timed-out owner-frame lookups inside the shared limit', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      ownerFrameDelayMs: 10_500,
    });

    const outcome = run(harness, 8, false).then(() => 'resolved', () => 'rejected');
    await vi.advanceTimersByTimeAsync(10_100);
    expect(harness.ownerFrames.calls).toBe(4);
    expect(harness.ownerFrames.current).toBe(4);
    expect(harness.ownerFrames.max).toBe(4);
    expect(harness.disposals.count).toBe(4);
    expect(await outcome).toBe('rejected');
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.disposals.count).toBe(8);
  });

  it('shares the frame-work limit across overlapping audits of one page', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      childFrames: true,
      frameReadDelayMs: 1_500,
    });

    const outcomes = [run(harness, 8, false), run(harness, 8, false)]
        .map(audit => audit.then(() => 'resolved', () => 'rejected'));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(harness.frameConcurrency.max).toBe(4);
    expect(harness.frameConcurrency.current).toBe(4);
    expect(harness.frames.reduce((sum, frame) => sum + frame.evaluate.mock.calls.length, 0)).toBe(4);
    expect(await Promise.all(outcomes)).toEqual(['rejected', 'rejected']);
  });

  it('waits for healthy frame work from an overlapping audit', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      frameReadDelayMs: 10,
    });

    const audits = Promise.all([run(harness, 8, false), run(harness, 8, false)]);
    await vi.runAllTimersAsync();
    const results = await audits;
    expect(results.every(result => result.includes('Elements analyzed: 8'))).toBe(true);
    expect(harness.frameConcurrency.max).toBe(4);
    expect(harness.frames.reduce((sum, frame) => sum + frame.evaluate.mock.calls.length, 0)).toBe(16);
  });

  it('reports where measurement stopped when timed-out work fills the pool', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 460 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      childFrames: true,
      frameReadDelayFor: frameIndex => frameIndex < 2 ? 0 : 1_500,
    });

    const audit = run(harness, 460, false);
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await audit;
    expect(result).toContain('stopped after 200 of 460: timed-out frame work reached the 4-operation limit');
    expect(result).toContain('WARNING: 150 of these went stale before measurement');
  });

  it('does not retry a frame that timed out in an earlier chunk', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      childFrames: true,
      frameReadDelayMs: 1_500,
    });

    const outcome = run(harness, 401, false).then(() => 'resolved', () => 'rejected');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(harness.frame.evaluate).toHaveBeenCalledTimes(1);
    expect(harness.frameConcurrency.current).toBe(1);
    expect(harness.disposals.count).toBe(201);
    expect(await outcome).toBe('rejected');
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.disposals.count).toBe(401);
  });

  it.each([
    { name: 'fact read', checkNames: false, installAxe: undefined },
    { name: 'axe installation', checkNames: true, installAxe: undefined },
    { name: 'rejected axe installation', checkNames: true, installAxe: 'reject' as const },
  ])('retries a frame after a timed-out $name settles', async ({ checkNames, installAxe }) => {
    let slowCalls = 0;
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      childFrames: true,
      installAxe,
      installAxeDelayFor: frameIndex => checkNames && frameIndex === 0 && slowCalls++ === 0 ? 1_500 : 0,
      frameReadDelayFor: frameIndex => !checkNames && frameIndex === 0 && slowCalls++ === 0 ? 1_500 : frameIndex ? 900 : 0,
    });

    const audit = run(harness, 401, checkNames);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await audit).toContain('Elements analyzed: 401');
    const frameZeroReads = harness.frames[0].evaluate.mock.calls
        .filter(([collect]: [unknown]) => typeof collect !== 'string');
    expect(frameZeroReads).toHaveLength(checkNames ? 2 : 3);
    const frameZeroInstalls = harness.frames[0].evaluate.mock.calls
        .filter(([collect]: [unknown]) => typeof collect === 'string');
    expect(frameZeroInstalls).toHaveLength(checkNames ? 1 : 0);
  });

  it('reports saturation and cleans up when it happens in the final chunk', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      childFrames: true,
      frameReadDelayFor: frameIndex => frameIndex < 2 ? 0 : 1_500,
    });

    const audit = run(harness, 8, false);
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await audit;
    expect(result).toContain('stopped after 8 of 8: timed-out frame work reached the 4-operation limit');
    expect(result).toContain('WARNING: 6 of these went stale before measurement');
    expect(harness.disposals.count).toBe(4);
    const report = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
    expect(report.elements.truncated).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.disposals.count).toBe(8);
  });

  it('warns when part of the snapshot went stale instead of silently skipping it', async () => {
    // A partial rerender: the resolved half is still audited, but the result
    // must say the other half was never evaluated.
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 10 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      staleRefs: ref => Number(ref.slice(1)) >= 5,
    });

    const result = await run(harness, 50);
    expect(result).toContain('Elements analyzed: 10');
    expect(result).toContain('WARNING: 5 of these went stale before measurement');
    // The five resolved nameless buttons are still reported.
    expect(result).toContain('missing-accessible-name | 5');
  });

  it('installs axe once per frame for the name checks, and not at all without them', async () => {
    const entries = Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }));

    const withNames = createToolHarness({ snapshot: snapshotOf(entries) });
    await run(withNames, 401);
    expect(withNames.installs.count).toBe(1);
    expect(withNames.frame.evaluate.mock.calls.filter(([collect]: [unknown]) => typeof collect !== 'string').length).toBeGreaterThan(1);

    const withoutNames = createToolHarness({ snapshot: snapshotOf(entries) });
    const result = await run(withoutNames, 401, false);
    expect(withoutNames.installs.count).toBe(0);
    expect(result).not.toContain('accessible names could not be measured');
    // The collector is told not to measure, so a copy an earlier audit left
    // in the page is not used either.
    expect(withoutNames.frame.evaluate.mock.calls.every(([, input]: any[]) => input.measureNames === false)).toBe(true);
  });

  it('counts unmeasured names from the measurement itself, not from the installation', async () => {
    // The copy can be in the frame and still fail to build its tree.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }, { role: 'button', ref: 'b3' }]),
      factsFor: ref => ref === 'b2' ? { nameMeasured: false } : {},
    });

    const result = await run(harness, 50);
    expect(harness.installs.count).toBe(1);
    expect(result).toContain('WARNING: accessible names could not be measured for 1 of these');
  });

  it('says so when the frame rejects the axe installation instead of reporting distilled names as missing', async () => {
    // Without a measured name a control named through its children looks
    // unnamed, so a clean-looking count must carry the caveat.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }]),
      installAxe: 'reject',
    });

    const result = await run(harness, 50);
    expect(harness.installs.count).toBe(1);
    expect(result).toContain('WARNING: accessible names could not be measured for 2 of these');
    expect(result).toContain('missing-accessible-name | 0');
    expect(result).toContain('Missing name inconclusive (no snapshot name, accessible name not measured; not counted as missing-accessible-name): 2');
    expect(result).toContain('coverage was partial (see warnings above)');
    expect(result).not.toContain('No screen-reader-level issues detected');
  });

  it('counts a measured empty name as missing and an unmeasured one as inconclusive in the same run', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }]),
      factsFor: ref => ref === 'b2' ? { nameMeasured: false, selector: 'button#unmeasured' } : { selector: 'button#empty' },
    });
    const response = new Response(harness.context, 'audit_screen_reader', {});
    await tool.handle(harness.context, { checkNames: true, checkReadingOrder: true, maxElements: 50, maxFindingsPerCheck: 20 }, response);

    const text = response.result();
    expect(text).toContain('WARNING: accessible names could not be measured for 1 of these');
    expect(text).toContain('missing-accessible-name | 1');
    expect(text).toContain('Missing name inconclusive (no snapshot name, accessible name not measured; not counted as missing-accessible-name): 1');
    expect(text).toContain('- button button#unmeasured Ref: b2');
    const structured = response.structuredContent() as any;
    expect(structured.findings.map((finding: { check: string; ref: string }) => [finding.check, finding.ref])).toEqual([['missing-accessible-name', 'b1']]);
    expect(structured.inconclusiveNames).toEqual({ count: 1, elements: [{ ref: 'b2', role: 'button', selector: 'button#unmeasured' }] });
    const report = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
    expect(report.inconclusiveNames).toEqual(structured.inconclusiveNames);
    expect(report.countByCheck['missing-accessible-name']).toBe(1);
  });

  it('does not ask a frame that refused the axe copy to measure names', async () => {
    // Every batch of that frame is collected without names, not just the one
    // whose installation failed: the copy is not there to read from.
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      installAxe: 'reject',
    });

    const result = await run(harness, 401);
    const collects = harness.frame.evaluate.mock.calls.filter(([collect]: [unknown]) => typeof collect !== 'string');
    expect(collects.length).toBeGreaterThan(1);
    expect(collects.every(([, input]: [unknown, { measureNames: boolean }]) => ! input.measureNames)).toBe(true);
    expect(result).toContain('WARNING: accessible names could not be measured for 401 of these');
  });

  it('ends instead of hanging when a frame never answers anything', async () => {
    // The installation timeout does not stop the work inside the frame; the
    // audit must not queue measurement behind it. With nothing measured it
    // ends the way an all-stale page does: an error, not a clean report.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }]),
      installAxe: 'hang',
      frozen: true,
      childFrames: true,
    });

    const rejection = expect(run(harness, 50)).rejects.toThrow('None of the 2 accessibility tree elements could be resolved');
    await vi.runAllTimersAsync();
    await rejection;
  });

  it('is bounded on a child frame that stops answering even when names are not checked', async () => {
    // Without an installation there is no refusal to learn from, so a child
    // frame is read under the scan's budget on every read.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }]),
      frozen: true,
      childFrames: true,
    });

    const rejection = expect(run(harness, 50, false)).rejects.toThrow('None of the 1 accessibility tree elements could be resolved');
    await vi.runAllTimersAsync();
    await rejection;
    expect(harness.installs.count).toBe(0);
  });

  it('is bounded on a main frame that stops answering, under its larger budget', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }]),
      frozen: true,
    });

    const audit = run(harness, 50, false);
    const outcome = audit.then(() => 'resolved', () => 'rejected');
    // The child budget alone is not enough for the main frame.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.frame.evaluate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await outcome).toBe('rejected');
    await expect(audit).rejects.toThrow('None of the 1 accessibility tree elements could be resolved');
  });

  it('gives a hanging main-frame installation the main frame\'s budget, not a child\'s', async () => {
    // The installation carries no timeout of its own: the frame-work pool
    // supplies it, from the frame the call names. Named the wrong frame, a
    // main frame that is merely slow to install would be abandoned after the
    // child budget and its names reported unmeasured.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }]),
      installAxe: 'hang',
    });

    const audit = run(harness, 50);
    let settled = false;
    const outcome = audit.then(() => 'resolved', () => 'rejected').then(value => {
      settled = true;
      return value;
    });
    // Well past the child budget, still waiting on the installation alone.
    await vi.advanceTimersByTimeAsync(5_000);
    expect([settled, harness.installs.count]).toEqual([false, 1]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await outcome).toBe('rejected');
    await expect(audit).rejects.toThrow('None of the 1 accessibility tree elements could be resolved');
  });

  it('batches refs by their owner frame across chunks', async () => {
    const entries = [
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `e${index + 1}` })),
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `f1e${index + 1}` })),
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `f2e${index + 1}` })),
    ];
    const harness = createToolHarness({
      snapshot: snapshotOf(entries),
      frameCount: 3,
    });

    const result = await run(harness, 360, false);
    expect(result).toContain('Elements analyzed: 360');
    // Two frame groups per chunk, not one owner lookup per handle.
    expect(harness.ownerFrames.calls).toBe(4);
    expect(harness.frames.map(frame => frame.evaluate.mock.calls.flatMap(([, input]: [unknown, { elements: { ref: string }[] }]) =>
      Array.isArray(input) ? [] : input.elements.map(handle => handle.ref),
    ))).toEqual([
      entries.slice(0, 120).map(entry => entry.ref),
      entries.slice(120, 240).map(entry => entry.ref),
      entries.slice(240).map(entry => entry.ref),
    ]);
    expect(harness.disposals.count).toBe(360);
  });

  it('falls back to individual owners when a document check fails', async () => {
    const snapshot = snapshotOf(['f1e1', 'e2', 'f1e3', 'f1e4'].map(ref => ({ role: 'button', ref })));
    const harness = createToolHarness({ snapshot, frameCount: 2, factsFor: ref => ({ selector: ref }) });
    harness.frames[1].evaluate.mockRejectedValueOnce(new Error('Cannot adopt handle'));

    const result = await measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot),
        { maxElements: 4, checkNames: false });

    expect([1, 2, 3, 4].map(index => result.factsByIndex.get(index)?.selector)).toEqual(['f1e1', 'e2', 'f1e3', 'f1e4']);
    expect(harness.ownerFrames.calls).toBe(4);
    expect(harness.disposals.count).toBe(4);
  });

  it('keeps a timed-out document check bounded without dropping adopted nodes or releasing handles early', async () => {
    const snapshot = snapshotOf(['f1e1', 'e2', 'f1e3', 'f1e4', 'f1e5'].map(ref => ({ role: 'button', ref })));
    const harness = createToolHarness({ snapshot, frameCount: 2, ownerFramesByRef: { f1e5: 0 }, frameReadDelayFor: index => index === 1 ? 1_500 : 0 });
    const pending = measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot),
        { maxElements: 5, checkNames: false });
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await pending;
    expect([...result.factsByIndex.keys()]).toEqual([2, 5]);
    expect(result.limitations.unresolvedElements).toBe(3);
    expect(harness.frames[1].evaluate).toHaveBeenCalledTimes(1);
    expect(harness.disposals.count).toBe(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.disposals.count).toBe(5);
    expect(result.factsByIndex.size).toBe(2);
  });

  it('skips axe installation on frames whose nodes already carry snapshot names or are not named controls', async () => {
    const snapshot = [
      '- main [ref=e1]:',
      '  - button "Save" [ref=e2]',
      '  - iframe [ref=e3]:',
      '    - button [ref=f1e1]',
      '    - button "Cancel" [ref=f1e2]',
    ].join('\n');
    const harness = createToolHarness({
      snapshot,
      frameCount: 2,
      installAxe: 'reject',
    });

    const result = await run(harness, 50, true, false);
    expect(harness.installs.count).toBe(1);
    expect(result).toContain('WARNING: accessible names could not be measured for 1 of these');
  });

  it('uses distilled headings in reading-order descriptions when names are checked', async () => {
    const harness = createToolHarness({
      snapshot: [
        '- heading [level=2] [ref=e1]:',
        '  - strong [ref=e2]',
        '  - emphasis [ref=e3]',
      ].join('\n'),
      factsFor: (ref, nameMeasured) => ({
        selector: `#${ref}`,
        rect: { x: ref === 'e2' ? 100 : 0, y: 0, width: 50, height: 20 },
        visibleText: 'Text',
        accessibleName: nameMeasured && ref === 'e1' ? 'Release details' : null,
      }),
    });

    const result = await run(harness, 3);

    expect(result).toContain('Inside heading "Release details" (#e1)');
    expect(result).toContain('reading-order-mismatch | 1');
    expect(result).not.toContain('WARNING: accessible names could not be measured');
  });

  it('keeps measuring siblings when one ref no longer has an owner frame', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf([
        { role: 'button', ref: 'f1e1' },
        { role: 'button', ref: 'f1e2' },
        { role: 'button', ref: 'f1e3' },
      ]),
      frameCount: 2,
    });
    const baseResolve = harness.context.currentTabOrDie().page.$.getMockImplementation()!;
    let firstDetached = true;
    harness.context.currentTabOrDie().page.$.mockImplementation(async (selector: string) => {
      const handle = await baseResolve(selector);
      if (handle && selector === 'aria-ref=f1e1' && firstDetached) {
        firstDetached = false;
        return { ...handle, ownerFrame: async () => null };
      }
      return handle;
    });

    const result = await run(harness, 10, true);
    expect(result).toContain('Elements analyzed: 3');
    expect(result).toContain('WARNING: 1 of these went stale before measurement');
    expect(result).toContain('missing-accessible-name | 2');
    expect(harness.ownerFrames.calls).toBe(2);
    expect(harness.disposals.count).toBe(3);
  });

  it('labels clean summaries as heuristic browser evidence, not screen-reader output', async () => {
    const harness = createToolHarness({
      snapshot: '- generic:\n  - button "Save changes" [ref=e1]',
      factsFor: () => ({ selector: 'button#save', visibleText: 'Save changes', rect: rect(10, 10) }),
    });
    const text = await run(harness, 10);
    expect(text).toContain('Findings: 0');
    expect(text).toContain('No heuristic issues flagged in the analyzed elements.');
    expect(text).toContain('Browser evidence only:');
    expect(text).toContain('does not test actual screen-reader speech');
  });

  it('does not claim checks passed when no checks ran or no elements were analyzed', async () => {
    const harness = createToolHarness({
      snapshot: '- button "Save" [ref=e1]',
      factsFor: () => ({ selector: 'button#save', visibleText: 'Save', rect: rect(10, 10) }),
    });
    expect(await run(harness, 10, false, false)).toContain('No checks were enabled; nothing was evaluated.');
    expect(await run(createToolHarness({ snapshot: '- generic:' }), 10)).toContain('No accessibility-tree elements were analyzed; nothing was evaluated.');
  });
});
