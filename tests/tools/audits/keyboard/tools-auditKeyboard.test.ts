import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { runKeyboardFocusAudit, type FocusPoint, type KeyboardAuditOptions } from '@/tools/audits/auditKeyboard';
import { focusPointFactory } from '@tests/tools/audits/keyboard/focusPoint';

const focusPoint = focusPointFactory(50);

const baseOptions: KeyboardAuditOptions = {
  maxTabs: 1,
  includeShiftTab: false,
  stopOnCycle: false,
  cycleWindow: 4,
  checkSkipLink: false,
  skipLinkMaxTabs: 3,
  activateSkipLink: false,
  checkFocusTrap: false,
  checkFocusVisibility: false,
  checkFocusJumps: false,
  checkTargetSize: true,
  checkFocusObscured: true,
  jumpScrollThresholdPx: 800,
  screenshotOnIssue: false,
  maxIssueScreenshots: 3,
};

type KeyboardDriver = Parameters<typeof runKeyboardFocusAudit>[1];
type FocusObservation = Awaited<ReturnType<KeyboardDriver['getActiveElementInfo']>>;

function auditSequence(sequence: FocusObservation[], options: Partial<KeyboardAuditOptions>, driver: Partial<KeyboardDriver> = {}) {
  let index = 0;
  return runKeyboardFocusAudit({ ...baseOptions, ...options }, {
    pressKey: async () => {},
    getActiveElementInfo: async () => sequence[index++],
    onStep: async () => {},
    getCurrentUrl: async () => 'https://keyboard.test/',
    activateSkipLink: async () => false,
    restorePage: async () => {},
    captureScreenshot: async label => label,
    ...driver,
  });
}

function auditSingleStop(point: FocusObservation, options: Partial<KeyboardAuditOptions> = {}) {
  return auditSequence([focusPoint({ tagName: 'BODY' }), point], options);
}

describe('runKeyboardFocusAudit', () => {
  it('property: identical labels are not a trap until focus identity repeats in the same direction', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 10 }), fc.boolean(), fc.boolean(), async (count, reverse, stuck) => {
      const points = Array.from({ length: count }, (_, i) =>
        focusPoint({ focusIdentity: String(i + 1), role: 'button', tagName: 'BUTTON', name: 'Save' }));
      points.push({ ...points[stuck ? count - 1 : 0], name: 'Saved' });
      points.unshift(focusPoint({ tagName: 'BODY' }));
      const result = await auditSequence(points, {
        maxTabs: count + 1, cycleWindow: count + 1, includeShiftTab: reverse, checkFocusTrap: true,
      });
      expect(result.stops).toHaveLength(count + 1);
      expect(result.focusTrap.step).toBe(!reverse || stuck ? count + 1 : null);
    }), { examples: [[2, true, false], [3, false, true], [2, false, false]] });
  });

  it('property: only a document fallback is exempt from focus-indicator checks; neither root is exempt from jumps', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('HTML', 'BODY', 'svg'), fc.boolean(), fc.boolean(), fc.boolean(),
        fc.integer({ min: -1000, max: 1000 }), async (tagName, fallback, ring, inViewport, scrollY) => {
          const point = { ...focusPoint({ tagName, hasVisibleIndicator: ring, inViewport, scrollY }), documentFallback: fallback };
          const result = await auditSingleStop(point, { checkFocusVisibility: true, checkFocusJumps: true });
          expect(result.focusVisibilityIssues).toHaveLength(!fallback && !ring ? 1 : 0);
          expect(result.focusJumpIssues).toHaveLength(!inViewport || Math.abs(scrollY) > 800 ? 1 : 0);
          expect(result.stops[0]).not.toHaveProperty('documentFallback');
        }), { examples: [['BODY', true, false, false, 800], ['HTML', false, false, true, -801]] });
  });

  it('property: implicit skip links restore only changed documents, not same-document URL edits', async () => {
    const source = 'https://keyboard.test/start#prior';
    const target = fc.constantFrom(source, 'https://keyboard.test/rewritten#main', 'https://keyboard.test/next#prior', 'bad url');
    await fc.assert(fc.asyncProperty(target, fc.boolean(), fc.constantFrom('a', 'link', null), async (after, navigated, role) => {
      const points = [focusPoint({ tagName: 'BODY' }),
        focusPoint({ tagName: 'A', role, name: 'Skip to main content', href: after }), focusPoint({ tagName: 'MAIN' })];
      const restorePage = vi.fn(async () => {});
      const result = await auditSequence(points, { checkSkipLink: true, activateSkipLink: true }, {
        getCurrentUrl: vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(after),
        activateSkipLink: async () => navigated, restorePage,
      });
      const parsed = URL.parse(after);
      expect(result.skipLink.activation).toMatchObject({
        navigationOccurred: navigated, hashChanged: !!parsed && parsed.hash !== '#prior',
      });
      expect(restorePage.mock.calls).toEqual(navigated && after !== source ? [[source]] : []);
    }), { examples: [['https://keyboard.test/rewritten#main', false, 'a'], ['bad url', false, null], [source, true, 'link']] });
  });

  it('detects skip links, focus cycles, visibility issues, and scroll jumps', async () => {
    const result = await auditSequence([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'link', name: 'Skip to content', text: 'Skip to content', tagName: 'A', href: '#main' }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu', hasVisibleIndicator: false }),
      focusPoint({ role: 'button', name: 'Search', tagName: 'BUTTON', id: 'search', scrollY: 1200 }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu', hasVisibleIndicator: false, scrollY: 1200 }),
    ], {
      maxTabs: 10, stopOnCycle: true, checkSkipLink: true, checkFocusTrap: true,
      checkFocusVisibility: true, checkFocusJumps: true, checkTargetSize: false, checkFocusObscured: false,
    });

    expect(result.skipLink).toMatchObject({ found: true, step: 1 });
    expect(result.focusTrap).toMatchObject({ detected: true, step: 4 });
    expect(result.focusVisibilityIssues.map(stop => stop.step)).toEqual([2, 4]);
    expect(result.focusJumpIssues.map(stop => stop.step)).toEqual([3]);
  });

  it('continues past a focus trap with stopOnCycle=false, keeps HTML fallback jump issue, and handles unparseable skip-link URLs', async () => {
    const htmlFallback = await auditSingleStop({ ...focusPoint({ tagName: 'HTML', hasVisibleIndicator: false, inViewport: false }), documentFallback: true }, { checkFocusVisibility: true, checkFocusJumps: true });
    expect(htmlFallback.stops[0].issues).toEqual(['focus-jump-or-not-visible']);

    const jumpSteps = async (point: Partial<FocusPoint>) =>
      (await auditSingleStop(focusPoint(point), { checkFocusJumps: true })).focusJumpIssues.map(stop => stop.step);
    expect([await jumpSteps({ scrollY: 800 }), await jumpSteps({ scrollY: 801 }), await jumpSteps({ inViewport: false }), await jumpSteps({ boundingBox: null })])
        .toEqual([[], [1], [1], [1]]);

    const trap = await auditSequence([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu' }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu' }),
      focusPoint({ role: 'button', name: 'Search', tagName: 'BUTTON', id: 'search' }),
    ], { maxTabs: 3, checkFocusTrap: true, checkTargetSize: false, checkFocusObscured: false });
    expect(trap.stops.map(stop => stop.id)).toEqual(['menu', 'menu', 'search']);
    expect(trap.stops.filter(stop => stop.issues.includes('possible-focus-trap')).map(s => s.step)).toEqual([2]);

    const skipUnparseable = await auditSequence([
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'link', name: 'Skip to content', text: 'Skip to content', tagName: 'A', href: '#main' }),
      focusPoint({ role: 'main', tagName: 'MAIN' }),
    ], { stopOnCycle: true, checkSkipLink: true, activateSkipLink: true, checkTargetSize: false, checkFocusObscured: false }, {
      getCurrentUrl: vi.fn().mockResolvedValueOnce('not-a-url').mockResolvedValueOnce('still-not-a-url'),
    });
    expect(skipUnparseable.skipLink.activation).toMatchObject({ attempted: true, hashChanged: false });
  });

  it.each(['BODY', 'html'])('reports a %s that keeps the focus, but not one that a wraparound passes', async tagName => {
    const root = focusPoint({ role: 'document', tagName });
    const away = { ...root, documentFallback: true };
    const trapStep = async (sequence: FocusObservation[]) =>
      (await auditSequence(sequence, { maxTabs: sequence.length - 1, cycleWindow: 4, checkFocusTrap: true })).focusTrap.step;
    expect(await trapStep([away, root, root, root])).toBe(3);
    expect(await trapStep([away, root, away, root, root, away, root, root, away])).toBeNull();
    expect(await trapStep([away, away, away])).toBeNull();
  });

  it('alternates Tab/Shift+Tab and caps issue screenshots', async () => {
    const pressKey = vi.fn<KeyboardDriver['pressKey']>(async () => undefined);
    const buttons = (n: number, extra: Partial<FocusPoint> = {}) => [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      ...Array.from({ length: n }, (_, i) => focusPoint({ role: 'button', name: `Button ${i}`, tagName: 'BUTTON', id: `btn-${i}`, ...extra })),
    ];

    await auditSequence(buttons(4), { maxTabs: 4, includeShiftTab: true, checkTargetSize: false, checkFocusObscured: false }, { pressKey });
    expect(pressKey.mock.calls.map(call => call[0])).toEqual(['Tab', 'Shift+Tab', 'Tab', 'Shift+Tab']);

    const captureScreenshot = vi.fn(async (label: string) => `/tmp/${label}.png`);
    const capped = await auditSequence(buttons(3, { hasVisibleIndicator: false, inViewport: false, boundingBox: null }), {
      maxTabs: 3, stopOnCycle: true, cycleWindow: 3, checkFocusTrap: true, checkFocusVisibility: true, checkFocusJumps: true,
      checkTargetSize: false, checkFocusObscured: false, jumpScrollThresholdPx: 10, screenshotOnIssue: true, maxIssueScreenshots: 2,
    }, { captureScreenshot });
    expect(captureScreenshot).toHaveBeenCalledTimes(2);
    expect(capped.screenshots).toHaveLength(2);
  });

  it.each<{
    name: string;
    point: Partial<FocusPoint>;
    options?: Partial<KeyboardAuditOptions>;
    targetIssues?: number[];
    inconclusive?: number[];
    obscured?: number[];
    stopIssues?: string[];
  }>([
    { name: '24x24 boundary target', point: { role: 'button', tagName: 'BUTTON', name: 'Exactly', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 24, height: 24 } }, inconclusive: [] },
    { name: 'undersized but clear target', point: { role: 'link', tagName: 'A', name: 'Tiny', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 23, height: 23 }, targetSpacing: 'clear' }, inconclusive: [] },
    { name: 'undersized crowded target', point: { role: 'link', tagName: 'A', name: 'Tiny', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'crowded', neighborTargets: [{ x: 20, y: 0, width: 16, height: 16 }] }, targetIssues: [1], inconclusive: [], stopIssues: ['target-size-below-minimum'] },
    { name: 'truncated spacing search is inconclusive', point: { role: 'link', tagName: 'A', name: 'Crowded page', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'inconclusive' }, inconclusive: [1], stopIssues: [] },
    { name: 'inconclusive ignored when checkTargetSize=false', point: { role: 'link', tagName: 'A', name: 'Crowded page', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'inconclusive' }, options: { checkTargetSize: false }, inconclusive: [] },
    { name: 'crowded small descendant targetBox on roomy control', point: { role: 'button', tagName: 'BUTTON', name: 'Icon', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 40, height: 40 }, targetBox: { x: 0, y: 0, width: 10, height: 10 }, targetSpacing: 'crowded', neighborTargets: [{ x: 10, y: 0, width: 16, height: 16 }] }, targetIssues: [1] },
    { name: 'roomy descendant targetBox on small control', point: { role: 'button', tagName: 'BUTTON', name: 'Icon', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetBox: { x: 0, y: 0, width: 30, height: 30 } }, inconclusive: [] },
    { name: 'unmeasured descendant region is inconclusive even on roomy box', point: { role: 'button', tagName: 'BUTTON', name: 'Icon', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 40, height: 40 }, targetBox: null, targetSpacing: 'inconclusive' }, inconclusive: [1] },
    { name: 'inline target exempt from target size', point: { role: 'link', tagName: 'A', name: 'terms', isPointerTarget: true, inlineTarget: true, boundingBox: { x: 0, y: 0, width: 40, height: 18 }, targetSpacing: 'crowded', neighborTargets: [{ x: 44, y: 0, width: 40, height: 18 }] } },
    { name: 'non-pointer document root exempt from target size', point: { role: 'document', tagName: 'BODY', boundingBox: { x: 0, y: 0, width: 10, height: 10 } } },
    { name: 'crowded pointer target ignored when checkTargetSize=false', point: { role: 'button', tagName: 'BUTTON', isPointerTarget: true, boundingBox: { x: 0, y: 0, width: 10, height: 10 }, targetSpacing: 'crowded', neighborTargets: [{ x: 12, y: 0, width: 10, height: 10 }] }, options: { checkTargetSize: false }, inconclusive: [], stopIssues: [] },
    { name: 'fully obscured focus target', point: { role: 'link', tagName: 'A', name: 'Behind footer', isPointerTarget: true, obstruction: { sampled: 5, blocked: 5, blockedBy: 'div#sticky-footer' } }, obscured: [1], stopIssues: ['focus-entirely-obscured'] },
    { name: 'partially obscured focus target passes', point: { role: 'link', tagName: 'A', name: 'Half covered', isPointerTarget: true, obstruction: { sampled: 5, blocked: 4, blockedBy: 'div#sticky-footer' } } },
    { name: 'fully obscured non-pointer focusable region flagged for SC 2.4.11', point: { role: 'div', tagName: 'DIV', name: 'Editable region', isPointerTarget: false, obstruction: { sampled: 5, blocked: 5, blockedBy: 'div#panel' } }, obscured: [1] },
    { name: 'transparent overlay (0 blocked) passes', point: { role: 'button', tagName: 'BUTTON', name: 'Covered control', isPointerTarget: true, obstruction: { sampled: 5, blocked: 0, blockedBy: null } } },
    { name: 'unmeasured obstruction passes', point: { role: 'button', tagName: 'BUTTON', isPointerTarget: true } },
    { name: 'fully obscured ignored when checkFocusObscured=false', point: { role: 'button', tagName: 'BUTTON', isPointerTarget: true, obstruction: { sampled: 5, blocked: 5, blockedBy: 'div' } }, options: { checkFocusObscured: false } },
  ])('classifies WCAG 2.2 stop: $name', async ({ point, options, targetIssues = [], inconclusive, obscured = [], stopIssues }) => {
    const result = await auditSingleStop(focusPoint(point), options);
    expect(result.targetSizeIssues.map(s => s.step)).toEqual(targetIssues);
    if (inconclusive !== undefined)
      expect(result.targetSizeInconclusive.map(s => s.step)).toEqual(inconclusive);
    expect(result.focusObscuredIssues.map(s => s.step)).toEqual(obscured);
    if (stopIssues !== undefined)
      expect(result.stops[0]?.issues).toEqual(stopIssues);
  });
});
