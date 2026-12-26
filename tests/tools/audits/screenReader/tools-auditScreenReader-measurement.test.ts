import fc from 'fast-check';
import fs from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import auditScreenReaderTools, { parseAriaSnapshot } from '@/tools/audits/auditScreenReader';
import { Response } from '@/response';
import { measureScreenReaderElements } from '@/tools/audits/screenReaderMeasurement';
import { createToolHarness, rect, snapshotOf } from '@tests/tools/audits/screenReader/auditScreenReaderHarness';

function buttonSnapshot(count: number, prefix = 'b') {
  return snapshotOf(Array.from({ length: count }, (_, index) => ({ role: 'button', ref: `${prefix}${index}` })));
}

function frameEvalCalls(harness: ReturnType<typeof createToolHarness>) {
  return harness.frames.reduce((sum, frame) => sum + frame.evaluate.mock.calls.length, 0);
}

function factReads(frame: ReturnType<typeof createToolHarness>['frame']) {
  return frame.evaluate.mock.calls.flatMap(([, input]) => input && !Array.isArray(input) ? [input] : []);
}

const unresolvedElements = /None of the \d+ accessibility tree elements could be resolved/;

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
          const snapshot = buttonSnapshot(frameCount);
          let delay = timeout ? 1500 : 10;
          const harness = createToolHarness({ snapshot, frameCount, childFrames: true, frameReadDelayFor: () => delay });
          const measure = () => measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot),
              { maxElements: frameCount, checkNames: false });
          const pending = Promise.allSettled(Array.from({ length: readers }, measure));
          await vi.runAllTimersAsync();
          const results = await pending;
          for (const result of results) {
            if (timeout) {
              expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(unresolvedElements) } });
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
          const byIndex = ['visible', ...entries];
          const snapshot = buttonSnapshot(byIndex.length);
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
          expect(result.limitations.unresolvedElements).toBe(considered.filter(item => item === 'stale').length);
          expect(result.limitations.truncatedElements).toBe(byIndex.length - count);
          const measuredRefs = nodes.flatMap((n, i) => result.factsByIndex.has(i) ? [result.factsByIndex.get(i)!.selector] : []);
          expect(measuredRefs).toEqual(considered.flatMap((item, i) => item === 'stale' ? [] : ['#b' + i]));
        }), { numRuns: 32, examples: [[['hidden', 'stale', 'visible', 'visible'], 2]] });
  });

  it('returns snapshot-indexed facts, limitations and reachable-budget progress', async () => {
    const snapshot = snapshotOf([{ role: 'img', ref: 'h0' }, ...Array.from({ length: 4 }, (_, index) => ({ role: 'button', ref: `b${index + 1}` }))]);
    const harness = createToolHarness({ snapshot, staleRefs: ref => ref === 'b2', factsFor: ref => ref === 'h0' ? { ariaHidden: true } : {} });
    const reportProgress = vi.fn<(progress: { progress: number; total: number; message: string }) => Promise<void>>().mockResolvedValue(undefined);

    const measured = await measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), { maxElements: 2, checkNames: false, reportProgress });

    expect([...measured.factsByIndex.keys()]).toEqual([1, 2, 4]);
    expect(measured).toMatchObject({
      totalElements: 5,
      analyzedElements: 4,
      limitations: { unresolvedElements: 1, unmeasuredNames: 0, truncatedElements: 1, stoppedAtFrameWorkLimit: null, stoppedAtRefWorkLimit: null },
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
    const snapshot = snapshotOf(Array.from({ length: 12 }, (_, index) => ({ role: 'img', ref: `h${index}` })));
    const harness = createToolHarness({ snapshot, factsFor: () => ({ ariaHidden: true }) });
    const measured = await measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), { maxElements: 5, checkNames: false });

    expect(measured.analyzedElements).toBe(10);
    expect(measured.factsByIndex.size).toBe(10);
    expect(measured.limitations).toEqual({
      unresolvedElements: 0, unmeasuredNames: 0, truncatedElements: 2, stoppedAtFrameWorkLimit: null, stoppedAtRefWorkLimit: null,
    });
  });

  it('returns a stable partial measurement while late reads retain ownership until settlement', async () => {
    const snapshot = buttonSnapshot(8);
    const harness = createToolHarness({ snapshot, frameCount: 8, childFrames: true, frameReadDelayFor: i => i < 2 ? 0 : 1_500 });
    const pending = measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), { maxElements: 8, checkNames: false });
    await vi.advanceTimersByTimeAsync(1_100);
    const measured = await pending;

    expect(measured.factsByIndex.size).toBe(2);
    expect(measured.limitations).toEqual({
      unresolvedElements: 6, unmeasuredNames: 0, truncatedElements: 0, stoppedAtFrameWorkLimit: 4, stoppedAtRefWorkLimit: null,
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
    await tool.handle(harness.context, { checkNames, checkReadingOrder, maxElements, maxFindingsPerCheck: 20 }, response);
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

  it.each([
    { total: 62, maxElements: 50, expected: ['truncated: analyzed the first 50 of 62', 'missing-accessible-name | 50'] },
    { total: 120, maxElements: 51 },
    { total: 120, maxElements: 5 },
    { total: 460, maxElements: 201 },
  ])('stops at budget $maxElements of $total reachable elements', async ({ total, maxElements, expected = [] }) => {
    const result = await run(createToolHarness({ snapshot: buttonSnapshot(total) }), maxElements);
    expect(result).toMatch(new RegExp(`Elements analyzed: ${maxElements}\\b`));
    for (const snippet of expected)
      expect(result).toContain(snippet);
  });

  it('resolves refs in parallel batches so a stale snapshot cannot stall the audit', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(120), staleRefs: () => true, staleDelayMs: 5 });
    const rejection = expect(run(harness, 50)).rejects.toThrow(/None of the 100 accessibility tree elements could be resolved/);
    await vi.runAllTimersAsync();
    await rejection;
    expect(harness.concurrency.max).toBe(50);
  });

  it('keeps unsettled ref queries bounded across chunks, concurrent audits and retries', async () => {
    const held = Promise.withResolvers<void>();
    const disposeLate = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    try {
      const harness = createToolHarness({ snapshot: buttonSnapshot(202, 'e') });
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
      const harness = createToolHarness({ snapshot: buttonSnapshot(460, 'e') });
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
    const harness = createToolHarness({ snapshot: buttonSnapshot(8), frameCount: 8, childFrames: true, ...options });
    const rejection = expect(run(harness, 8, checkNames)).rejects.toThrow(unresolvedElements);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(harness.frameConcurrency.max).toBe(4);
    expect(harness.frameConcurrency.current).toBe(4);
    expect(frameEvalCalls(harness)).toBe(4);
    await rejection;
  });

  it('keeps timed-out owner-frame lookups inside the shared limit', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(8), frameCount: 8, ownerFrameDelayMs: 10_500 });
    const rejection = expect(run(harness, 8, false)).rejects.toThrow(unresolvedElements);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(harness.ownerFrames).toEqual({ calls: 4, current: 4, max: 4 });
    expect(harness.disposals.count).toBe(4);
    await rejection;
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.disposals.count).toBe(8);
  });

  it('shares the frame-work limit across overlapping audits of one page (both timed-out and healthy)', async () => {
    const slow = createToolHarness({ snapshot: buttonSnapshot(8), frameCount: 8, childFrames: true, frameReadDelayMs: 1_500 });
    const rejections = [run(slow, 8, false), run(slow, 8, false)].map(audit => expect(audit).rejects.toThrow(unresolvedElements));
    await vi.advanceTimersByTimeAsync(1_100);
    expect([slow.frameConcurrency.max, slow.frameConcurrency.current, frameEvalCalls(slow)]).toEqual([4, 4, 4]);
    await Promise.all(rejections);

    const healthy = createToolHarness({ snapshot: buttonSnapshot(8), frameCount: 8, frameReadDelayMs: 10 });
    const audits = Promise.all([run(healthy, 8, false), run(healthy, 8, false)]);
    await vi.runAllTimersAsync();
    expect((await audits).every(result => result.includes('Elements analyzed: 8'))).toBe(true);
    expect(healthy.frameConcurrency.max).toBe(4);
    expect(frameEvalCalls(healthy)).toBe(16);
  });

  it('reports where measurement stopped when timed-out work fills the pool', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(460), frameCount: 8, childFrames: true, frameReadDelayFor: i => i < 2 ? 0 : 1_500 });
    const audit = run(harness, 460, false);
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await audit;
    expect(result).toContain('stopped after 200 of 460: timed-out frame work reached the 4-operation limit');
    expect(result).toContain('WARNING: 150 of these went stale before measurement');
  });

  it('does not retry a frame while a timed-out read is still pending', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(401), childFrames: true, frameReadDelayMs: 1_500 });
    const rejection = expect(run(harness, 401, false)).rejects.toThrow(unresolvedElements);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(harness.frame.evaluate).toHaveBeenCalledTimes(1);
    expect(harness.frameConcurrency.current).toBe(1);
    expect(harness.disposals.count).toBe(201);
    await rejection;
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.disposals.count).toBe(401);
  });

  it.each([
    { name: 'fact read', checkNames: false, installAxe: undefined },
    { name: 'rejected fact read', checkNames: false, installAxe: undefined, rejectFirstRead: true },
    { name: 'axe installation', checkNames: true, installAxe: undefined },
    { name: 'rejected axe installation', checkNames: true, installAxe: 'reject' as const },
  ])('retries a frame after a timed-out $name settles', async ({ checkNames, installAxe, rejectFirstRead }) => {
    let slowCalls = 0;
    const harness = createToolHarness({
      snapshot: buttonSnapshot(401),
      frameCount: 8,
      childFrames: true,
      installAxe,
      factsFor: ref => {
        if (rejectFirstRead && ref === 'b0')
          throw new Error('First batch went stale');
        return {};
      },
      installAxeDelayFor: i => checkNames && i === 0 && slowCalls++ === 0 ? 1_500 : 0,
      frameReadDelayFor: i => !checkNames && i === 0 && slowCalls++ === 0 ? 1_500 : i ? 900 : 0,
    });

    const audit = run(harness, 401, checkNames);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await audit).toContain('Elements analyzed: 401');
    expect(harness.frame.evaluate.mock.calls.filter(([collect]) => typeof collect !== 'string')).toHaveLength(checkNames ? 2 : 3);
    expect(harness.frame.evaluate.mock.calls.filter(([collect]) => typeof collect === 'string')).toHaveLength(checkNames ? 1 : 0);
  });

  it('reports saturation and cleans up when it happens in the final chunk', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(8), frameCount: 8, childFrames: true, frameReadDelayFor: i => i < 2 ? 0 : 1_500 });
    const audit = run(harness, 8, false);
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await audit;
    expect(result).toContain('stopped after 8 of 8: timed-out frame work reached the 4-operation limit');
    expect(result).toContain('WARNING: 6 of these went stale before measurement');
    expect(harness.disposals.count).toBe(4);
    expect(JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string).elements.truncated).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.disposals.count).toBe(8);
  });

  it('warns when part of the snapshot went stale instead of silently skipping it', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(10), staleRefs: ref => Number(ref.slice(1)) >= 5 });
    const result = await run(harness, 50);
    expect(result).toContain('Elements analyzed: 10');
    expect(result).toContain('WARNING: 5 of these went stale before measurement');
    expect(result).toContain('missing-accessible-name | 5');
  });

  it('installs axe once per frame for the name checks, and not at all without them', async () => {
    const snapshot = buttonSnapshot(401);
    const withNames = createToolHarness({ snapshot });
    await run(withNames, 401);
    expect(withNames.installs.count).toBe(1);
    expect(factReads(withNames.frame).length).toBeGreaterThan(1);

    const withoutNames = createToolHarness({ snapshot });
    const result = await run(withoutNames, 401, false);
    expect(withoutNames.installs.count).toBe(0);
    expect(result).not.toContain('accessible names could not be measured');
    const reads = factReads(withoutNames.frame);
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.map(input => input.measureNames)).toEqual(Array(reads.length).fill(false));
  });

  it('counts unmeasured names from the measurement itself, not from the installation', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(3), factsFor: ref => ref === 'b1' ? { nameMeasured: false } : {} });
    const result = await run(harness, 50);
    expect(harness.installs.count).toBe(1);
    expect(result).toContain('WARNING: accessible names could not be measured for 1 of these');
  });

  it('says so when the frame rejects the axe installation instead of reporting distilled names as missing', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(2), installAxe: 'reject' });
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
      snapshot: buttonSnapshot(2),
      factsFor: ref => ref === 'b1' ? { nameMeasured: false, selector: 'button#unmeasured' } : { selector: 'button#empty' },
    });
    const response = new Response(harness.context, 'audit_screen_reader', {});
    await tool.handle(harness.context, { checkNames: true, checkReadingOrder: true, maxElements: 50, maxFindingsPerCheck: 20 }, response);

    const text = response.result();
    expect(text).toContain('WARNING: accessible names could not be measured for 1 of these');
    expect(text).toContain('missing-accessible-name | 1');
    expect(text).toContain('Missing name inconclusive (no snapshot name, accessible name not measured; not counted as missing-accessible-name): 1');
    expect(text).toContain('- button button#unmeasured Ref: b1');
    const structured = response.structuredContent();
    expect(structured?.findings).toMatchObject([{ check: 'missing-accessible-name', ref: 'b0' }]);
    const inconclusiveNames = { count: 1, elements: [{ ref: 'b1', role: 'button', selector: 'button#unmeasured' }] };
    expect(structured?.inconclusiveNames).toEqual(inconclusiveNames);
    const report = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
    expect(report.inconclusiveNames).toEqual(inconclusiveNames);
    expect(report.countByCheck['missing-accessible-name']).toBe(1);
  });

  it('does not ask a frame that refused the axe copy to measure names', async () => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(401), installAxe: 'reject' });
    const result = await run(harness, 401);
    const reads = factReads(harness.frame);
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.map(input => input.measureNames)).toEqual(Array(reads.length).fill(false));
    expect(result).toContain('WARNING: accessible names could not be measured for 401 of these');
  });

  it.each([
    { name: 'with name checks', count: 2, checkNames: true },
    { name: 'without name checks', count: 1, checkNames: false },
  ])('ends instead of hanging on a frozen child frame $name', async ({ count, checkNames }) => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(count), frozen: true, childFrames: true });
    const rejection = expect(run(harness, 50, checkNames)).rejects.toThrow(`None of the ${count} accessibility tree elements could be resolved`);
    await vi.runAllTimersAsync();
    await rejection;
    expect(typeof harness.frame.evaluate.mock.calls[0][0]).toBe(checkNames ? 'string' : 'function');
  });

  it.each([
    { name: 'frozen read', checkNames: false, frozen: true, installAxe: undefined, expectedInstalls: 0 },
    { name: 'hanging axe installation', checkNames: true, frozen: false, installAxe: 'hang' as const, expectedInstalls: 1 },
  ])('gives a main-frame $name the main frame budget, not a child budget', async ({ checkNames, frozen, installAxe, expectedInstalls }) => {
    const harness = createToolHarness({ snapshot: buttonSnapshot(1), frozen, installAxe });
    const audit = run(harness, 50, checkNames);
    let settled = false;
    const markSettled = () => { settled = true; };
    void audit.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(5_000);
    expect([settled, harness.frame.evaluate.mock.calls.length, harness.installs.count]).toEqual([false, 1, expectedInstalls]);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(audit).rejects.toThrow('None of the 1 accessibility tree elements could be resolved');
  });

  it('batches refs by their owner frame across chunks', async () => {
    const entries = [
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `e${index + 1}` })),
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `f1e${index + 1}` })),
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `f2e${index + 1}` })),
    ];
    const harness = createToolHarness({ snapshot: snapshotOf(entries), frameCount: 3 });

    const result = await run(harness, 360, false);
    expect(result).toContain('Elements analyzed: 360');
    expect(harness.ownerFrames.calls).toBe(4);
    expect(harness.frames.map(frame => factReads(frame).flatMap(input => input.elements.map(handle => handle.ref)))).toEqual([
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

    const result = await measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), { maxElements: 4, checkNames: false });
    expect([1, 2, 3, 4].map(index => result.factsByIndex.get(index)?.selector)).toEqual(['f1e1', 'e2', 'f1e3', 'f1e4']);
    expect(harness.ownerFrames.calls).toBe(4);
    expect(harness.disposals.count).toBe(4);
  });

  it('keeps a timed-out document check bounded without dropping adopted nodes or releasing handles early', async () => {
    const snapshot = snapshotOf(['f1e1', 'e2', 'f1e3', 'f1e4', 'f1e5'].map(ref => ({ role: 'button', ref })));
    const harness = createToolHarness({ snapshot, frameCount: 2, ownerFramesByRef: { f1e5: 0 }, frameReadDelayFor: i => i === 1 ? 1_500 : 0 });
    const pending = measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), { maxElements: 5, checkNames: false });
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
    const harness = createToolHarness({ snapshot, frameCount: 2, installAxe: 'reject' });
    const result = await run(harness, 50, true, false);
    expect(harness.installs.count).toBe(1);
    expect(harness.frames[1].evaluate).toHaveBeenCalledWith(expect.any(String));
    expect(result).toContain('WARNING: accessible names could not be measured for 1 of these');
  });

  it('uses distilled headings in reading-order descriptions when names are checked', async () => {
    const harness = createToolHarness({
      snapshot: ['- heading [level=2] [ref=e1]:', '  - strong [ref=e2]', '  - emphasis [ref=e3]'].join('\n'),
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
    const harness = createToolHarness({ snapshot: snapshotOf(['f1e1', 'f1e2', 'f1e3'].map(ref => ({ role: 'button', ref }))), frameCount: 2 });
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
