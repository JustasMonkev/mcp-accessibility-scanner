import fc from 'fast-check';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { assertRuleOptionsValid, axeScanSchema, prepareAxeResults, runAxeScan, summarizeAxeViolations, trimAxeResults } from '@/tools/audits/axe';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { createViolation } from '@tests/tools/audits/axeFixtures';

const defaultAxeTags = axeScanSchema.parse({}).violationsTag;

type ScanCall = { context: unknown; options: any };
type FrameScope = { included: boolean, excluded: boolean, hidden?: boolean, reachable?: boolean };

let lastScan: ScanCall | undefined;
let scanResult: any;

function makeFrame(
  countBySelector: Record<string, number>,
  url = 'https://example.com/',
  injectable = true,
  name = '',
  keepsAxe = true,
  scope: FrameScope = { included: true, excluded: false },
) {
  let readyToken: string | undefined;
  return {
    url: () => url,
    name: () => name,
    isDetached: () => false,
    parentFrame: () => null as any,
    frameElement: async () => ({
      evaluate: async (_script: unknown, arg?: { include: string[], exclude: string[] }) => arg === undefined
        ? scope.reachable ?? true
        : {
          included: !!arg.include.length && scope.included,
          excluded: !!arg.exclude.length && scope.excluded,
          hidden: scope.hidden ?? false,
        },
      dispose: async () => undefined,
    }),
    evaluateHandle: async (source: string) => {
      if (!injectable)
        throw new Error('Execution context was destroyed');
      readyToken = /\}\)\("([^"]+)"\);?\s*$/.exec(source)?.[1];
      return { dispose: async () => {} };
    },
    evaluate: async (_script: unknown, arg?: unknown) => {
      if (arg && typeof arg === 'object' && 'installer' in arg && 'token' in arg) {
        readyToken = arg.token as string;
        return undefined;
      }
      if (arg && typeof arg === 'object' && 'token' in arg)
        return injectable && keepsAxe && readyToken === arg.token;
      if (Array.isArray(arg))
        return arg.map(selector => countBySelector[selector as string] ?? 0);
      lastScan = arg as ScanCall;
      if (scanResult instanceof Error)
        throw scanResult;
      return scanResult;
    },
  };
}

function pageWithSelectorCounts(countBySelector: Record<string, number> = {}, childFrames: any[] = []) {
  const frame = makeFrame(countBySelector);
  const page = Object.assign(new EventEmitter(), frame, {
    frames: () => [frame, ...childFrames],
    mainFrame: () => frame,
  }) as any;
  page.parentFrame = () => null;
  frame.parentFrame = () => null;
  for (const child of childFrames) {
    if (!child.parentFrame())
      child.parentFrame = () => frame;
  }
  return page;
}

function makeInstallerHandle() {
  return { install: vi.fn(), dispose: vi.fn(async () => {}) };
}

function resetScan() {
  lastScan = undefined;
  scanResult = { url: 'https://example.com', violations: [], incomplete: [], passes: [], inapplicable: [] };
}

function violationWith(id: string, nodes: any[]) {
  return { ...createViolation(id, ''), nodes } as any;
}

describe('axe helpers', () => {
  beforeEach(resetScan);

  it('property: each missed in-scope frame is reported once, including descendants and same-URL siblings', async () => {
    const frame = fc.record({
      parent: fc.nat(8), outcome: fc.constantFrom('ready', 'failed', 'lost', 'unreachable'),
      included: fc.boolean(), excluded: fc.boolean(), hidden: fc.boolean(), path: fc.constantFrom('/a', '/b'),
    });
    const failed = { parent: 0, outcome: 'failed', included: true, excluded: false, hidden: false, path: '/a' };
    await fc.assert(fc.asyncProperty(fc.array(frame, { maxLength: 9 }), async specs => {
      resetScan();
      const frames = specs.map(s => makeFrame({}, 'https://frames.test' + s.path, s.outcome !== 'failed', '', s.outcome !== 'lost', {
        ...s, reachable: s.outcome !== 'unreachable',
      }));
      const expected: string[] = [];
      const inScope: boolean[] = [];
      const covered: boolean[] = [];
      for (const [index, s] of specs.entries()) {
        const parent = s.parent % (index + 1) - 1;
        if (parent >= 0)
          frames[index].parentFrame = () => frames[parent];
        inScope[index] = !s.hidden && (parent < 0 ? s.included && !s.excluded : inScope[parent]);
        covered[index] = s.outcome === 'ready' && (parent < 0 || covered[parent]);
        if (inScope[index] && !covered[index])
          expected.push(frames[index].url());
      }
      const result = await runAxeScan(pageWithSelectorCounts({ '#in': 1 }, frames), { include: ['#in'], exclude: ['#out'] });
      expect(result.unscannedFrames).toEqual(expected);
    }), { numRuns: 50, examples: [[[failed, failed, { ...failed, parent: 1, outcome: 'ready', excluded: true }]]] });
  });

  it('property: disabling rules cannot widen an explicit rule set, even when none survive', () => {
    const ids = ['image-alt', 'label', 'button-name', 'document-title', 'region'];
    fc.assert(fc.property(fc.subarray(ids), fc.subarray(ids), (rules, disableRules) => {
      const allowed = rules.filter(rule => !disableRules.includes(rule));
      if (allowed.length)
        expect(assertRuleOptionsValid({ rules, disableRules })).toEqual(allowed);
      else
        expect(() => assertRuleOptionsValid({ rules, disableRules })).toThrow(rules.length ? /disabled every rule/ : /empty list/);
    }), { examples: [[[], []], [['label'], ['label']]] });
  });

  it('property: summaries count unique structured target/HTML pairs before the evidence cap', () => {
    const paths = [['#frame', ['#host', 'img']], ['#frame', '#host', 'img'], ['#host,img'], ['#host', 'img']];
    const occurrence = fc.tuple(fc.integer({ min: 0, max: paths.length - 1 }), fc.constantFrom('<img>', '<img alt="">'));
    fc.assert(fc.property(fc.array(occurrence, { maxLength: 24 }), fc.integer({ min: 1, max: 5 }), (items, cap) => {
      const nodes = items.map(([index, html], i) => ({ target: paths[index], html, failureSummary: 'first witness ' + i }));
      const unique = nodes.filter((_, i) => !items.slice(0, i).some(([index, html]) => index === items[i][0] && html === items[i][1]));
      const { deduped, trimmed } = prepareAxeResults([violationWith('image-alt', nodes)], cap);
      expect(deduped[0].nodes).toEqual(unique);
      expect(summarizeAxeViolations(deduped).totalNodes).toBe(unique.length);
      expect(trimmed[0].nodes).toEqual(unique.slice(0, cap));
    }), { examples: [[[[0, '<img>'], [1, '<img>'], [0, '<img>']], 1]] });
  });

  it('keeps default conformance tags free of best-practice rules while retaining WCAG experimental rules and opt-in tags', async () => {
    expect(axeScanSchema.parse({ violationsTag: ['best-practice', 'experimental'] }).violationsTag).toEqual(['best-practice', 'experimental']);
    expect(defaultAxeTags).not.toContain('best-practice');
    expect(defaultAxeTags).not.toContain('experimental');

    const axeCore = (await import('axe-core')).default;
    const defaults = new Set<string>(defaultAxeTags);
    const allRules = axeCore.getRules();
    const selected = allRules.filter(rule => rule.tags.some(tag => defaults.has(tag)));

    expect(selected.length).toBeGreaterThan(0);
    expect(selected.filter(rule => rule.tags.includes('best-practice')).map(rule => rule.ruleId)).toEqual([]);
    expect(allRules.map(rule => rule.ruleId)).toEqual(expect.arrayContaining(['region', 'landmark-one-main']));
    expect(selected.filter(rule => rule.tags.includes('experimental')).map(rule => rule.ruleId).sort()).toEqual([
      'css-orientation-lock',
      'p-as-heading',
      'table-fake-caption',
      'td-has-header',
    ]);
    expect(axeCore.getRules([...defaultAxeTags]).map(rule => rule.ruleId)).toContain('label-content-name-mismatch');
  });

  it('trims node lists and summarizes counts by impact and rule id', () => {
    const n = (target: string, html: string) => ({ target: [target], html, failureSummary: `${target} failed` });
    const trimmed = trimAxeResults([violationWith('rule', [n('#a', '<a>'), n('#b', '<b>'), n('#c', '<c>')])], { maxNodesPerViolation: 2 });
    expect(trimmed[0].nodes).toHaveLength(2);
    expect(trimmed[0].nodes[0]).toEqual({ target: ['#a'], html: '<a>', failureSummary: '#a failed' });

    const multi = trimAxeResults([violationWith('rule-a', [n('#a', '<a>')]), violationWith('rule-b', [n('#b', '<b>'), n('#c', '<c>')])], { maxNodesPerViolation: 10 });
    expect(summarizeAxeViolations(multi)).toEqual({
      totalRules: 2, totalNodes: 3, byImpact: { serious: 3 }, byRuleId: { 'rule-a': 1, 'rule-b': 2 },
    });
  });

  it.each<{ name: string; counts?: Record<string, number>; options?: Parameters<typeof runAxeScan>[1]; expectedOptions: any; expectedContext: any }>([
    {
      name: 'default tag set and no scope',
      expectedOptions: { runOnly: { type: 'tag', values: [...defaultAxeTags] }, resultTypes: ['violations', 'incomplete'] },
      expectedContext: null,
    },
    {
      name: 'explicit rule ids overriding tags',
      options: { tags: ['wcag2aa'], rules: ['image-alt', 'label'] },
      expectedOptions: { runOnly: { type: 'rule', values: ['image-alt', 'label'] }, resultTypes: ['violations', 'incomplete'] },
      expectedContext: null,
    },
    {
      name: 'disableRules composed with tags',
      options: { tags: ['wcag2aa'], disableRules: ['color-contrast'] },
      expectedOptions: { runOnly: { type: 'tag', values: ['wcag2aa'] }, rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations', 'incomplete'] },
      expectedContext: null,
    },
    {
      name: 'disableRules subtracted from explicit rule list',
      options: { rules: ['image-alt', 'label'], disableRules: ['label'] },
      expectedOptions: { runOnly: { type: 'rule', values: ['image-alt'] }, resultTypes: ['violations', 'incomplete'] },
      expectedContext: null,
    },
    {
      name: 'include and exclude selectors as scan context',
      counts: { '#checkout': 1, '#summary': 2, '#cookie-banner': 1 },
      options: { tags: ['wcag2aa'], include: ['#checkout', '#summary'], exclude: ['#cookie-banner'] },
      expectedOptions: { runOnly: { type: 'tag', values: ['wcag2aa'] }, resultTypes: ['violations', 'incomplete'] },
      expectedContext: { include: ['#checkout', '#summary'], exclude: ['#cookie-banner'] },
    },
    {
      name: 'exclude selector matching nothing on this page',
      counts: { '#cookie-banner': 0 },
      options: { exclude: ['#cookie-banner'] },
      expectedOptions: { runOnly: { type: 'tag', values: [...defaultAxeTags] }, resultTypes: ['violations', 'incomplete'] },
      expectedContext: { include: [], exclude: ['#cookie-banner'] },
    },
  ])('configures axe run for $name', async ({ counts, options, expectedOptions, expectedContext }) => {
    await runAxeScan(pageWithSelectorCounts(counts), options);
    expect(lastScan?.options).toEqual(expectedOptions);
    expect(lastScan?.context).toEqual(expectedContext);
  });

  it.each<{ name: string; counts?: Record<string, number>; options: Parameters<typeof runAxeScan>[1]; error: RegExp }>([
    { name: 'empty rule list', options: { tags: ['wcag2aa'], rules: [] }, error: /withRules is an empty list/ },
    { name: 'disableRules emptying withRules', options: { rules: ['image-alt'], disableRules: ['image-alt'] }, error: /disableRules disabled every rule in withRules \(image-alt\)/ },
    { name: 'unknown rule id in withRules', options: { rules: ['image-alt', 'image-altt'] }, error: /Unknown Axe rule id\(s\) in withRules: image-altt/ },
    { name: 'unknown rule id in disableRules', options: { disableRules: ['colour-contrast'] }, error: /Unknown Axe rule id\(s\) in disableRules: colour-contrast/ },
    { name: 'unmatched include selector', counts: { '#checkout': 1, '#billing-summry': 0 }, options: { include: ['#checkout', '#billing-summry'] }, error: /No elements matched includeSelectors: #billing-summry/ },
    { name: 'invalid CSS in excludeSelectors', counts: { '#ok': 1, ':::bad': -1 }, options: { include: ['#ok'], exclude: [':::bad'] }, error: /Invalid CSS in excludeSelectors: :::bad/ },
  ])('rejects invalid scan option: $name', async ({ counts, options, error }) => {
    await expect(runAxeScan(pageWithSelectorCounts(counts), options)).rejects.toThrow(error);
    expect(lastScan).toBeUndefined();
  });

  it('validates schema rule inputs and rejects bad rule ids before touching the page', async () => {
    expect(axeScanSchema.safeParse({ withRules: [] }).success).toBe(false);
    expect(axeScanSchema.safeParse({}).success).toBe(true);
    expect(axeScanSchema.safeParse({ withRules: ['image-alt'] }).success).toBe(true);
    expect(axeScanSchema.safeParse({ disableRules: [] }).success).toBe(true);

    const untouched = { evaluate: () => { throw new Error('page should not be touched'); } } as any;
    await expect(runAxeScan(untouched, { rules: ['nope'], include: ['#content'] })).rejects.toThrow(/Unknown Axe rule id/);
  });

  it('pins axe-core version and documents matching Playwright codegen pin', async () => {
    const [ownPackage, installedAxeCore] = await Promise.all([
      import('../../../package.json', { with: { type: 'json' } }),
      import('axe-core/package.json', { with: { type: 'json' } }),
    ]);
    expect(ownPackage.default.devDependencies['axe-core']).toBe(installedAxeCore.default.version);

    const playwrightPin = ownPackage.default.dependencies['playwright-core'];
    for (const file of ['../../../README.md', '../../../SKILL.md']) {
      const text = fs.readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf-8');
      const codegenCommands = text.match(/npx playwright\S* codegen/g) ?? [];
      expect(codegenCommands.length).toBeGreaterThan(0);
      for (const command of codegenCommands)
        expect(command).toBe(`npx playwright@${playwrightPin} codegen`);
    }
  });

  it.each<[string, string, string, string]>([
    ['named about:blank frame', 'about:blank', 'promo', 'about:blank (name="promo")'],
    ['unnamed empty-URL frame', '', '', 'about:blank'],
    ['author-controlled frame name with data URL', 'https://example.com/widget', `promo data:text/html;base64,${'A'.repeat(4000)}`, 'https://example.com/widget (name="promo data:text/html;base64,...")'],
    ['data URL frame', `data:text/html;base64,${'A'.repeat(5000)}`, '', 'data:text/html;base64,...'],
    ['embedded data URL in query string', `https://example.com/frame?src=data:text/html;base64,${'A'.repeat(5000)}`, '', 'https://example.com/frame?src=data:text/html;base64,...'],
  ])('formats failed frame description: %s', async (_label, url, name, expected) => {
    const result = await runAxeScan(pageWithSelectorCounts({}, [makeFrame({}, url, false, name)]));
    expect(result.unscannedFrames).toEqual([expected]);
  });

  describe.each(['reachability', 'scope'] as const)('%s frame-element reads', probe => {
    it('reports only failed Axe injections and disposes handles after successful reads', async () => {
      const frame = makeFrame({}, 'https://example.com/widget', probe === 'reachability');
      const frameElement = frame.frameElement;
      const handles: Awaited<ReturnType<typeof frameElement>>[] = [];
      frame.frameElement = async () => {
        const handle = await frameElement();
        handle.dispose = vi.fn(handle.dispose);
        handles.push(handle);
        return handle;
      };

      const result = await runAxeScan(pageWithSelectorCounts({}, [frame]));
      expect(result.unscannedFrames).toEqual(probe === 'reachability' ? [] : ['https://example.com/widget']);
      expect(handles.length).toBeGreaterThan(0);
      for (const handle of handles)
        expect(handle.dispose).toHaveBeenCalledExactlyOnceWith();
    });

    it.each(['lookup rejection', 'evaluation rejection', 'evaluation timeout'] as const)(
        'reports missing coverage after %s', async failure => {
          vi.useFakeTimers();
          try {
            const frame = makeFrame({}, 'https://example.com/widget', probe === 'reachability');
            const frameElement = frame.frameElement;
            const handles: Awaited<ReturnType<typeof frameElement>>[] = [];
            frame.frameElement = async () => {
              if (failure === 'lookup rejection')
                throw new Error('Frame detached');
              const handle = await frameElement();
              handle.evaluate = async () => {
                if (failure === 'evaluation rejection')
                  throw new Error('Execution context was destroyed');
                return new Promise(() => {});
              };
              handle.dispose = vi.fn(handle.dispose);
              handles.push(handle);
              return handle;
            };

            const scan = runAxeScan(pageWithSelectorCounts({}, [frame]));
            await vi.runAllTimersAsync();

            expect((await scan).unscannedFrames).toEqual(['https://example.com/widget']);
            if (failure !== 'lookup rejection')
              expect(handles.length).toBeGreaterThan(0);
            for (const handle of handles)
              expect(handle.dispose).toHaveBeenCalledExactlyOnceWith();
            expect(vi.getTimerCount()).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        },
    );
  });

  it('reports closed-shadow unreachable frames and frames that lose Axe during reachability probe', async () => {
    const closedShadow = makeFrame({}, 'https://example.com/closed-shadow', true, '', true, { included: true, excluded: false, reachable: false });
    expect((await runAxeScan(pageWithSelectorCounts({}, [closedShadow]))).unscannedFrames).toEqual(['https://example.com/closed-shadow']);

    const navigated = makeFrame({}, 'https://example.com/widget');
    const evaluate = navigated.evaluate;
    let navigatedAway = false;
    navigated.evaluate = async (script: unknown, arg?: unknown) =>
      arg && typeof arg === 'object' && 'token' in arg && navigatedAway ? false : evaluate(script, arg);
    navigated.frameElement = async () => ({
      evaluate: async () => { navigatedAway = true; return true; },
      dispose: async () => undefined,
    });
    expect((await runAxeScan(pageWithSelectorCounts({}, [navigated]))).unscannedFrames).toEqual(['https://example.com/widget']);
  });

  it('omits detached failed frames and excluded replacement frames attaching during coverage checks', async () => {
    const detached = makeFrame({}, 'https://example.com/widget', false);
    const page1 = pageWithSelectorCounts({}, [detached]);
    let reads1 = 0;
    page1.frames = () => ++reads1 < 3 ? [page1.mainFrame(), detached] : [page1.mainFrame()];
    expect((await runAxeScan(page1)).unscannedFrames).toEqual([]);

    const oldFrame = makeFrame({}, 'https://example.com/old', false);
    const replacement = makeFrame({}, 'https://example.com/replacement', false, '', true, { included: true, excluded: true });
    const page2 = pageWithSelectorCounts({}, [oldFrame]);
    replacement.parentFrame = () => page2.mainFrame();
    let reads2 = 0;
    page2.frames = () => ++reads2 < 4 ? [page2.mainFrame(), oldFrame] : [page2.mainFrame(), replacement];
    expect((await runAxeScan(page2, { exclude: ['iframe.widget'] })).unscannedFrames).toEqual([]);
  });

  it('keeps nested frames in scope under ancestor include and does not reapply flat exclude to descendants', async () => {
    const outerIn = makeFrame({ '#main': 1 }, 'https://example.com/outer', true, '', true, { included: true, excluded: false });
    const nestedIn = makeFrame({ '#main': 1 }, 'https://example.com/nested', false, '', true, { included: false, excluded: false });
    nestedIn.parentFrame = () => outerIn as any;
    expect((await runAxeScan(pageWithSelectorCounts({ '#main': 1 }, [outerIn, nestedIn]), { include: ['#main'] })).unscannedFrames)
        .toEqual(['https://example.com/nested']);

    const outerEx = makeFrame({}, 'https://example.com/outer', true, '', true, { included: false, excluded: false });
    const nestedEx = makeFrame({}, 'https://example.com/nested', false, '', true, { included: false, excluded: true });
    nestedEx.parentFrame = () => outerEx as any;
    expect((await runAxeScan(pageWithSelectorCounts({ '.widget': 1 }, [outerEx, nestedEx]), { exclude: ['.widget'] })).unscannedFrames)
        .toEqual(['https://example.com/nested']);
  });

  it('property: replacing frame identities during probes reports only final occupants or fails explicit instability', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }),
        fc.constantFrom('stable', 'replace-once', 'churn'), fc.boolean(), async (initial, next, mode, sameUrl) => {
          resetScan();
          const page = pageWithSelectorCounts();
          let generation = 0;
          let replacements = mode === 'churn' ? 12 : Number(mode === 'replace-once');
          const makeGroup = (size: number, gen: number) => Array.from({ length: size }, (_, i) => {
            const frame = makeFrame({}, 'https://frame.test/' + (sameUrl ? 'same' : gen + '-' + i), false);
            frame.parentFrame = () => page.mainFrame();
            const frameElement = frame.frameElement;
            frame.frameElement = () => {
              if (replacements && gen === generation) {
                replacements--;
                generation++;
                current = makeGroup(next, generation);
              }
              return frameElement();
            };
            return frame;
          });
          let current = makeGroup(initial, 0);
          page.frames = () => [page.mainFrame(), ...current];
          const scan = runAxeScan(page);
          if (mode === 'churn')
            await expect(scan).rejects.toThrow(/frame tree kept changing/);
          else
            expect((await scan).unscannedFrames).toEqual(current.map(frame => frame.url()));
        }), { numRuns: 24, examples: [[1, 1, 'churn', true], [1, 3, 'replace-once', false]] });
  });

  it('property: late frame-element lookups never evaluate abandoned handles and every handle is released exactly once', async () => {
    const timing = fc.record({ injectable: fc.boolean(), delay: fc.constantFrom(1, 999, 1001, 1800) });
    await fc.assert(fc.asyncProperty(fc.array(timing, { minLength: 1, maxLength: 7 }), async frames => {
      resetScan();
      vi.useFakeTimers();
      try {
        const handles: { late: boolean; evaluate: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }[] = [];
        const children = frames.map(({ injectable, delay }, i) => {
          const frame = makeFrame({}, 'https://frame.test/' + i, injectable);
          const frameElement = frame.frameElement;
          frame.frameElement = async () => {
            const original = await frameElement();
            const handle = { late: delay > 1000, evaluate: vi.fn(original.evaluate), dispose: vi.fn(original.dispose) };
            handles.push(handle);
            await new Promise(resolve => setTimeout(resolve, delay));
            return handle;
          };
          return frame;
        });
        const scan = runAxeScan(pageWithSelectorCounts({}, children));
        await vi.runAllTimersAsync();
        const expected = frames.flatMap((f, i) => !f.injectable || f.delay > 1000 ? [children[i].url()] : []);
        expect((await scan).unscannedFrames).toEqual(expected);
        expect(handles.length).toBeGreaterThanOrEqual(frames.length);
        for (const handle of handles) {
          expect(handle.evaluate).toHaveBeenCalledTimes(handle.late ? 0 : 1);
          expect(handle.dispose).toHaveBeenCalledTimes(1);
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }), { numRuns: 16, examples: [[[{ injectable: true, delay: 1001 }, { injectable: false, delay: 1001 }, { injectable: false, delay: 999 }]]] });
  });

  it('limits concurrent coverage and scope probes', async () => {
    let activeCoverage = 0;
    let activeScope = 0;
    let maxCoverage = 0;
    let maxScope = 0;
    vi.useFakeTimers();
    const pause = () => new Promise(resolve => setTimeout(resolve, 5));
    const frames = Array.from({ length: 8 }, (_, index) => {
      const frame = makeFrame({}, `https://example.com/${index}`);
      const evaluate = frame.evaluate;
      frame.evaluate = async (script: unknown, arg?: unknown) => {
        if (arg && typeof arg === 'object' && 'token' in arg) {
          maxCoverage = Math.max(maxCoverage, ++activeCoverage);
          await pause();
          activeCoverage--;
        }
        return evaluate(script, arg);
      };
      frame.frameElement = async () => ({
        evaluate: async (_script: unknown, arg?: unknown) => {
          if (arg === undefined)
            return false;
          maxScope = Math.max(maxScope, ++activeScope);
          await pause();
          activeScope--;
          return { included: true, excluded: false, hidden: false };
        },
        dispose: async () => undefined,
      });
      return frame;
    });

    try {
      const scan = runAxeScan(pageWithSelectorCounts({}, frames));
      await vi.runAllTimersAsync();
      expect((await scan).unscannedFrames).toHaveLength(frames.length);
      expect({ maxCoverage, maxScope }).toEqual({ maxCoverage: 4, maxScope: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the main installer source stable across navigations but changes child readiness tokens', async () => {
    const child = makeFrame({}, 'https://example.com/widget');
    const page = pageWithSelectorCounts({}, [child]);
    const mainSource = vi.spyOn(page.mainFrame(), 'evaluateHandle');
    const childSource = vi.spyOn(child, 'evaluateHandle');
    await runAxeScan(page);
    page.emit('framenavigated', page.mainFrame());
    page.emit('framenavigated', child);
    await runAxeScan(page);
    expect(mainSource).toHaveBeenCalledTimes(2);
    expect(mainSource.mock.calls[1][0]).toBe(mainSource.mock.calls[0][0]);
    expect(childSource).toHaveBeenCalledTimes(2);
    expect(childSource.mock.calls[1][0]).not.toBe(childSource.mock.calls[0][0]);
  });

  it('reuses a live installer without retrying errors thrown by the engine', async () => {
    const page = pageWithSelectorCounts();
    const frame = page.mainFrame();
    const handle = makeInstallerHandle();
    const compile = vi.spyOn(frame, 'evaluateHandle').mockResolvedValue(handle);
    frame.evaluate = async (callback: (value: unknown) => unknown, arg: unknown) => callback(arg);

    await runAxeScan(page);
    await runAxeScan(page);

    const error = new Error('Axe configuration failed');
    handle.install.mockImplementationOnce(() => { throw error; });
    await expect(runAxeScan(page)).rejects.toBe(error);

    await runAxeScan(page);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(handle.install).toHaveBeenCalledTimes(3);
    expect(handle.dispose).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'unresolvable handle', emitNav: false, error: 'Object reference is no longer available' },
    { name: 'mid-scan navigation', emitNav: true, error: 'Execution context was destroyed' },
  ])('replaces and caches a fresh installer after $name', async ({ emitNav, error }) => {
    const page = pageWithSelectorCounts();
    const frame = page.mainFrame();
    const stale = makeInstallerHandle();
    const fresh = makeInstallerHandle();
    const compile = vi.spyOn(frame, 'evaluateHandle').mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
    frame.evaluate = async (callback: (value: unknown) => unknown, arg: typeof stale | { installer: typeof stale }) => {
      if (arg === stale || ('installer' in arg && arg.installer === stale)) {
        if (emitNav)
          page.emit('framenavigated', frame);
        throw new Error(error);
      }
      return callback(arg);
    };

    await runAxeScan(page);
    await runAxeScan(page);
    await runAxeScan(page);

    expect(compile).toHaveBeenCalledTimes(2);
    expect(stale.install).not.toHaveBeenCalled();
    expect(stale.dispose).toHaveBeenCalledTimes(1);
    expect(fresh.install).toHaveBeenCalledTimes(1);
    expect(fresh.dispose).not.toHaveBeenCalled();
  });

  it('disposes child installers on navigation and detachment without accumulating listeners', async () => {
    const child = makeFrame({}, 'https://example.com/widget');
    const page = pageWithSelectorCounts({}, [child]);
    const first = makeInstallerHandle();
    const second = makeInstallerHandle();
    const compile = vi.spyOn(child, 'evaluateHandle').mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    await runAxeScan(page);
    await runAxeScan(page);
    expect(compile).toHaveBeenCalledTimes(1);

    page.emit('framenavigated', child);
    expect(first.dispose).toHaveBeenCalledTimes(1);

    await runAxeScan(page);
    expect(compile).toHaveBeenCalledTimes(2);

    page.emit('framedetached', child);
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(page.listenerCount('framenavigated')).toBe(1);
    expect(page.listenerCount('framedetached')).toBe(1);
  });

  it('property: concurrent installations release every losing handle, regardless of completion order or intervening navigation', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.nat(20), { minLength: 2, maxLength: 6 }), fc.boolean(), async (priorities, navigate) => {
      resetScan();
      const page = pageWithSelectorCounts();
      const frame = page.mainFrame();
      const handles = priorities.map(() => makeInstallerHandle());
      const compiles = handles.map(() => Promise.withResolvers<ReturnType<typeof makeInstallerHandle>>());
      const started = Promise.withResolvers<void>();
      let index = 0;
      const next = makeInstallerHandle();
      const compile = vi.spyOn(frame, 'evaluateHandle').mockImplementation(async () => {
        const pending = compiles[index++];
        if (index === compiles.length)
          started.resolve();
        return pending ? pending.promise : next;
      });
      frame.evaluate = async (callback: (arg: unknown) => unknown, arg: unknown) => callback(arg);
      const scans = handles.map(() => runAxeScan(page));
      await started.promise;
      if (navigate) {
        page.emit('framenavigated', frame);
        await runAxeScan(page);
      }
      for (const i of priorities.keys().toArray().sort((a, b) => priorities[a] - priorities[b])) {
        compiles[i].resolve(handles[i]);
        await scans[i];
      }
      await runAxeScan(page);
      expect(compile).toHaveBeenCalledTimes(handles.length + Number(navigate));
      const winner = navigate ? next : handles.at(-1)!;
      expect(winner.install).toHaveBeenCalledTimes(1);
      expect(winner.dispose).not.toHaveBeenCalled();
      for (const [i, handle] of handles.entries())
        expect(handle.dispose).toHaveBeenCalledTimes(navigate || i < handles.length - 1 ? 1 : 0);
      expect(page.listenerCount('framenavigated')).toBe(1);
      expect(page.listenerCount('framedetached')).toBe(1);
    }), { numRuns: 24, examples: [[[1, 0], false], [[0, 1, 2], true]] });
  });

  it('does not accept a readiness marker left by an earlier scan', async () => {
    const stale = makeFrame({}, 'https://example.com/widget');
    const evaluate = stale.evaluate;
    stale.evaluate = async (script: unknown, arg?: unknown) =>
      arg && typeof arg === 'object' && 'installer' in arg ? new Promise(() => {}) : evaluate(script, arg);
    const page = pageWithSelectorCounts({}, [stale]);

    expect((await runAxeScan(page)).unscannedFrames).toEqual([]);
    expect((await runAxeScan(page)).unscannedFrames).toEqual(['https://example.com/widget']);
  });

  it('property: an independently started scanner cannot accept the other scanner’s same-sequence readiness token', async () => {
    vi.resetModules();
    const first = await import('@/tools/audits/axe');
    vi.resetModules();
    const second = await import('@/tools/audits/axe');
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), async blocked => {
      resetScan();
      const children = blocked.map((_, i) => makeFrame({}, 'https://frame.test/' + i));
      const page = pageWithSelectorCounts({}, children);
      expect((await first.runAxeScan(page)).unscannedFrames).toEqual([]);
      for (const [i, child] of children.entries()) {
        if (blocked[i])
          vi.spyOn(child, 'evaluateHandle').mockRejectedValue(new Error('install unavailable'));
      }
      expect((await second.runAxeScan(page)).unscannedFrames).toEqual(children.filter((_, i) => blocked[i]).map(c => c.url()));
    }), { numRuns: 16, examples: [[[true, false, true]]] });
  });

  it('property: healthy frames queued on one renderer receive their own install budget after admission', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 5, max: 16 }), fc.integer({ min: 100, max: 230 }), async (count, delay) => {
      resetScan();
      vi.useFakeTimers();
      try {
        let tail = Promise.resolve();
        const children = Array.from({ length: count }, (_, i) => {
          const frame = makeFrame({}, 'https://frame.test/' + i);
          const compile = frame.evaluateHandle;
          frame.evaluateHandle = source => {
            const slot = tail.then(() => new Promise<void>(resolve => setTimeout(resolve, delay)));
            tail = slot;
            return slot.then(() => compile(source));
          };
          return frame;
        });
        const scan = runAxeScan(pageWithSelectorCounts({}, children));
        await vi.runAllTimersAsync();
        expect((await scan).unscannedFrames).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    }), { numRuns: 12, examples: [[16, 220]] });
  });

  it('property: frame descriptions bound the URL and normalized name independently without merging identical failures', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2010, max: 2100 }), fc.integer({ min: 0, max: 90 }),
        fc.constantFrom(' ', '\t\n'), async (length, nameSize, gap) => {
          resetScan();
          const url = 'https://frame.test/'.padEnd(length, 'x');
          const name = ('f' + gap + 'n').repeat(nameSize);
          const normalized = name.replace(/\s+/g, ' ').slice(0, 80);
          const description = (length > 2048 ? url.slice(0, 2045) + '...' : url) + (normalized ? ' (name="' + normalized + '")' : '');
          const frames = Array.from({ length: 2 }, () => makeFrame({}, url, false, name));
          expect((await runAxeScan(pageWithSelectorCounts({}, frames))).unscannedFrames).toEqual([description, description]);
        }), { numRuns: 18, examples: [[2048, 0, ' '], [2049, 84, '\t\n']] });
  });

  it('rethrows scan failures untouched', async () => {
    const failure = new Error('axe run failed');
    scanResult = failure;
    await expect(runAxeScan(pageWithSelectorCounts())).rejects.toBe(failure);
  });
});

describe.skipIf(!fs.existsSync(chromium.executablePath()))('axe frame coverage in a real browser', () => {
  const browser = useChromiumBrowser();
  let page: Page;
  beforeEach(async () => {
    page = await browser.newPage();
  });

  it('property: coverage of an unreachable slotted frame follows rendered details, hidden overrides, and modal state', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.constantFrom('first', 'second', 'body'), fc.boolean(),
        fc.constantFrom('no-modal', 'visible-modal', 'transparent-modal'), async (open, location, display, modal) => {
          await page.setContent('<div id="host"></div>');
          const loaded = page.waitForEvent('framenavigated', frame => frame.url() === 'about:srcdoc');
          await page.evaluate(({ open, location, display, modal }) => {
            const host = document.querySelector('#host')!;
            const details = document.createElement('details');
            details.open = open;
            details.append(document.createElement('slot'));
            host.attachShadow({ mode: 'open' }).append(details);
            const first = document.createElement('summary');
            const second = document.createElement('summary');
            const body = document.createElement('div');
            host.append(first, second, body);
            const inner = document.createElement('span');
            ({ first, second, body })[location].append(inner);
            const frame = document.createElement('iframe');
            frame.hidden = true;
            if (display)
              frame.style.display = 'block';
            frame.srcdoc = '<button>Label</button>';
            inner.attachShadow({ mode: 'closed' }).append(frame);
            if (modal !== 'no-modal') {
              const dialog = document.createElement('dialog');
              dialog.style.cssText = 'width:80px;height:40px';
              if (modal === 'transparent-modal')
                dialog.style.opacity = '0';
              document.body.append(dialog);
              dialog.showModal();
            }
          }, { open, location, display, modal });
          await loaded;
          const result = await runAxeScan(page, { rules: ['button-name'] });
          expect(result.unscannedFrames).toEqual((open || location === 'first') && display && modal !== 'visible-modal' ? ['about:srcdoc'] : []);
        }), { numRuns: 8, examples: [[false, 'first', true, 'transparent-modal'], [false, 'second', true, 'no-modal'], [true, 'body', true, 'visible-modal']] });
  });

  it('uses fresh Axe instances and reports the current DOM after repeat scans and same-URL navigation', async () => {
    await page.route('https://scan.test/**', route => route.fulfill({
      contentType: 'text/html',
      body: new URL(route.request().url()).pathname === '/'
        ? '<iframe id="widget" name="widget" src="/widget"></iframe>'
        : '<button id="save"></button>',
    }));
    await page.goto('https://scan.test/');

    const widget = page.frame({ name: 'widget' })!;
    const scanTargets = async () => {
      const result = await runAxeScan(page, { rules: ['button-name'] });
      expect(result.unscannedFrames).toEqual([]);
      return result.violations.flatMap(rule => rule.nodes.map(node => node.target));
    };

    expect(await scanTargets()).toEqual([['#widget', '#save']]);

    const topAxe = await page.evaluateHandle(() => window.axe);
    const childAxe = await widget.evaluateHandle(() => window.axe);
    await widget.locator('#save').evaluate(button => button.setAttribute('aria-label', 'Save'));

    expect(await scanTargets()).toEqual([]);
    expect(await page.evaluate(previous => window.axe !== previous, topAxe)).toBe(true);
    expect(await widget.evaluate(previous => window.axe !== previous, childAxe)).toBe(true);
    await Promise.all([topAxe.dispose(), childAxe.dispose()]);

    await widget.goto(widget.url());
    expect(await scanTargets()).toEqual([['#widget', '#save']]);

    await page.reload();
    expect(await scanTargets()).toEqual([['#widget', '#save']]);
  });

  it('preserves every node, nested shadow target and escaped HTML before report trimming', async () => {
    const images = Array.from({ length: 128 }, (_, i) => `<img id="icon-${i}" data-label="Š &amp; &quot;🌍&quot;">`);
    await page.setContent(`<div id="icons"><template shadowrootmode="open">${images.join('')}</template></div>`);

    const result = await runAxeScan(page, { rules: ['image-alt'] });
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].nodes).toStrictEqual(images.map((html, i) => ({
      target: [['#icons', `#icon-${i}`]], html, failureSummary: expect.any(String),
    })));
  });

  it('does not let page JSON customizations transform or discard findings', async () => {
    await page.setContent('<img id="missing-alt">');
    const scan = () => runAxeScan(page, { rules: ['image-alt'] });
    const expected = await scan();
    expect(expected.violations[0].nodes).toHaveLength(1);

    await page.evaluate(() => { Object.defineProperty(Array.prototype, 'toJSON', { value: () => '[]', configurable: true }); });
    expect(await scan()).toStrictEqual(expected);

    await page.evaluate(() => { Reflect.deleteProperty(Array.prototype, 'toJSON'); JSON.stringify = () => '[]'; });
    expect(await scan()).toStrictEqual(expected);

    await page.evaluate(() => { JSON.stringify = JSON.stringify.bind(JSON); });
    expect(await scan()).toStrictEqual(expected);
  });

  it('limits unrequested incomplete details but retains rule IDs and every violation', async () => {
    await page.setContent('<p style="background:linear-gradient(white,black);color:gray">First</p><p style="background:linear-gradient(white,black);color:gray">Second</p><img id="a"><img id="b">');
    const rules = ['color-contrast', 'image-alt'];
    const full = await runAxeScan(page, { rules });
    const compact = await runAxeScan(page, { rules, includeIncomplete: false });
    expect(full.incomplete[0].nodes).toHaveLength(2);
    expect(compact.incomplete.map(rule => rule.id)).toEqual(['color-contrast']);
    expect(compact.incomplete[0].nodes.length).toBeLessThan(2);
    expect(compact.violations).toEqual(full.violations);
    expect(compact.violations[0].nodes).toHaveLength(2);
  });

  it('preserves incomplete findings and their nodes from the browser scan', async () => {
    await page.setContent('<html lang="en"><title>Contrast fixture</title><p id="gradient" style="background:linear-gradient(white,black);color:gray">Gradient background text</p></html>');
    const result = await runAxeScan(page, { rules: ['color-contrast'] });
    expect(result.violations).toEqual([]);
    expect(result.incomplete).toEqual([expect.objectContaining({
      id: 'color-contrast',
      nodes: [expect.objectContaining({ target: ['#gradient'], failureSummary: expect.stringContaining('background gradient') })],
    })]);
    expect(result.incomplete[0].nodes[0]).not.toHaveProperty('any');
  });

  it.each<{ name: string; html: string; waitSrcdoc?: boolean; setup: () => void; expected: string[] }>([
    {
      name: 'failed frame outside a modal found only in a shadow root',
      html: '<div id="modal-host"></div><iframe id="outside" sandbox srcdoc="<button>inside</button>"></iframe>',
      setup: () => {
        const root = document.querySelector('#modal-host')!.attachShadow({ mode: 'open' });
        const dialog = document.createElement('dialog');
        dialog.textContent = 'Modal';
        dialog.style.cssText = 'width: 100px; height: 100px';
        root.append(dialog);
        dialog.showModal();
      },
      expected: [],
    },
    {
      name: 'hidden iframe made visible by author CSS outside a CSS-hidden modal',
      html: '<div id="host"></div>',
      waitSrcdoc: true,
      setup: () => {
        const dialog = document.createElement('dialog');
        document.body.append(dialog);
        dialog.showModal();
        dialog.style.opacity = '0';
        const root = document.querySelector('#host')!.attachShadow({ mode: 'closed' });
        const style = document.createElement('style');
        style.textContent = 'iframe[hidden]{display:block}';
        const frame = document.createElement('iframe');
        frame.hidden = true;
        frame.srcdoc = '<button>inside</button>';
        root.append(style, frame);
      },
      expected: ['about:srcdoc'],
    },
    {
      name: 'frame inside the first slotted summary of closed details',
      html: '<div id="host"></div>',
      waitSrcdoc: true,
      setup: () => {
        const host = document.querySelector('#host')!;
        host.attachShadow({ mode: 'closed' }).innerHTML = '<details><slot></slot></details>';
        const summary = document.createElement('summary');
        const innerHost = document.createElement('span');
        const frame = document.createElement('iframe');
        frame.srcdoc = '<button>inside</button>';
        innerHost.attachShadow({ mode: 'closed' }).append(frame);
        summary.append(innerHost);
        host.append(summary);
      },
      expected: ['about:srcdoc'],
    },
  ])('handles shadow/modal frame coverage: $name', async ({ html, waitSrcdoc, setup, expected }) => {
    await page.setContent(html);
    const loaded = waitSrcdoc ? page.waitForEvent('framenavigated', frame => frame.url() === 'about:srcdoc') : null;
    await page.evaluate(setup);
    await loaded;
    expect((await runAxeScan(page)).unscannedFrames).toEqual(expected);
  });
});
