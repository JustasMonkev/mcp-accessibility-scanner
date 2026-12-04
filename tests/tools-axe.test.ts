import fc from 'fast-check';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { assertRuleOptionsValid, axeRuleSchemaShape, axeTagValues, defaultAxeTags, prepareAxeResults, runAxeScan, summarizeAxeViolations, trimAxeResults } from '../src/tools/axe.js';

// The scan drives the page itself: axe-core is injected into every frame, then
// run in the main one. The fake page records what the run was asked to do, and
// answers the scope check with the match count each selector should resolve to
// (-1 for CSS the browser rejects).
type ScanCall = { context: unknown; options: any };

let lastScan: ScanCall | undefined;
let scanResult: any;

type FrameScope = { included: boolean, excluded: boolean, hidden?: boolean, reachable?: boolean };

function makeFrame(
  countBySelector: Record<string, number>,
  url = 'https://example.com/',
  injectable = true,
  name = '',
  keepsAxe = true,
  scope: FrameScope = { included: true, excluded: false }
) {
  let readyToken: string | undefined;
  return {
    url: () => url,
    name: () => name,
    isDetached: () => false,
    // Set by pageWithSelectorCounts, or by hand to build a nested frame chain.
    parentFrame: () => null as any,
    // The scope check reads the owning iframe element in the parent document,
    // walking up one document per ancestor frame.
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
    evaluateHandle: async (_source: string) => {
      if (!injectable)
        throw new Error('Execution context was destroyed');
      return { dispose: async () => undefined };
    },
    evaluate: async (_script: unknown, arg?: unknown) => {
      if (arg && typeof arg === 'object' && 'installer' in arg && 'token' in arg) {
        readyToken = arg.token as string;
        return undefined;
      }
      // The post-injection coverage probe reads the marker this server sets
      // when it configures its own injection.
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
  // The main frame has no parent; a child hangs off it unless a test already
  // placed it deeper in a chain of its own.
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

function node(target: string, html: string) {
  return { target: [target], html, failureSummary: `${target} failed` } as any;
}

function violation(id: string, nodes: any[]) {
  return {
    id,
    impact: 'serious' as const,
    tags: ['wcag2aa'],
    help: `${id} help`,
    helpUrl: `https://example.com/${id}`,
    description: `${id} description`,
    nodes,
  } as any;
}

describe('axe helpers', () => {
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
        // A zero chooses the main document; all other indices choose an earlier child.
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
      const { deduped, trimmed } = prepareAxeResults([violation('image-alt', nodes)], cap);
      expect(deduped[0].nodes).toEqual(unique);
      expect(summarizeAxeViolations(deduped).totalNodes).toBe(unique.length);
      expect(trimmed[0].nodes).toEqual(unique.slice(0, cap));
    }), { examples: [[[[0, '<img>'], [1, '<img>'], [0, '<img>']], 1]] });
  });

  it('keeps best-practice and experimental opt-in without removing them from the tag list', () => {
    expect(axeTagValues).toContain('best-practice');
    expect(axeTagValues).toContain('experimental');
    expect(defaultAxeTags).not.toContain('best-practice');
    expect(defaultAxeTags).not.toContain('experimental');
  });

  // Axe matches `runOnly` tags with OR, so omitting the `best-practice` tag is
  // not enough on its own: `region` (cat.keyboard + best-practice) and
  // `landmark-one-main` (cat.semantics + best-practice) come back in via their
  // category tag. Assert against axe's own rule metadata rather than the tag
  // list, so this fails the moment a cat.* tag creeps back into the default.
  it('selects no best-practice rule with the default tag set', async () => {
    const axeCore = (await import('axe-core')).default;
    const defaults = new Set<string>(defaultAxeTags);
    const selected = axeCore.getRules().filter(rule => rule.tags.some(tag => defaults.has(tag)));

    expect(selected.length).toBeGreaterThan(0);
    expect(selected.filter(rule => rule.tags.includes('best-practice')).map(rule => rule.ruleId)).toEqual([]);
    // Sanity check that the metadata really does carry those rules.
    const allRuleIds = axeCore.getRules().map(rule => rule.ruleId);
    expect(allRuleIds).toContain('region');
    expect(allRuleIds).toContain('landmark-one-main');
  });

  // Pins a deliberate decision rather than a bug: `experimental` marks how
  // settled a heuristic is, not whether the criterion is real, so the few
  // experimental rules carrying a `wcag*` tag stay in the conformance default.
  // Fails if that set changes, so README and comment can be updated with it.
  it('keeps experimental rules that map to a WCAG criterion in the default set', async () => {
    const axeCore = (await import('axe-core')).default;
    const defaults = new Set<string>(defaultAxeTags);
    const experimental = axeCore.getRules()
        .filter(rule => rule.tags.includes('experimental') && rule.tags.some(tag => defaults.has(tag)))
        .map(rule => rule.ruleId)
        .sort();

    expect(experimental).toEqual([
      'css-orientation-lock',
      'p-as-heading',
      'table-fake-caption',
      'td-has-header',
    ]);
  });

  it('keeps label-content-name-mismatch in the default conformance rule set', async () => {
    const axeCore = (await import('axe-core')).default;
    const selected = axeCore.getRules([...defaultAxeTags]).map(rule => rule.ruleId);

    expect(selected).toContain('label-content-name-mismatch');
  });

  it('dedupes nodes by target and html', () => {
    const nodes = [node('#a', '<a>'), node('#a', '<a>'), node('#a', '<b>'), node('#b', '<a>')];
    expect(prepareAxeResults([violation('rule', nodes)], 1).deduped[0].nodes).toEqual([nodes[0], nodes[2], nodes[3]]);
  });

  it('trims node lists per violation and normalizes missing fields', () => {
    const trimmed = trimAxeResults([violation('rule', [node('#a', '<a>'), node('#b', '<b>'), node('#c', '<c>')])], {
      maxNodesPerViolation: 2,
    });
    expect(trimmed[0].nodes).toHaveLength(2);
    expect(trimmed[0].nodes[0]).toEqual({ target: ['#a'], html: '<a>', failureSummary: '#a failed' });
  });

  it('prepareAxeResults dedupes once and trims from the deduped list', () => {
    const { deduped, trimmed } = prepareAxeResults(
        [violation('rule', [node('#a', '<a>'), node('#a', '<a>'), node('#b', '<b>')])],
        10
    );
    expect(deduped[0].nodes).toHaveLength(2);
    expect(trimmed[0].nodes).toHaveLength(2);
  });

  it('scans with the default tag set and no scope when given no options', async () => {
    resetScan();
    await runAxeScan(pageWithSelectorCounts());
    expect(lastScan?.options).toEqual({ runOnly: { type: 'tag', values: [...defaultAxeTags] }, resultTypes: ['violations', 'incomplete'] });
    expect(lastScan?.context).toBeNull();
  });

  it('runs explicit rule ids instead of tags, because axe runOnly holds only one of them', async () => {
    resetScan();
    await runAxeScan(pageWithSelectorCounts(), { tags: ['wcag2aa'], rules: ['image-alt', 'label'] });
    // A tag list would overwrite the rule list in axe's single runOnly slot.
    expect(lastScan?.options).toEqual({ runOnly: { type: 'rule', values: ['image-alt', 'label'] }, resultTypes: ['violations', 'incomplete'] });
  });

  it('rejects an explicitly empty rule list instead of silently scanning the full tag set', async () => {
    resetScan();
    // "Run only these rules: none" is a contradiction; falling back to tags
    // would scan far more than the caller asked for.
    await expect(runAxeScan(pageWithSelectorCounts(), { tags: ['wcag2aa'], rules: [] }))
        .rejects.toThrow(/withRules is an empty list/);
    expect(lastScan).toBeUndefined();
  });

  it('rejects an empty withRules list at the schema layer too', () => {
    const schema = z.object(axeRuleSchemaShape);
    expect(schema.safeParse({ withRules: [] }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ withRules: ['image-alt'] }).success).toBe(true);
    // An empty disableRules means "disable nothing", which is harmless.
    expect(schema.safeParse({ disableRules: [] }).success).toBe(true);
  });

  it('composes disableRules with tags', async () => {
    resetScan();
    await runAxeScan(pageWithSelectorCounts(), { tags: ['wcag2aa'], disableRules: ['color-contrast'] });
    expect(lastScan?.options).toEqual({
      runOnly: { type: 'tag', values: ['wcag2aa'] },
      rules: { 'color-contrast': { enabled: false } },
      resultTypes: ['violations', 'incomplete'],
    });
  });

  it('subtracts disableRules from an explicit rule list rather than relying on axe', async () => {
    resetScan();
    // axe ignores the per-rule enabled flag once runOnly holds a rule list, so
    // passing both through would still have run `label`.
    await runAxeScan(pageWithSelectorCounts(), { rules: ['image-alt', 'label'], disableRules: ['label'] });
    expect(lastScan?.options).toEqual({ runOnly: { type: 'rule', values: ['image-alt'] }, resultTypes: ['violations', 'incomplete'] });
  });

  it('refuses a rule list that disableRules empties, instead of silently scanning everything', async () => {
    resetScan();
    await expect(runAxeScan(pageWithSelectorCounts(), { rules: ['image-alt'], disableRules: ['image-alt'] }))
        .rejects.toThrow(/disableRules disabled every rule in withRules \(image-alt\)/);
    expect(lastScan).toBeUndefined();
  });

  it('rejects an unknown rule id in withRules instead of scanning nothing', async () => {
    resetScan();
    await expect(runAxeScan(pageWithSelectorCounts(), { rules: ['image-alt', 'image-altt'] }))
        .rejects.toThrow(/Unknown Axe rule id\(s\) in withRules: image-altt/);
    expect(lastScan).toBeUndefined();
  });

  it('rejects an unknown rule id in disableRules instead of disabling nothing', async () => {
    resetScan();
    await expect(runAxeScan(pageWithSelectorCounts(), { disableRules: ['colour-contrast'] }))
        .rejects.toThrow(/Unknown Axe rule id\(s\) in disableRules: colour-contrast/);
    expect(lastScan).toBeUndefined();
  });

  it('validates rule ids before touching the page, so a bad id cannot cost a scan', async () => {
    resetScan();
    const page = { evaluate: () => { throw new Error('page should not be touched'); } } as any;
    await expect(runAxeScan(page, { rules: ['nope'], include: ['#content'] }))
        .rejects.toThrow(/Unknown Axe rule id/);
  });

  it('accepts every rule id axe-core actually ships', async () => {
    resetScan();
    // Guards against the catalogue check drifting from the injected axe build.
    await runAxeScan(pageWithSelectorCounts(), { rules: ['color-contrast', 'region', 'frame-tested', 'aria-allowed-attr'] });
    expect(lastScan?.options.runOnly.values).toHaveLength(4);
  });

  it('validates rule options without a page, so crawlers can check them before navigating', () => {
    expect(assertRuleOptionsValid({})).toEqual([]);
    expect(() => assertRuleOptionsValid({ rules: [] })).toThrow(/withRules is an empty list/);
    expect(assertRuleOptionsValid({ disableRules: ['color-contrast'] })).toEqual([]);
    expect(assertRuleOptionsValid({ rules: ['image-alt', 'label'], disableRules: ['label'] })).toEqual(['image-alt']);
    expect(() => assertRuleOptionsValid({ rules: ['image-altt'] }))
        .toThrow(/Unknown Axe rule id\(s\) in withRules: image-altt/);
    expect(() => assertRuleOptionsValid({ disableRules: ['colour-contrast'] }))
        .toThrow(/Unknown Axe rule id\(s\) in disableRules: colour-contrast/);
    expect(() => assertRuleOptionsValid({ rules: ['image-alt'], disableRules: ['image-alt'] }))
        .toThrow(/disableRules disabled every rule in withRules \(image-alt\)/);
  });

  it('validates rule ids against the exact axe-core build it injects', async () => {
    // The rule catalogue and the injected source are the same module, and the
    // exact pin keeps a lockfile-less install from resolving a different one.
    const [ownPackage, installedAxeCore] = await Promise.all([
      import('../package.json', { with: { type: 'json' } }),
      import('axe-core/package.json', { with: { type: 'json' } }),
    ]);
    expect(ownPackage.default.dependencies['axe-core']).toBe(installedAxeCore.default.version);
  });

  it('documents the codegen command with the pinned Playwright version', async () => {
    // The recorded storage state should come from the same Playwright the
    // server replays it with, and an unpinned npx command resolves whatever is
    // newest. Fails when the dependency pin moves without the docs.
    const ownPackage = await import('../package.json', { with: { type: 'json' } });
    const playwrightPin = ownPackage.default.dependencies.playwright;
    for (const file of ['../README.md', '../SKILL.md']) {
      const text = fs.readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf-8');
      const codegenCommands = text.match(/npx playwright\S* codegen/g) ?? [];
      expect(codegenCommands.length).toBeGreaterThan(0);
      for (const command of codegenCommands)
        expect(command).toBe(`npx playwright@${playwrightPin} codegen`);
    }
  });

  it('applies include and exclude selectors as the scan context', async () => {
    resetScan();
    await runAxeScan(pageWithSelectorCounts({ '#checkout': 1, '#summary': 2, '#cookie-banner': 1 }), {
      tags: ['wcag2aa'],
      include: ['#checkout', '#summary'],
      exclude: ['#cookie-banner'],
    });
    expect(lastScan?.options).toEqual({ runOnly: { type: 'tag', values: ['wcag2aa'] }, resultTypes: ['violations', 'incomplete'] });
    expect(lastScan?.context).toEqual({ include: ['#checkout', '#summary'], exclude: ['#cookie-banner'] });
  });

  it('fails instead of silently narrowing when one of several include selectors matches nothing', async () => {
    resetScan();
    // Axe itself only errors when the whole include set is empty, so this is
    // the case that would otherwise produce a clean but half-scoped report.
    await expect(runAxeScan(pageWithSelectorCounts({ '#checkout': 1, '#billing-summry': 0 }), {
      include: ['#checkout', '#billing-summry'],
    })).rejects.toThrow(/No elements matched includeSelectors: #billing-summry/);
    expect(lastScan).toBeUndefined();
  });

  it('rejects CSS the browser cannot parse, for includes and excludes alike', async () => {
    resetScan();
    await expect(runAxeScan(pageWithSelectorCounts({ '#ok': 1, ':::bad': -1 }), {
      include: ['#ok'],
      exclude: [':::bad'],
    })).rejects.toThrow(/Invalid CSS in excludeSelectors: :::bad/);
  });

  it('allows an exclude selector that matches nothing on this page', async () => {
    resetScan();
    // A crawl legitimately hits pages without the excluded widget.
    await runAxeScan(pageWithSelectorCounts({ '#cookie-banner': 0 }), { exclude: ['#cookie-banner'] });
    expect(lastScan?.context).toEqual({ include: [], exclude: ['#cookie-banner'] });
  });

  it('reports a child frame Axe could not be installed in, rather than scanning around it', async () => {
    resetScan();
    // A frame that navigates mid-injection contributes no violations, and a
    // report that stays silent about it reads as a clean scan of the whole page.
    const broken = makeFrame({}, 'https://example.com/widget', false);
    const result = await runAxeScan(pageWithSelectorCounts({}, [broken]));

    expect(result.unscannedFrames).toEqual(['https://example.com/widget']);
  });

  it('reports a failed frame whatever its URL scheme', async () => {
    resetScan();
    // A srcdoc or scripted about:blank frame reports "about:blank" while holding
    // a whole document, and injection into a genuinely empty one succeeds - so a
    // frame that failed is worth reporting regardless of scheme.
    const srcdoc = makeFrame({}, 'about:blank', false, 'promo');
    const result = await runAxeScan(pageWithSelectorCounts({}, [srcdoc]));

    expect(result.unscannedFrames).toEqual(['about:blank (name="promo")']);
  });

  it('falls back to the URL alone for an unnamed failed frame', async () => {
    resetScan();
    const unnamed = makeFrame({}, '', false);
    const result = await runAxeScan(pageWithSelectorCounts({}, [unnamed]));

    expect(result.unscannedFrames).toEqual(['about:blank']);
  });

  it('reports no unscanned frames when every injection succeeds', async () => {
    resetScan();
    const healthy = makeFrame({}, 'https://example.com/widget', true);
    const result = await runAxeScan(pageWithSelectorCounts({}, [healthy]));

    expect(result.unscannedFrames).toEqual([]);
  });

  describe.each(['reachability', 'scope'] as const)('%s frame-element reads', probe => {
    it('disposes handles after successful reads', async () => {
      resetScan();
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
          resetScan();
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

    it('reports timed-out lookups and disposes their late handles without evaluating them', async () => {
      resetScan();
      vi.useFakeTimers();
      try {
        const frame = makeFrame({}, 'https://example.com/widget', probe === 'reachability');
        const frameElement = frame.frameElement;
        const handles: Awaited<ReturnType<typeof frameElement>>[] = [];
        const completeLookups: (() => void)[] = [];
        frame.frameElement = async () => {
          const handle = await frameElement();
          handle.evaluate = vi.fn(handle.evaluate);
          handle.dispose = vi.fn(handle.dispose);
          handles.push(handle);
          return new Promise(resolve => completeLookups.push(() => resolve(handle)));
        };

        const scan = runAxeScan(pageWithSelectorCounts({}, [frame]));
        await vi.runAllTimersAsync();

        expect((await scan).unscannedFrames).toEqual(['https://example.com/widget']);
        expect(handles.length).toBeGreaterThan(0);
        for (const handle of handles)
          expect(handle.dispose).not.toHaveBeenCalled();
        for (const complete of completeLookups)
          complete();
        await vi.runAllTimersAsync();

        for (const handle of handles) {
          expect(handle.evaluate).not.toHaveBeenCalled();
          expect(handle.dispose).toHaveBeenCalledExactlyOnceWith();
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('reports an injected frame that Axe cannot reach through a closed shadow root', async () => {
    resetScan();
    const closedShadow = makeFrame({}, 'https://example.com/closed-shadow', true, '', true, {
      included: true,
      excluded: false,
      reachable: false,
    });
    const result = await runAxeScan(pageWithSelectorCounts({}, [closedShadow]));

    expect(result.unscannedFrames).toEqual(['https://example.com/closed-shadow']);
  });

  it('reports a frame that took the injection and then navigated away from it', async () => {
    resetScan();
    // A frame that navigates while a slower sibling is still injecting has a new
    // document with no Axe in it, so the run below silently skips it. The
    // coverage check runs against the frames as they are, not against what the
    // injection returned.
    const navigated = makeFrame({}, 'https://example.com/widget', true, '', false);
    const result = await runAxeScan(pageWithSelectorCounts({}, [navigated]));

    expect(result.unscannedFrames).toEqual(['https://example.com/widget']);
  });

  it('reports a frame that loses Axe during its reachability probe', async () => {
    resetScan();
    // The frame navigates after the iframe element is resolved. The final
    // marker check must observe that the new document has no injected Axe.
    const navigated = makeFrame({}, 'https://example.com/widget');
    const evaluate = navigated.evaluate;
    let navigatedAway = false;
    navigated.evaluate = async (script: unknown, arg?: unknown) =>
      arg && typeof arg === 'object' && 'token' in arg && navigatedAway ? false : evaluate(script, arg);
    navigated.frameElement = async () => ({
      evaluate: async () => {
        navigatedAway = true;
        return true;
      },
      dispose: async () => undefined,
    });

    expect((await runAxeScan(pageWithSelectorCounts({}, [navigated]))).unscannedFrames)
        .toEqual(['https://example.com/widget']);
  });

  it('does not report a failed frame that detached during coverage checks', async () => {
    resetScan();
    const detached = makeFrame({}, 'https://example.com/widget', false);
    const page = pageWithSelectorCounts({}, [detached]);
    const mainFrame = page.mainFrame();
    let reads = 0;
    page.frames = () => ++reads < 3 ? [mainFrame, detached] : [mainFrame];

    expect((await runAxeScan(page)).unscannedFrames).toEqual([]);
  });

  it('reports a replacement frame that attaches during coverage checks', async () => {
    resetScan();
    const detached = makeFrame({}, 'https://example.com/old', false);
    const replacement = makeFrame({}, 'https://example.com/replacement', false);
    const page = pageWithSelectorCounts({}, [detached]);
    const mainFrame = page.mainFrame();
    replacement.parentFrame = () => mainFrame;
    let reads = 0;
    page.frames = () => ++reads < 4 ? [mainFrame, detached] : [mainFrame, replacement];

    expect((await runAxeScan(page)).unscannedFrames).toEqual(['https://example.com/replacement']);
  });

  it('does not report an excluded replacement frame that attaches during coverage checks', async () => {
    resetScan();
    const detached = makeFrame({}, 'https://example.com/old', false);
    const replacement = makeFrame({}, 'https://example.com/replacement', false, '', true, {
      included: true,
      excluded: true,
    });
    const page = pageWithSelectorCounts({}, [detached]);
    const mainFrame = page.mainFrame();
    replacement.parentFrame = () => mainFrame;
    let reads = 0;
    page.frames = () => ++reads < 4 ? [mainFrame, detached] : [mainFrame, replacement];

    expect((await runAxeScan(page, { exclude: ['iframe.widget'] })).unscannedFrames).toEqual([]);
  });

  it('fails instead of reporting complete coverage when frames keep changing', async () => {
    resetScan();
    const frames = Array.from({ length: 9 }, (_, index) => makeFrame({}, `https://example.com/${index}`, false));
    const page = pageWithSelectorCounts({}, [frames[0]]);
    const mainFrame = page.mainFrame();
    frames.forEach(frame => frame.parentFrame = () => mainFrame);
    let reads = 0;
    page.frames = () => [mainFrame, frames[Math.min(reads++, frames.length - 1)]];

    await expect(runAxeScan(page)).rejects.toThrow(/frame tree kept changing/);
  });

  it('fails when frame replacements repeat the same transition', async () => {
    resetScan();
    const frames = [makeFrame({}, 'https://example.com/a', false), makeFrame({}, 'https://example.com/b', false)];
    const page = pageWithSelectorCounts({}, frames);
    const mainFrame = page.mainFrame();
    frames.forEach(frame => frame.parentFrame = () => mainFrame);
    const snapshots = [frames[0], frames[0], frames[0], frames[1], frames[1], frames[0], frames[0], frames[1], frames[1]];
    let reads = 0;
    page.frames = () => [mainFrame, snapshots[Math.min(reads++, snapshots.length - 1)]];

    await expect(runAxeScan(page)).rejects.toThrow(/frame tree kept changing/);
  });

  it('property: replacing frame identities during probes reports only final occupants or fails explicit instability', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }),
        fc.constantFrom('stable', 'replace-once', 'churn'), fc.boolean(), async (initial, next, mode, sameUrl) => {
          resetScan();
          const page = pageWithSelectorCounts();
          const groups = [initial, next].map((size, generation) => Array.from({ length: size }, (_, i) =>
            makeFrame({}, 'https://frame.test/' + (sameUrl ? 'same' : generation + '-' + i), false)));
          let generation = 0;
          let replacements = mode === 'churn' ? 12 : Number(mode === 'replace-once');
          page.frames = () => [page.mainFrame(), ...groups[generation]];
          for (const [g, frames] of groups.entries()) {
            for (const frame of frames) {
              frame.parentFrame = () => page.mainFrame();
              const frameElement = frame.frameElement;
              frame.frameElement = () => {
                if (replacements && g === generation) {
                  replacements--;
                  generation = 1 - g;
                }
                return frameElement();
              };
            }
          }
          const scan = runAxeScan(page);
          if (mode === 'churn')
            await expect(scan).rejects.toThrow(/frame tree kept changing/);
          else
            expect((await scan).unscannedFrames).toEqual(groups[Number(mode === 'replace-once')].map(frame => frame.url()));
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
    }), { numRuns: 16, examples: [[[{ injectable: true, delay: 1001 }, { injectable: false, delay: 999 }]]] });
  });

  it('limits concurrent coverage and scope probes', async () => {
    resetScan();
    let activeCoverage = 0;
    let activeScope = 0;
    let maxCoverage = 0;
    let maxScope = 0;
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

    expect((await runAxeScan(pageWithSelectorCounts({}, frames))).unscannedFrames).toHaveLength(frames.length);
    expect({ maxCoverage, maxScope }).toEqual({ maxCoverage: 4, maxScope: 4 });
  });

  it('compiles the same installer source for every fresh document and hands the readiness token to install', async () => {
    resetScan();
    const page = pageWithSelectorCounts();
    const frame = page.mainFrame();
    const compile = vi.spyOn(frame, 'evaluateHandle');
    const tokens: string[] = [];
    const evaluate = frame.evaluate;
    frame.evaluate = async (script: unknown, arg?: unknown) => {
      if (arg && typeof arg === 'object' && 'installer' in arg && 'token' in arg)
        tokens.push(String(arg.token));
      return evaluate(script, arg);
    };

    await runAxeScan(page);
    page.emit('framenavigated', frame);
    await runAxeScan(page);

    const [first, second] = compile.mock.calls.map(([source]) => source);
    expect(compile).toHaveBeenCalledTimes(2);
    expect(second).toBe(first);
    expect(tokens).toHaveLength(2);
    expect(tokens[1]).not.toBe(tokens[0]);
    for (const token of tokens)
      expect(first).not.toContain(token);
  });

  it('reuses a live installer without retrying errors thrown by the engine', async () => {
    resetScan();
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
    expect(handle.install).toHaveBeenCalledTimes(4);
    expect(handle.dispose).not.toHaveBeenCalled();
  });

  it('replaces a stale installer when Playwright cannot resolve its handle', async () => {
    resetScan();
    const page = pageWithSelectorCounts();
    const frame = page.mainFrame();
    const stale = makeInstallerHandle();
    const fresh = makeInstallerHandle();
    const compile = vi.spyOn(frame, 'evaluateHandle').mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
    let staleIsGone = false;
    frame.evaluate = async (callback: (value: unknown) => unknown, arg: typeof stale | { installer: typeof stale }) => {
      if (staleIsGone && (arg === stale || ('installer' in arg && arg.installer === stale)))
        throw new Error('Object reference is no longer available');
      return callback(arg);
    };

    await runAxeScan(page);
    staleIsGone = true;
    await runAxeScan(page);
    await runAxeScan(page);

    expect(compile).toHaveBeenCalledTimes(2);
    expect(stale.install).toHaveBeenCalledTimes(1);
    expect(stale.dispose).toHaveBeenCalledTimes(1);
    expect(fresh.install).toHaveBeenCalledTimes(2);
    expect(fresh.dispose).not.toHaveBeenCalled();
  });

  it('caches the new installer when navigation invalidates a cached handle mid-scan', async () => {
    resetScan();
    const page = pageWithSelectorCounts();
    const frame = page.mainFrame();
    const stale = makeInstallerHandle();
    const fresh = makeInstallerHandle();
    const compile = vi.spyOn(frame, 'evaluateHandle').mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
    let navigatesAway = false;
    frame.evaluate = async (callback: (value: unknown) => unknown, arg: typeof stale | { installer: typeof stale }) => {
      if (navigatesAway && (arg === stale || ('installer' in arg && arg.installer === stale))) {
        page.emit('framenavigated', frame);
        throw new Error('Execution context was destroyed');
      }
      return callback(arg);
    };

    await runAxeScan(page);
    navigatesAway = true;
    await runAxeScan(page);
    await runAxeScan(page);

    expect(compile).toHaveBeenCalledTimes(2);
    expect(stale.dispose).toHaveBeenCalledTimes(1);
    expect(fresh.dispose).not.toHaveBeenCalled();
    expect(fresh.install).toHaveBeenCalledTimes(2);
  });

  it('disposes child installers on navigation and detachment without accumulating listeners', async () => {
    resetScan();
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

  it('disposes a late competing installer without evicting the one already in use', async () => {
    resetScan();
    const page = pageWithSelectorCounts();
    const frame = page.mainFrame();
    const winner = makeInstallerHandle();
    const late = makeInstallerHandle();
    const pending = Promise.withResolvers<typeof late>();
    const compile = vi.spyOn(frame, 'evaluateHandle').mockReturnValueOnce(pending.promise).mockResolvedValueOnce(winner);
    frame.evaluate = async (callback: (value: unknown) => unknown, arg: unknown) => callback(arg);

    const firstScan = runAxeScan(page);
    await runAxeScan(page);
    pending.resolve(late);
    await firstScan;
    await runAxeScan(page);

    expect(compile).toHaveBeenCalledTimes(2);
    expect(late.install).toHaveBeenCalledTimes(1);
    expect(late.dispose).toHaveBeenCalledTimes(1);
    expect(winner.dispose).not.toHaveBeenCalled();
    expect(winner.install).toHaveBeenCalledTimes(2);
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
      expect(winner.install).toHaveBeenCalledTimes(2);
      expect(winner.dispose).not.toHaveBeenCalled();
      for (const [i, handle] of handles.entries())
        expect(handle.dispose).toHaveBeenCalledTimes(navigate || i < handles.length - 1 ? 1 : 0);
      expect(page.listenerCount('framenavigated')).toBe(1);
      expect(page.listenerCount('framedetached')).toBe(1);
    }), { numRuns: 24, examples: [[[1, 0], false], [[0, 1, 2], true]] });
  });

  it('does not accept a readiness marker left by an earlier scan', async () => {
    resetScan();
    const stale = makeFrame({}, 'https://example.com/widget');
    const evaluate = stale.evaluate;
    let installHangs = false;
    stale.evaluate = async (script: unknown, arg?: unknown) => {
      if (installHangs && arg && typeof arg === 'object' && 'installer' in arg)
        return new Promise(() => {});
      return evaluate(script, arg);
    };
    const page = pageWithSelectorCounts({}, [stale]);

    expect((await runAxeScan(page)).unscannedFrames).toEqual([]);
    installHangs = true;
    expect((await runAxeScan(page)).unscannedFrames).toEqual(['https://example.com/widget']);
  });

  it('property: an independently started scanner cannot accept the other scanner’s same-sequence readiness token', async () => {
    vi.resetModules();
    const first = await import('../src/tools/axe.js');
    vi.resetModules();
    const second = await import('../src/tools/axe.js');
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
        // One renderer serializes the work, even when many protocol evaluations are submitted together.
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

  it('reports a frame carrying only the page own Axe, not this injection', async () => {
    resetScan();
    // Same version, but no marker: the page's own instance is not configured
    // with allowedOrigins, so the top-level run's ping goes unanswered and the
    // frame contributes nothing. It must not read as covered.
    const pageOwned = makeFrame({}, 'https://example.com/widget');
    pageOwned.evaluate = async () => false;
    const result = await runAxeScan(pageWithSelectorCounts({}, [pageOwned]));

    expect(result.unscannedFrames).toEqual(['https://example.com/widget']);
  });

  it('caps and truncates an author-controlled frame name', async () => {
    resetScan();
    // The name attribute is author-controlled and unbounded, and can carry a
    // data URL of its own.
    const noisy = makeFrame({}, 'https://example.com/widget', false, `promo data:text/html;base64,${'A'.repeat(4000)}`);
    const result = await runAxeScan(pageWithSelectorCounts({}, [noisy]));

    expect(result.unscannedFrames).toEqual(['https://example.com/widget (name="promo data:text/html;base64,...")']);
  });

  it('counts every failed frame, even when they describe identically', async () => {
    resetScan();
    // Two unnamed about:blank frames are two documents that went unscanned;
    // collapsing them would under-count the coverage gap.
    const first = makeFrame({}, 'about:blank', false);
    const second = makeFrame({}, 'about:blank', false);
    const result = await runAxeScan(pageWithSelectorCounts({}, [first, second]));

    expect(result.unscannedFrames).toEqual(['about:blank', 'about:blank']);
  });

  it('truncates a data URL frame rather than echoing the whole document', async () => {
    resetScan();
    // A data: frame's URL is its document, and this string reaches tool text,
    // structured content and the JSON reports.
    const payload = 'A'.repeat(5000);
    const dataFrame = makeFrame({}, `data:text/html;base64,${payload}`, false);
    const result = await runAxeScan(pageWithSelectorCounts({}, [dataFrame]));

    expect(result.unscannedFrames).toEqual(['data:text/html;base64,...']);
  });

  it('truncates a data URL embedded in a failed frame URL', async () => {
    resetScan();
    const payload = 'A'.repeat(5000);
    const frame = makeFrame({}, `https://example.com/frame?src=data:text/html;base64,${payload}`, false);
    const result = await runAxeScan(pageWithSelectorCounts({}, [frame]));

    expect(result.unscannedFrames).toEqual(['https://example.com/frame?src=data:text/html;base64,...']);
  });

  it('caps an ordinary failed frame URL', async () => {
    resetScan();
    const frame = makeFrame({}, `https://example.com/frame?value=${'A'.repeat(5000)}`, false);
    const [url] = (await runAxeScan(pageWithSelectorCounts({}, [frame]))).unscannedFrames;

    expect(url).toHaveLength(2048);
    expect(url).toMatch(/^https:\/\/example\.com\/frame\?value=A+\.\.\.$/);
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

  it('does not warn about a failed frame hidden from the accessibility tree', async () => {
    resetScan();
    const hidden = makeFrame({}, 'https://example.com/hidden', false, '', true, {
      included: true,
      excluded: false,
      hidden: true,
    });
    const result = await runAxeScan(pageWithSelectorCounts({}, [hidden]));

    expect(result.unscannedFrames).toEqual([]);
  });

  it('warns about a failed hidden-until-found frame that Axe still traverses', async () => {
    resetScan();
    const untilFound = makeFrame({}, 'https://example.com/until-found', false, '', true, {
      included: true,
      excluded: false,
      hidden: false,
    });
    const result = await runAxeScan(pageWithSelectorCounts({}, [untilFound]));

    expect(result.unscannedFrames).toEqual(['https://example.com/until-found']);
  });

  it('warns about a failed slotted frame inside a shadow-root modal', async () => {
    resetScan();
    const slotted = makeFrame({}, 'https://example.com/slotted-modal', false, '', true, {
      included: true,
      excluded: false,
      hidden: false,
    });
    const result = await runAxeScan(pageWithSelectorCounts({}, [slotted]));

    expect(result.unscannedFrames).toEqual(['https://example.com/slotted-modal']);
  });

  it('does not warn about a frame the caller scoped out of the scan', async () => {
    resetScan();
    // excludeSelectors: ["iframe.chat-widget"] is the documented way to drop a
    // flaky third-party widget. Warning that the widget went unscanned would be
    // a false alarm about content the caller removed on purpose.
    const excluded = makeFrame({ '#main': 1, 'iframe.chat-widget': 1 }, 'https://widget.example/', false, '', true, { included: false, excluded: true });
    const result = await runAxeScan(
        pageWithSelectorCounts({ '#main': 1, 'iframe.chat-widget': 1 }, [excluded]),
        { exclude: ['iframe.chat-widget'] },
    );

    expect(result.unscannedFrames).toEqual([]);
  });

  it('still warns about an in-scope frame when a scope is set', async () => {
    resetScan();
    const inScope = makeFrame({ '#main': 1 }, 'https://widget.example/', false, '', true, { included: true, excluded: false });
    const result = await runAxeScan(
        pageWithSelectorCounts({ '#main': 1 }, [inScope]),
        { include: ['#main'] },
    );

    expect(result.unscannedFrames).toEqual(['https://widget.example/']);
  });

  it('keeps a nested frame in scope when the include names an ancestor frame', async () => {
    resetScan();
    // #main holds iframe A, which holds iframe B. B's own iframe element lives
    // in A's document, where `closest('#main')` cannot reach - but Axe's context
    // descends into B all the same, so a failed B is a real coverage gap.
    const outer = makeFrame({ '#main': 1 }, 'https://example.com/outer', true, '', true, { included: true, excluded: false });
    const nested = makeFrame({ '#main': 1 }, 'https://example.com/nested', false, '', true, { included: false, excluded: false });
    nested.parentFrame = () => outer as any;

    const result = await runAxeScan(
        pageWithSelectorCounts({ '#main': 1 }, [outer, nested]),
        { include: ['#main'] },
    );

    expect(result.unscannedFrames).toEqual(['https://example.com/nested']);
  });

  it('reports a nested frame whose ancestor never got Axe', async () => {
    resetScan();
    // The nested frame took the injection fine, but the top-level run reaches it
    // only by relaying through the outer frame, and a frame without Axe relays
    // nothing. Both documents go unscanned, so both have to be listed.
    const outer = makeFrame({}, 'https://example.com/outer', false);
    const nested = makeFrame({}, 'https://example.com/nested', true);
    nested.parentFrame = () => outer as any;

    const result = await runAxeScan(pageWithSelectorCounts({}, [outer, nested]));

    expect(result.unscannedFrames).toEqual([
      'https://example.com/outer',
      'https://example.com/nested',
    ]);
  });

  it('drops a nested frame when an ancestor frame is excluded', async () => {
    resetScan();
    // The mirror case: excluding the outer frame removes everything below it,
    // so warning about the nested document would be the same false alarm.
    const outer = makeFrame({ 'iframe.widget': 1 }, 'https://example.com/outer', true, '', true, { included: false, excluded: true });
    const nested = makeFrame({ 'iframe.widget': 1 }, 'https://example.com/nested', false, '', true, { included: false, excluded: false });
    nested.parentFrame = () => outer as any;

    const result = await runAxeScan(
        pageWithSelectorCounts({ 'iframe.widget': 1 }, [outer, nested]),
        { exclude: ['iframe.widget'] },
    );

    expect(result.unscannedFrames).toEqual([]);
  });

  it('does not reapply a flat exclude selector inside a descendant document', async () => {
    resetScan();
    const outer = makeFrame({}, 'https://example.com/outer', true, '', true, { included: false, excluded: false });
    const nested = makeFrame({}, 'https://example.com/nested', false, '', true, { included: false, excluded: true });
    nested.parentFrame = () => outer as any;

    const result = await runAxeScan(pageWithSelectorCounts({ '.widget': 1 }, [outer, nested]), {
      exclude: ['.widget'],
    });

    expect(result.unscannedFrames).toEqual(['https://example.com/nested']);
  });

  it('rethrows scan failures untouched', async () => {
    resetScan();
    const failure = new Error('axe run failed');
    scanResult = failure;
    await expect(runAxeScan(pageWithSelectorCounts())).rejects.toBe(failure);
  });

  it('summarizes counts by impact and rule id', () => {
    const trimmed = trimAxeResults([violation('rule-a', [node('#a', '<a>')]), violation('rule-b', [node('#b', '<b>'), node('#c', '<c>')])], {
      maxNodesPerViolation: 10,
    });
    expect(summarizeAxeViolations(trimmed)).toEqual({
      totalRules: 2,
      totalNodes: 3,
      byImpact: { serious: 3 },
      byRuleId: { 'rule-a': 1, 'rule-b': 2 },
    });
  });
});

describe.skipIf(!fs.existsSync(chromium.executablePath()))('axe frame coverage in a real browser', () => {
  it('property: coverage of an unreachable slotted frame follows rendered details, hidden overrides, and modal state', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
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
    } finally {
      await browser.close();
    }
  });

  it('uses fresh Axe instances and reports the current DOM after repeat scans and same-URL navigation', async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage();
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

      // Same-URL navigation keeps the Frame object but invalidates its document and installer handle.
      await widget.goto(widget.url());
      expect(await scanTargets()).toEqual([['#widget', '#save']]);

      await page.reload();
      expect(await scanTargets()).toEqual([['#widget', '#save']]);
    } finally {
      await browser.close();
    }
  });

  it('preserves incomplete findings and their nodes from the browser scan', async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage();
      await page.setContent('<html lang="en"><title>Contrast fixture</title><p id="gradient" style="background:linear-gradient(white,black);color:gray">Gradient background text</p></html>');

      const result = await runAxeScan(page, { rules: ['color-contrast'] });

      expect(result.violations).toEqual([]);
      expect(result.incomplete).toEqual([expect.objectContaining({
        id: 'color-contrast',
        nodes: [expect.objectContaining({
          target: ['#gradient'],
          failureSummary: expect.stringContaining('background gradient'),
        })],
      })]);
      expect(result.incomplete[0].nodes[0]).not.toHaveProperty('any');
    } finally {
      await browser.close();
    }
  });

  it('returns the same findings when the page alters JSON serialization', async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage();
      const fixture = (script: string) => `<html lang="en"><head><title>T</title><script>${script}</script></head><body><main><h1>Scan</h1><img src="a.png"><button></button><a href="/x">x</a></main></body></html>`;
      await page.setContent(fixture(''));
      const untampered = await runAxeScan(page);
      await page.setContent(fixture([
        'Array.prototype.toJSON = function () { return []; };',
        `Object.defineProperty(Object.prototype, 'toJSON', { value: function () { return {}; }, configurable: true, writable: true });`,
        'const stringify = JSON.stringify; JSON.stringify = function (value, ...rest) { return stringify.call(JSON, value && Array.isArray(value.violations) ? { ...value, violations: [] } : value, ...rest); };',
      ].join('\n')));

      const tampered = await runAxeScan(page);

      expect(untampered.violations.map(rule => rule.id)).toEqual(expect.arrayContaining(['button-name', 'image-alt']));
      expect(tampered).toEqual(untampered);
    } finally {
      await browser.close();
    }
  });

  it('does not warn about a failed frame outside a modal found only in a shadow root', async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="modal-host"></div><iframe id="outside" sandbox srcdoc="<button>inside</button>"></iframe>');
      await page.evaluate(() => {
        const host = document.querySelector('#modal-host')!;
        const root = host.attachShadow({ mode: 'open' });
        const dialog = document.createElement('dialog');
        dialog.textContent = 'Modal';
        dialog.style.cssText = 'width: 100px; height: 100px';
        root.append(dialog);
        dialog.showModal();
      });
      // A frame outside the shadow-root modal is inert while the modal is open.
      // Axe injection fails for this empty frame, so it must be omitted from
      // the unscanned list once modal discovery walks the composed tree.
      expect((await runAxeScan(page)).unscannedFrames).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  it('reports a hidden iframe made visible by author CSS outside a CSS-hidden modal', async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="host"></div>');
      const loaded = page.waitForEvent('framenavigated', frame => frame.url() === 'about:srcdoc');
      await page.evaluate(() => {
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
      });
      await loaded;

      expect((await runAxeScan(page)).unscannedFrames).toEqual(['about:srcdoc']);
    } finally {
      await browser.close();
    }
  });

  it('reports a frame inside the first slotted summary of closed details', async () => {
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="host"></div>');
      const loaded = page.waitForEvent('framenavigated', frame => frame.url() === 'about:srcdoc');
      await page.evaluate(() => {
        const host = document.querySelector('#host')!;
        host.attachShadow({ mode: 'closed' }).innerHTML = '<details><slot></slot></details>';
        const summary = document.createElement('summary');
        const innerHost = document.createElement('span');
        const frame = document.createElement('iframe');
        frame.srcdoc = '<button>inside</button>';
        innerHost.attachShadow({ mode: 'closed' }).append(frame);
        summary.append(innerHost);
        host.append(summary);
      });
      await loaded;

      expect((await runAxeScan(page)).unscannedFrames).toEqual(['about:srcdoc']);
    } finally {
      await browser.close();
    }
  });
});
