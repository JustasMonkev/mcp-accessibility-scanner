import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { runKeyboardFocusAudit, type FocusPoint, type KeyboardAuditOptions } from '../src/tools/auditKeyboard.js';

function focusPoint(overrides: Partial<FocusPoint>): FocusPoint {
  return {
    role: null,
    name: null,
    tagName: 'DIV',
    id: null,
    href: null,
    text: null,
    boundingBox: { x: 0, y: 0, width: 50, height: 20 },
    inViewport: true,
    hasVisibleIndicator: true,
    isPointerTarget: false,
    inlineTarget: false,
    neighborTargets: [],
    targetSpacing: null,
    obstruction: null,
    scrollX: 0,
    scrollY: 0,
    ...overrides,
  };
}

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

function auditSingleStop(point: FocusPoint, options: Partial<KeyboardAuditOptions> = {}) {
  const sequence = [focusPoint({ tagName: 'BODY' }), point];
  let index = 0;
  return runKeyboardFocusAudit({ ...baseOptions, ...options }, {
    pressKey: vi.fn(async () => undefined),
    getActiveElementInfo: vi.fn(async () => sequence[index++]),
  });
}

describe('runKeyboardFocusAudit', () => {
  it('property: identical labels are not a trap until focus identity repeats in the same direction', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 10 }), fc.boolean(), fc.boolean(), async (count, reverse, stuck) => {
      const points = Array.from({ length: count }, (_, i) =>
        focusPoint({ focusIdentity: String(i + 1), role: 'button', tagName: 'BUTTON', name: 'Save' }));
      // When the page consumes Tab, a focus-preserving re-render can change the label.
      points.push({ ...points[stuck ? count - 1 : 0], name: 'Saved' });
      points.unshift(focusPoint({ tagName: 'BODY' }));
      let next = 0;
      const result = await runKeyboardFocusAudit({
        ...baseOptions, maxTabs: count + 1, cycleWindow: count + 1, includeShiftTab: reverse, checkFocusTrap: true,
      }, { pressKey: async () => {}, getActiveElementInfo: async () => points[next++] });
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

  it('detects skip links, focus cycles, visibility issues, and scroll jumps', async () => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'link', name: 'Skip to content', text: 'Skip to content', tagName: 'A', href: '#main' }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu', hasVisibleIndicator: false }),
      focusPoint({ role: 'button', name: 'Search', tagName: 'BUTTON', id: 'search', scrollY: 1200 }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu', hasVisibleIndicator: false, scrollY: 1200 }),
    ];

    let index = 0;
    const result = await runKeyboardFocusAudit({
      maxTabs: 10,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 4,
      checkSkipLink: true,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: true,
      checkFocusVisibility: true,
      checkFocusJumps: true,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
    });

    expect(result.skipLink.found).toBe(true);
    expect(result.skipLink.step).toBe(1);
    expect(result.focusTrap.detected).toBe(true);
    expect(result.focusTrap.step).toBe(4);
    expect(result.focusVisibilityIssues.map(stop => stop.step)).toEqual([2, 4]);
    expect(result.focusJumpIssues.map(stop => stop.step)).toEqual([3]);
  });

  it.each(['BODY', 'HTML'])('keeps a document fallback on %s in the report and checks it for jumps', async tagName => {
    const point = { ...focusPoint({ tagName, hasVisibleIndicator: false, inViewport: false }), documentFallback: true };
    const result = await auditSingleStop(point, { checkFocusVisibility: true, checkFocusJumps: true });

    expect(result.stops).toHaveLength(1);
    expect(result.stops[0].issues).toEqual(['focus-jump-or-not-visible']);
    expect(result.stops[0]).not.toHaveProperty('documentFallback');
    expect(result.focusVisibilityIssues).toEqual([]);
  });

  it('flags focus jumps past the scroll threshold and stops outside the viewport', async () => {
    const jumpSteps = async (point: Partial<FocusPoint>) =>
      (await auditSingleStop(focusPoint(point), { checkFocusJumps: true })).focusJumpIssues.map(stop => stop.step);

    expect(await jumpSteps({ scrollY: 800 })).toEqual([]);
    expect(await jumpSteps({ scrollY: 801 })).toEqual([1]);
    expect(await jumpSteps({ inViewport: false })).toEqual([1]);
    expect(await jumpSteps({ boundingBox: null })).toEqual([1]);
  });

  it('records a focus trap stop only once when stopOnCycle is false', async () => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu' }),
      focusPoint({ role: 'button', name: 'Menu', tagName: 'BUTTON', id: 'menu' }),
    ];

    let index = 0;
    const result = await runKeyboardFocusAudit({
      maxTabs: 2,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 4,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: true,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
    });

    expect(result.stops).toHaveLength(2);
    const focusTrapStops = result.stops.filter(stop => stop.issues.includes('possible-focus-trap'));
    expect(focusTrapStops).toHaveLength(1);
    expect(focusTrapStops[0]?.step).toBe(2);
  });

  it('does not throw when skip-link URL values are not parseable URLs', async () => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'link', name: 'Skip to content', text: 'Skip to content', tagName: 'A', href: '#main' }),
      focusPoint({ role: 'main', tagName: 'MAIN' }),
    ];

    let index = 0;
    const getCurrentUrl = vi.fn()
        .mockResolvedValueOnce('not-a-url')
        .mockResolvedValueOnce('still-not-a-url');

    const result = await runKeyboardFocusAudit({
      maxTabs: 1,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 4,
      checkSkipLink: true,
      skipLinkMaxTabs: 3,
      activateSkipLink: true,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
      getCurrentUrl,
    });

    expect(result.skipLink.activation?.attempted).toBe(true);
    expect(result.skipLink.activation?.hashChanged).toBe(false);
  });

  it('property: implicit skip links restore only changed documents, not same-document URL edits', async () => {
    const source = 'https://keyboard.test/start#prior';
    const target = fc.constantFrom(source, 'https://keyboard.test/rewritten#main', 'https://keyboard.test/next#prior', 'bad url');
    await fc.assert(fc.asyncProperty(target, fc.boolean(), fc.constantFrom('a', 'link', null), async (after, navigated, role) => {
      const points = [focusPoint({ tagName: 'BODY' }),
        focusPoint({ tagName: 'A', role, name: 'Skip to main content', href: after }), focusPoint({ tagName: 'MAIN' })];
      let index = 0;
      const restorePage = vi.fn(async () => {});
      const result = await runKeyboardFocusAudit({ ...baseOptions, checkSkipLink: true, activateSkipLink: true }, {
        getActiveElementInfo: async () => points[index++], pressKey: async () => {},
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

  it('detects skip links for anchors with implicit role metadata', async () => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'a', name: 'Skip to main content', text: 'Skip to main content', tagName: 'A', href: 'https://example.com/#main-content' }),
    ];

    let index = 0;
    const result = await runKeyboardFocusAudit({
      maxTabs: 1,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 4,
      checkSkipLink: true,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
    });

    expect(result.skipLink.found).toBe(true);
    expect(result.skipLink.step).toBe(1);
  });

  it('alternates Tab and Shift+Tab when includeShiftTab is enabled', async () => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'One', tagName: 'BUTTON', id: 'one' }),
      focusPoint({ role: 'button', name: 'Two', tagName: 'BUTTON', id: 'two' }),
      focusPoint({ role: 'button', name: 'Three', tagName: 'BUTTON', id: 'three' }),
      focusPoint({ role: 'button', name: 'Four', tagName: 'BUTTON', id: 'four' }),
      focusPoint({ role: 'button', name: 'Five', tagName: 'BUTTON', id: 'five' }),
      focusPoint({ role: 'button', name: 'Six', tagName: 'BUTTON', id: 'six' }),
      focusPoint({ role: 'button', name: 'Seven', tagName: 'BUTTON', id: 'seven' }),
    ];

    let index = 0;
    const pressKey = vi.fn(async () => undefined);
    await runKeyboardFocusAudit({
      maxTabs: 4,
      includeShiftTab: true,
      stopOnCycle: false,
      cycleWindow: 4,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey,
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
    });

    expect(pressKey.mock.calls.map(call => call[0])).toEqual(['Tab', 'Shift+Tab', 'Tab', 'Shift+Tab']);
  });

  it.each([
    'https://example.com/#main',
    'https://example.com/rewritten?view=main#main',
  ])('does not infer document navigation from a URL change to %s', async urlAfter => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'link', name: 'Skip to content', text: 'Skip to content', tagName: 'A', href: 'https://example.com/#main' }),
      focusPoint({ role: 'main', name: 'Main content', tagName: 'MAIN', id: 'main', scrollY: 500 }),
    ];

    let index = 0;
    const restorePage = vi.fn(async () => undefined);
    const getCurrentUrl = vi.fn()
        .mockResolvedValueOnce('https://example.com/')
        .mockResolvedValueOnce(urlAfter);

    const result = await runKeyboardFocusAudit({
      maxTabs: 1,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 4,
      checkSkipLink: true,
      skipLinkMaxTabs: 3,
      activateSkipLink: true,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
      getCurrentUrl,
      restorePage,
    });

    expect(result.skipLink.activation?.attempted).toBe(true);
    expect(result.skipLink.activation?.hashChanged).toBe(true);
    expect(result.skipLink.activation?.navigationOccurred).toBe(false);
    expect(restorePage).not.toHaveBeenCalled();
  });

  it.each([
    ['https://example.com/start', 'https://example.com/target'],
    ['https://example.com/start', 'https://example.com/target#main'],
    ['https://example.com/start#skip', 'https://example.com/target'],
    ['https://example.com/start', 'https://other.example/start#main'],
    ['https://example.com/start', 'https://example.com/start?view=main#main'],
  ])('restores the audited page when skip-link activation replaces the document at %s with %s', async (urlBefore, urlAfter) => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'link', name: 'Skip to content', text: 'Skip to content', tagName: 'A', href: urlAfter }),
      focusPoint({ role: 'heading', name: 'Destination', tagName: 'H1' }),
    ];

    let index = 0;
    const restorePage = vi.fn(async () => undefined);
    const getCurrentUrl = vi.fn()
        .mockResolvedValueOnce(urlBefore)
        .mockResolvedValueOnce(urlAfter);
    const activateSkipLink = vi.fn(async () => true);

    const result = await runKeyboardFocusAudit({
      maxTabs: 1,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 4,
      checkSkipLink: true,
      skipLinkMaxTabs: 3,
      activateSkipLink: true,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
      getCurrentUrl,
      activateSkipLink,
      restorePage,
    });

    expect(result.skipLink.activation?.navigationOccurred).toBe(true);
    expect(restorePage).toHaveBeenCalledExactlyOnceWith(urlBefore);
  });

  it('captures screenshots for issues up to maxIssueScreenshots', async () => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'button', name: 'First', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false, inViewport: false, boundingBox: null }),
      focusPoint({ role: 'button', name: 'Second', tagName: 'BUTTON', id: 'two', hasVisibleIndicator: false, inViewport: false, boundingBox: null }),
      focusPoint({ role: 'button', name: 'Third', tagName: 'BUTTON', id: 'three', hasVisibleIndicator: false, inViewport: false, boundingBox: null }),
      focusPoint({ role: 'button', name: 'Fourth', tagName: 'BUTTON', id: 'four', hasVisibleIndicator: false, inViewport: false, boundingBox: null }),
      focusPoint({ role: 'button', name: 'First', tagName: 'BUTTON', id: 'one', hasVisibleIndicator: false, inViewport: false, boundingBox: null }),
    ];

    let index = 0;
    const captureScreenshot = vi.fn(async (label: string) => `/tmp/${label}.png`);
    const result = await runKeyboardFocusAudit({
      maxTabs: 3,
      includeShiftTab: false,
      stopOnCycle: true,
      cycleWindow: 3,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: true,
      checkFocusVisibility: true,
      checkFocusJumps: true,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 10,
      screenshotOnIssue: true,
      maxIssueScreenshots: 2,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
      captureScreenshot,
    });

    expect(captureScreenshot).toHaveBeenCalledTimes(2);
    expect(result.screenshots).toHaveLength(2);
  });

  it('supports long runs up to maxTabs without hanging', async () => {
    const sequence: FocusPoint[] = Array.from({ length: 220 }, (_, index) => {
      return focusPoint({
        role: 'button',
        name: `Button ${index}`,
        tagName: 'BUTTON',
        id: `btn-${index}`,
      });
    });

    let index = 0;
    const result = await runKeyboardFocusAudit({
      maxTabs: 100,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: false,
      checkFocusVisibility: false,
      checkFocusJumps: false,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
    });

    expect(result.stops).toHaveLength(100);
  });

  it('classifies undersized targets from the measured spacing outcome', async () => {
    const boundary = await auditSingleStop(focusPoint({
      role: 'button', tagName: 'BUTTON', name: 'Exactly', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 24, height: 24 },
    }));
    expect(boundary.targetSizeIssues).toHaveLength(0);
    expect(boundary.targetSizeInconclusive).toHaveLength(0);

    const clear = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Tiny', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 23, height: 23 }, targetSpacing: 'clear',
    }));
    expect(clear.targetSizeIssues).toHaveLength(0);
    expect(clear.targetSizeInconclusive).toHaveLength(0);

    const crowded = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Tiny', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'crowded',
      neighborTargets: [{ x: 20, y: 0, width: 16, height: 16 }],
    }));
    expect(crowded.targetSizeIssues.map(stop => stop.step)).toEqual([1]);
    expect(crowded.stops[0]?.issues).toContain('target-size-below-minimum');
    expect(crowded.targetSizeInconclusive).toHaveLength(0);
  });

  it('reports a truncated spacing search as inconclusive, not as a pass or a finding', async () => {
    const truncated = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Crowded page', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'inconclusive',
    }));
    expect(truncated.targetSizeIssues).toHaveLength(0);
    expect(truncated.stops[0]?.issues).toEqual([]);
    expect(truncated.targetSizeInconclusive.map(stop => stop.step)).toEqual([1]);

    const checkOff = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Crowded page', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'inconclusive',
    }), { checkTargetSize: false });
    expect(checkOff.targetSizeInconclusive).toHaveLength(0);
  });

  it('measures a control clicked through its descendants by their region, not its own box', async () => {
    const icon = await auditSingleStop(focusPoint({
      role: 'button', tagName: 'BUTTON', name: 'Icon', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 40, height: 40 }, targetBox: { x: 0, y: 0, width: 10, height: 10 },
      targetSpacing: 'crowded', neighborTargets: [{ x: 10, y: 0, width: 16, height: 16 }],
    }));
    expect(icon.targetSizeIssues.map(stop => stop.step)).toEqual([1]);

    const roomy = await auditSingleStop(focusPoint({
      role: 'button', tagName: 'BUTTON', name: 'Icon', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetBox: { x: 0, y: 0, width: 30, height: 30 },
    }));
    expect(roomy.targetSizeIssues).toHaveLength(0);
    expect(roomy.targetSizeInconclusive).toHaveLength(0);

    // A region the work limit cut short is inconclusive even for a roomy own box.
    const unmeasured = await auditSingleStop(focusPoint({
      role: 'button', tagName: 'BUTTON', name: 'Icon', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 40, height: 40 }, targetBox: null, targetSpacing: 'inconclusive',
    }));
    expect(unmeasured.targetSizeIssues).toHaveLength(0);
    expect(unmeasured.targetSizeInconclusive.map(stop => stop.step)).toEqual([1]);
  });

  it('does not apply target size to inline targets or non-target focus stops', async () => {
    const inline = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'terms', isPointerTarget: true, inlineTarget: true,
      boundingBox: { x: 0, y: 0, width: 40, height: 18 }, targetSpacing: 'crowded',
      neighborTargets: [{ x: 44, y: 0, width: 40, height: 18 }],
    }));
    expect(inline.targetSizeIssues).toHaveLength(0);

    const documentRoot = await auditSingleStop(focusPoint({
      role: 'document', tagName: 'BODY',
      boundingBox: { x: 0, y: 0, width: 10, height: 10 },
    }));
    expect(documentRoot.targetSizeIssues).toHaveLength(0);

    const checkOff = await auditSingleStop(focusPoint({
      role: 'button', tagName: 'BUTTON', isPointerTarget: true,
      boundingBox: { x: 0, y: 0, width: 10, height: 10 },
    }), { checkTargetSize: false });
    expect(checkOff.targetSizeIssues).toHaveLength(0);
  });

  it('flags a fully obscured focus target but not a partially obscured one', async () => {
    const hidden = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Behind footer', isPointerTarget: true,
      obstruction: { sampled: 5, blocked: 5, blockedBy: 'div#sticky-footer' },
    }));
    expect(hidden.focusObscuredIssues.map(stop => stop.step)).toEqual([1]);
    expect(hidden.stops[0]?.issues).toContain('focus-entirely-obscured');

    const partial = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Half covered', isPointerTarget: true,
      obstruction: { sampled: 5, blocked: 4, blockedBy: 'div#sticky-footer' },
    }));
    expect(partial.focusObscuredIssues).toHaveLength(0);
  });

  it('applies SC 2.4.11 to focusable stops that are not pointer targets', async () => {
    // A contenteditable or iframe is measured too; the measurement layer no longer
    // gates obstruction sampling on isPointerTarget.
    const editable = await auditSingleStop(focusPoint({
      role: 'div', tagName: 'DIV', name: 'Editable region', isPointerTarget: false,
      obstruction: { sampled: 5, blocked: 5, blockedBy: 'div#panel' },
    }));
    expect(editable.focusObscuredIssues.map(stop => stop.step)).toEqual([1]);
    expect(editable.targetSizeIssues).toHaveLength(0);

    // A transparent click-catcher paints nothing, so measurement reports it unblocked.
    const behindGlass = await auditSingleStop(focusPoint({
      role: 'button', tagName: 'BUTTON', name: 'Covered control', isPointerTarget: true,
      obstruction: { sampled: 5, blocked: 0, blockedBy: null },
    }));
    expect(behindGlass.focusObscuredIssues).toHaveLength(0);
  });

  it('keeps the inline exception and ignores disabled neighbours for SC 2.5.8', async () => {
    // An inline-block link inside a sentence is inline-level, so it stays exempt even
    // with a crowding neighbour.
    const inlineBlock = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Inline block terms', isPointerTarget: true, inlineTarget: true,
      boundingBox: { x: 0, y: 340, width: 12, height: 18 }, targetSpacing: 'crowded',
      neighborTargets: [{ x: 16, y: 340, width: 12, height: 18 }],
    }));
    expect(inlineBlock.targetSizeIssues).toHaveLength(0);

    // The same geometry without the sentence context is still a real failure.
    const standalone = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Standalone', isPointerTarget: true,
      boundingBox: { x: 0, y: 340, width: 12, height: 18 }, targetSpacing: 'crowded',
      neighborTargets: [{ x: 16, y: 340, width: 12, height: 18 }],
    }));
    expect(standalone.targetSizeIssues).toHaveLength(1);

    // A disabled control is filtered out during measurement, so it never reaches
    // neighborTargets and the isolated target passes.
    const nextToDisabled = await auditSingleStop(focusPoint({
      role: 'link', tagName: 'A', name: 'Isolated link', isPointerTarget: true,
      boundingBox: { x: 0, y: 400, width: 18, height: 18 }, targetSpacing: 'clear',
      neighborTargets: [],
    }));
    expect(nextToDisabled.targetSizeIssues).toHaveLength(0);
  });

  it('does not flag obscured focus when nothing was measured or the check is off', async () => {
    const unmeasured = await auditSingleStop(focusPoint({ role: 'button', tagName: 'BUTTON', isPointerTarget: true }));
    expect(unmeasured.focusObscuredIssues).toHaveLength(0);

    const off = await auditSingleStop(focusPoint({
      role: 'button', tagName: 'BUTTON', isPointerTarget: true,
      obstruction: { sampled: 5, blocked: 5, blockedBy: 'div' },
    }), { checkFocusObscured: false });
    expect(off.focusObscuredIssues).toHaveLength(0);
  });

  it('handles iframe-like focus transitions without crashing', async () => {
    const sequence: FocusPoint[] = [
      focusPoint({ role: 'document', tagName: 'BODY' }),
      focusPoint({ role: 'iframe', tagName: 'IFRAME', name: 'Embedded form' }),
      focusPoint({ role: 'textbox', tagName: 'INPUT', name: 'Inside iframe input' }),
      focusPoint({ role: 'button', tagName: 'BUTTON', name: 'Next' }),
      focusPoint({ role: 'button', tagName: 'BUTTON', name: 'Submit' }),
      focusPoint({ role: 'button', tagName: 'BUTTON', name: 'Confirm' }),
    ];

    let index = 0;
    const result = await runKeyboardFocusAudit({
      maxTabs: 3,
      includeShiftTab: false,
      stopOnCycle: false,
      cycleWindow: 10,
      checkSkipLink: false,
      skipLinkMaxTabs: 3,
      activateSkipLink: false,
      checkFocusTrap: true,
      checkFocusVisibility: true,
      checkFocusJumps: true,
      checkTargetSize: false,
      checkFocusObscured: false,
      jumpScrollThresholdPx: 800,
      screenshotOnIssue: false,
      maxIssueScreenshots: 3,
    }, {
      pressKey: vi.fn(async () => undefined),
      getActiveElementInfo: vi.fn(async () => {
        const point = sequence[index];
        index++;
        return point;
      }),
    });

    expect(result.stops).toHaveLength(3);
  });
});
