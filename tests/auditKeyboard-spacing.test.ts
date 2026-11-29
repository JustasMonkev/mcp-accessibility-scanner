/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { collectFocusPoint, type FocusPoint } from '../src/tools/auditKeyboard.js';

// `html` is the button's inner markup.
type Box = { left: number; top: number; width: number; height: number; css?: string; inert?: boolean; html?: string };

// Buttons placed in a root; each entry of `shadows` is a host whose open shadow root holds that tree.
// `host` styles the shadow host itself, and `spans` adds that many ordinary elements before the buttons.
type Tree = { focused?: Box; buttons?: Box[]; shadows?: Tree[]; host?: { css?: string; inert?: boolean }; spans?: number };

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, width, height });
const styled = (place: Box, css: string): Box => ({ ...place, css });

const roomy = Array.from({ length: 40 }, (_, index) => box(40 + index % 4, 0, 30, 30));

// Replays the production in-page measurement against fixed geometry: every control is an
// absolutely positioned button, and `#focused` is the stop being measured.
describe('audit_keyboard SC 2.5.8 spacing measurement', () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch();
    page = await browser.newPage();
  });

  afterAll(async () => {
    await browser?.close();
  });

  async function measure(focused: Box, neighbors: Box[], maxTargetCandidates = 2000): Promise<FocusPoint> {
    return measureTree({ focused, buttons: neighbors }, maxTargetCandidates);
  }

  async function measureTree(tree: Tree, maxTargetCandidates = 2000, maxSpacingVisits = 50_000, beforeMeasure?: () => Promise<unknown>): Promise<FocusPoint> {
    await page.setContent('<body style="margin:0"></body>');
    await page.evaluate(tree => {
      const position = ({ left, top, width, height, css = '' }: Box) => `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;padding:0;border:0;${css}`;
      const build = (root: ParentNode, { focused, buttons = [], shadows = [], spans = 0 }: Tree) => {
        for (let index = 0; index < spans; index++)
          root.append(document.createElement('span'));
        for (const [index, place] of [...(focused ? [focused] : []), ...buttons].entries()) {
          const button = document.createElement('button');
          if (focused && index === 0)
            button.id = 'focused';
          button.style.cssText = position(place);
          button.inert = !!place.inert;
          button.innerHTML = place.html ?? '';
          root.append(button);
        }
        for (const shadow of shadows) {
          const host = document.createElement('div');
          host.style.cssText = shadow.host?.css ?? '';
          host.inert = !!shadow.host?.inert;
          root.append(host);
          build(host.attachShadow({ mode: 'open' }), shadow);
        }
      };
      build(document.body, tree);
    }, tree);
    // Playwright's CSS engine pierces open shadow roots.
    await page.focus('#focused');
    await beforeMeasure?.();
    const focusState = await page.evaluateHandle(() => ({ identities: new WeakMap<Element, number>(), nextId: 0 }));
    try {
      return await page.evaluate(collectFocusPoint, {
        checkTargetSize: true,
        checkFocusObscured: false,
        minTargetSize: 24,
        maxTargetCandidates,
        maxSpacingVisits,
        maxTextLength: 200,
        focusState,
        documentId: 1,
      });
    } finally {
      await focusState.dispose();
    }
  }

  it.each([
    { name: 'isolated', neighbors: [], spacing: 'clear' },
    { name: 'undersized neighbour with overlapping circles', neighbors: [box(20, 0, 16, 16)], spacing: 'crowded' },
    { name: 'undersized neighbour 48px away', neighbors: [box(48, 0, 16, 16)], spacing: 'clear' },
    { name: 'large neighbour box inside the circle', neighbors: [box(12, 0, 80, 40)], spacing: 'crowded' },
    { name: 'undersized strip box inside the circle', neighbors: [box(12, 0, 100, 10)], spacing: 'crowded' },
    { name: 'undersized strip clear of the circle', neighbors: [box(30, 0, 100, 10)], spacing: 'clear' },
  ])('measures $name as $spacing', async ({ neighbors, spacing }) => {
    const point = await measure(box(0, 0, 16, 16), neighbors);
    expect(point.targetSpacing).toBe(spacing);
    expect(point.neighborTargets).toHaveLength(spacing === 'crowded' ? 1 : 0);
  });

  it('keeps the asymmetric strip relation: the long strip itself is clear', async () => {
    const point = await measure(box(12, 0, 100, 10), [box(0, 0, 10, 10)]);
    expect(point.targetSpacing).toBe('clear');
  });

  it('property: keyboard labels resolve each IDREF in token order in the focused control’s own tree', async () => {
    const ids = fc.shuffledSubarray(['noun', 'verb', 'missing', 'object'], { minLength: 1 });
    await fc.assert(fc.asyncProperty(ids, fc.constantFrom(' ', '\t', '\n', '\r', '\f', '  '), fc.boolean(),
        async (tokens, separator, inShadow) => {
          const focused = box(0, 0, 24, 24);
          const tree = inShadow ? { shadows: [{ focused }] } : { focused };
          const point = await measureTree(tree, 2000, 50_000, () => page.locator('#focused').evaluate((button, { tokens, separator }) => {
            const root = button.getRootNode();
            const addLabels = (parent: ParentNode, prefix: string) => {
              for (const id of ['noun', 'verb', 'object']) {
                const label = document.createElement('span');
                label.id = id;
                label.textContent = prefix + id;
                parent.append(label);
              }
            };
            addLabels(root instanceof ShadowRoot ? root : document.body, 'own-');
            if (root instanceof ShadowRoot)
              addLabels(document.body, 'other-');
            button.title = 'Fallback';
            button.setAttribute('aria-labelledby', separator + tokens.join(separator) + separator);
          }, { tokens, separator }));
          const known = tokens.filter(token => token !== 'missing');
          expect(point.name).toBe(known.length ? known.map(id => 'own-' + id).join(' ') : 'Fallback');
        }), { numRuns: 14, examples: [[['verb', 'noun', 'missing'], '\t', false], [['noun', 'verb'], '\f', true]] });
  });

  it('property: exhausting either spacing budget before a potential witness is inconclusive, never a pass', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 6, max: 35 }), fc.boolean(), fc.boolean(),
        async (limit, crowded, visitBound) => {
          const focused = box(0, 0, 16, 16);
          const candidate = box(crowded ? 16 : 100, 0, 16, 16);
          const far = Array.from({ length: limit + 2 }, (_, i) => box(100 + i, 0, 16, 16));
          const tree = visitBound ? { focused, spans: limit + 2, shadows: [{ buttons: [candidate] }] }
            : { focused, buttons: [...far, candidate] };
          const limited = await measureTree(tree, visitBound ? 2000 : limit, visitBound ? limit : 50_000);
          expect(limited.targetSpacing).toBe('inconclusive');
          expect((await measureTree(tree)).targetSpacing).toBe(crowded ? 'crowded' : 'clear');
        }), { numRuns: 12, examples: [[10, true, true], [10, false, false]] });
  });

  it('does not measure spacing for a target that meets the minimum size', async () => {
    const point = await measure(box(0, 0, 24, 24), [box(24, 0, 24, 24)]);
    expect(point.targetSpacing).toBeNull();
  });

  it('finds the crowding neighbour regardless of its DOM position', async () => {
    const crowding = box(20, 0, 16, 16);
    const first = await measure(box(0, 0, 16, 16), [crowding, ...roomy]);
    const last = await measure(box(0, 0, 16, 16), [...roomy, crowding]);
    expect(first.targetSpacing).toBe('crowded');
    expect(last.targetSpacing).toBe('crowded');
    expect(last.neighborTargets).toEqual(first.neighborTargets);
  });

  it('property: target spacing depends on clickable geometry, not candidate order, hidden boxes, or shadow depth', async () => {
    const blocker = fc.constantFrom('auto', 'none', 'inert', 'hidden', 'transparent');
    await fc.assert(fc.asyncProperty(fc.nat(45), fc.nat(3), blocker, fc.integer({ min: 8, max: 32 }), fc.boolean(),
        async (decoys, depth, mode, distance, early) => {
          const neighbor = { ...box(distance, 0, 16, 16), inert: mode === 'inert', css: {
            auto: '', none: 'pointer-events:none', inert: '', hidden: 'visibility:hidden', transparent: 'opacity:0',
          }[mode] };
          const focused = box(0, 0, 16, 16);
          // Inside the old diagnostic sample radius, but outside the spacing circle.
          const clear = Array.from({ length: decoys }, (_, i) => box(36 + i % 5, i % 8, 16, 16));
          let tree: Tree = { focused, buttons: early ? [neighbor, ...clear] : [...clear, neighbor] };
          if (depth) {
            let nested: Tree = { buttons: [neighbor] };
            for (let i = 1; i < depth; i++)
              nested = { shadows: [nested] };
            tree = { focused, buttons: clear, shadows: [nested] };
          }
          const measurement = await measureTree(tree);
          const crowded = (mode === 'auto' || mode === 'transparent') && distance < 24;
          expect(measurement.targetSpacing).toBe(crowded ? 'crowded' : 'clear');
          expect(measurement.neighborTargets).toEqual(crowded ? [{ x: distance, y: 0, width: 16, height: 16 }] : []);
        }), { numRuns: 18, examples: [
          [40, 0, 'auto', 20, false], [40, 0, 'auto', 20, true], [40, 2, 'auto', 20, false],
          [40, 1, 'hidden', 12, false], [0, 1, 'transparent', 12, false], [40, 0, 'auto', 24, false],
        ] });
  });

  it('property: only the clipped, pointer-accepting descendant contributes to a control’s target region', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 4, max: 40 }), fc.integer({ min: 4, max: 40 }),
        fc.integer({ min: 0, max: 12 }), async (extent, iconWidth, offset) => {
          const start = Math.min(offset, extent - 1);
          const focused = {
            ...styled(box(0, 0, extent, 40), 'pointer-events:none;overflow:hidden'),
            html: '<span style="position:absolute;pointer-events:auto;left:' + start + 'px;top:0;width:' + iconWidth +
              'px;height:12px"></span><span style="position:absolute;pointer-events:auto;left:100px;top:100px;width:30px;height:30px"></span>',
          };
          const measured = await measure(focused, []);
          expect(measured.targetBox).toEqual({ x: start, y: 0, width: Math.min(iconWidth, extent - start), height: 12 });
          expect(measured.targetSpacing).toBe('clear');
        }), { numRuns: 16, examples: [[40, 10, 0], [10, 40, 3]] });
  });

  it('reports a search cut short by the candidate limit as inconclusive', async () => {
    const truncated = await measure(box(0, 0, 16, 16), roomy, 10);
    expect(truncated.targetSpacing).toBe('inconclusive');
    expect(truncated.neighborTargets).toEqual([]);

    // A crowding neighbour found within the limit is still decisive.
    const decided = await measure(box(0, 0, 16, 16), [box(20, 0, 16, 16), ...roomy], 10);
    expect(decided.targetSpacing).toBe('crowded');
  });

  it('finds an adjacent neighbour in the same open shadow root', async () => {
    const point = await measureTree({ shadows: [{ focused: box(0, 0, 16, 16), buttons: [box(16, 0, 16, 16)] }] });
    expect(point.boundingBox).toEqual({ x: 0, y: 0, width: 16, height: 16 });
    expect(point.targetSpacing).toBe('crowded');
    expect(point.neighborTargets).toEqual([{ x: 16, y: 0, width: 16, height: 16 }]);
  });

  it('finds neighbours across nested open shadow roots', async () => {
    const nested = (tree: Tree, depth: number): Tree => depth ? { shadows: [nested(tree, depth - 1)] } : tree;
    // The neighbour sits three shadow roots below the focused target in the document.
    const below = await measureTree({ focused: box(0, 0, 16, 16), shadows: [nested({ buttons: [box(16, 0, 16, 16)] }, 2)] });
    expect(below.targetSpacing).toBe('crowded');
    // The focused target is nested in a sibling component of the neighbour's.
    const across = await measureTree({ shadows: [nested({ focused: box(0, 0, 16, 16) }, 1), nested({ buttons: [box(16, 0, 16, 16)] }, 1)] });
    expect(across.targetSpacing).toBe('crowded');
    // Roomy neighbours in nested shadow roots leave the target clear.
    const roomyNested = await measureTree({ shadows: [nested({ focused: box(0, 0, 16, 16), buttons: [box(48, 0, 16, 16)] }, 2)] });
    expect(roomyNested.targetSpacing).toBe('clear');
  });

  it('counts shadow roots against the candidate limit', async () => {
    const components = Array.from({ length: 20 }, (_, index) => ({ buttons: [box(40 + index, 0, 30, 30)] }));
    const truncated = await measureTree({ focused: box(0, 0, 16, 16), shadows: components }, 10);
    expect(truncated.targetSpacing).toBe('inconclusive');
    // Empty shadow roots still cost work.
    const empty = await measureTree({ focused: box(0, 0, 16, 16), shadows: Array.from({ length: 20 }, () => ({})) }, 10);
    expect(empty.targetSpacing).toBe('inconclusive');
    const within = await measureTree({ focused: box(0, 0, 16, 16), shadows: components }, 40);
    expect(within.targetSpacing).toBe('clear');
  });

  it('ignores neighbours that cannot take a pointer action', async () => {
    const focused = box(0, 0, 16, 16);
    const neighbor = box(16, 0, 16, 16);
    // A visible neighbour in the same place is the positive control for every case below.
    expect((await measure(focused, [neighbor])).targetSpacing).toBe('crowded');
    expect((await measureTree({ focused, shadows: [{ buttons: [neighbor] }] })).targetSpacing).toBe('crowded');
    // An invisible but clickable neighbour still takes pointer actions.
    expect((await measure(focused, [styled(neighbor, 'opacity:0')])).targetSpacing).toBe('crowded');

    for (const css of ['visibility:hidden', 'visibility:collapse', 'pointer-events:none']) {
      expect((await measure(focused, [styled(neighbor, css)])).targetSpacing, css).toBe('clear');
      expect((await measureTree({ focused, shadows: [{ buttons: [styled(neighbor, css)] }] })).targetSpacing, `shadow ${css}`).toBe('clear');
      // Inherited from the shadow host.
      expect((await measureTree({ focused, shadows: [{ host: { css }, buttons: [neighbor] }] })).targetSpacing, `host ${css}`).toBe('clear');
    }
    expect((await measure(focused, [{ ...neighbor, inert: true }])).targetSpacing).toBe('clear');
    expect((await measureTree({ focused, shadows: [{ host: { inert: true }, buttons: [neighbor] }] })).targetSpacing).toBe('clear');
    // A hidden neighbour does not hide a visible one behind it.
    expect((await measure(focused, [styled(neighbor, 'visibility:hidden'), neighbor])).targetSpacing).toBe('crowded');
    // The focused element follows the same rule: a keyboard-only control is not a pointer target.
    const keyboardOnly = await measure(styled(focused, 'pointer-events:none'), [neighbor]);
    expect(keyboardOnly.isPointerTarget).toBe(false);
    expect(keyboardOnly.targetSpacing).toBeNull();
  });

  describe('controls with pointer-events: none and a descendant that restores it', () => {
    // In Chromium a click on the restored descendant bubbles to and activates the control,
    // while a click on the rest of the control's box falls through to what is beneath it.
    const clickable = (css: string) => `<span style="position:absolute;pointer-events:auto;${css}"></span>`;
    const noneWith = (place: Box, html: string) => ({ ...styled(place, 'pointer-events:none'), html });

    it('still checks the focused control, measured by the clickable descendant', async () => {
      const neighbor = box(16, 0, 16, 16);
      const whole = await measure(noneWith(box(0, 0, 16, 16), clickable('left:0;top:0;width:16px;height:16px')), [neighbor]);
      expect(whole.isPointerTarget).toBe(true);
      expect(whole.targetBox).toEqual({ x: 0, y: 0, width: 16, height: 16 });
      expect(whole.targetSpacing).toBe('crowded');
      expect(whole.neighborTargets).toEqual([{ x: 16, y: 0, width: 16, height: 16 }]);
      // A roomy control is undersized when only a small icon inside it takes the click.
      const icon = await measure(noneWith(box(0, 0, 40, 40), clickable('left:0;top:0;width:10px;height:10px')), [box(10, 0, 16, 16)]);
      expect(icon.isPointerTarget).toBe(true);
      expect(icon.targetBox).toEqual({ x: 0, y: 0, width: 10, height: 10 });
      expect(icon.targetSpacing).toBe('crowded');
      // A clickable descendant that meets the minimum size passes without a spacing search.
      const roomyChild = await measure(noneWith(box(0, 0, 16, 16), clickable('left:0;top:0;width:30px;height:30px')), [box(30, 0, 16, 16)]);
      expect(roomyChild.isPointerTarget).toBe(true);
      expect(roomyChild.targetBox).toEqual({ x: 0, y: 0, width: 30, height: 30 });
      expect(roomyChild.targetSpacing).toBeNull();
      // Elements in the control's open shadow root and slotted content are descendants too.
      const shadowed = await measureTree({ focused: box(0, 0, 16, 16), buttons: [neighbor] }, 2000, 50_000, () => page.evaluate(html => {
        // Buttons cannot host a shadow root, so a custom control takes the focus instead.
        document.getElementById('focused')!.remove();
        const control = document.createElement('div');
        control.setAttribute('role', 'button');
        control.tabIndex = 0;
        control.style.cssText = 'position:absolute;left:0;top:0;width:16px;height:16px;pointer-events:none';
        control.attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>';
        control.innerHTML = html;
        document.body.append(control);
        control.focus();
      }, clickable('left:0;top:0;width:16px;height:16px')));
      expect(shadowed.targetBox).toEqual({ x: 0, y: 0, width: 16, height: 16 });
      expect(shadowed.targetSpacing).toBe('crowded');
      // A slot's fallback content renders only while nothing, text included, is assigned to it.
      const slotted = (light: string) => measureTree({ focused: box(0, 0, 16, 16) }, 2000, 50_000, () => page.evaluate(({ light, fallback }) => {
        document.getElementById('focused')!.remove();
        const control = document.createElement('div');
        control.setAttribute('role', 'button');
        control.tabIndex = 0;
        control.style.cssText = 'position:absolute;left:0;top:0;width:40px;height:40px;pointer-events:none';
        control.attachShadow({ mode: 'open' }).innerHTML = `<slot name="other"></slot><slot>${fallback}</slot>`;
        control.innerHTML = light;
        document.body.append(control);
        control.focus();
      }, { light, fallback: clickable('left:0;top:0;width:10px;height:10px') }));
      expect((await slotted('<span slot="other"></span>')).targetBox).toEqual({ x: 0, y: 0, width: 10, height: 10 });
      expect((await slotted('<span slot="other"></span>text')).isPointerTarget).toBe(false);
      expect((await slotted(`<span slot="other"></span> ${clickable('left:20px;top:0;width:10px;height:10px')}`)).targetBox).toEqual({ x: 20, y: 0, width: 10, height: 10 });
    });

    it('counts a neighbour whose clickable descendant is adjacent to the target', async () => {
      const focused = box(0, 0, 16, 16);
      const crowded = await measure(focused, [noneWith(box(16, 0, 16, 16), clickable('left:0;top:0;width:16px;height:16px'))]);
      expect(crowded.targetSpacing).toBe('crowded');
      expect(crowded.neighborTargets).toEqual([{ x: 16, y: 0, width: 16, height: 16 }]);
      // The clickable descendant decides, even outside the neighbour's own box.
      const overflowing = await measure(focused, [noneWith(box(60, 0, 16, 16), clickable('left:-44px;top:0;width:16px;height:16px'))]);
      expect(overflowing.targetSpacing).toBe('crowded');
      expect(overflowing.neighborTargets).toEqual([{ x: 16, y: 0, width: 16, height: 16 }]);
      // A neighbour whose own box is adjacent but whose clickable descendant is far away does not crowd.
      const far = await measure(focused, [noneWith(box(16, 0, 16, 16), clickable('left:44px;top:0;width:16px;height:16px'))]);
      expect(far.targetSpacing).toBe('clear');
    });

    it('cuts clickable descendants to the overflow clips they sit in', async () => {
      const noneClipping = (place: Box, css: string, html: string) => ({ ...styled(place, `pointer-events:none;${css}`), html });
      const icon = clickable('left:0;top:0;width:10px;height:10px');
      const outside = clickable('left:100px;top:100px;width:30px;height:30px');
      const neighbor = box(14, 0, 16, 16);
      // Hit testing in the page under test: only the icon activates the clipping control.
      const hits = () => page.evaluate(() => [[5, 5], [110, 110]].map(([x, y]) => !!document.elementFromPoint(x, y)?.closest('#focused')));

      for (const css of ['overflow:hidden', 'overflow:clip', 'overflow:auto', 'contain:paint']) {
        const clipped = await measure(noneClipping(box(0, 0, 40, 40), css, icon + outside), [neighbor]);
        expect(await hits(), css).toEqual([true, false]);
        expect(clipped.isPointerTarget, css).toBe(true);
        expect(clipped.targetBox, css).toEqual({ x: 0, y: 0, width: 10, height: 10 });
        expect(clipped.targetSpacing, css).toBe('crowded');
        expect((await measure(noneClipping(box(0, 0, 40, 40), css, icon + outside), [])).targetSpacing, css).toBe('clear');
      }
      // An overflow: visible control keeps descendants outside its box.
      const visible = await measure(noneWith(box(0, 0, 40, 40), icon + outside), [neighbor]);
      expect(await hits()).toEqual([true, true]);
      expect(visible.targetBox).toEqual({ x: 0, y: 0, width: 130, height: 130 });
      expect(visible.targetSpacing).toBeNull();
      // A partly clipped descendant counts with the part inside the clip.
      const partial = await measure(noneClipping(box(0, 0, 40, 40), 'overflow:hidden', icon + clickable('left:30px;top:30px;width:30px;height:30px')), []);
      expect(partial.targetBox).toEqual({ x: 0, y: 0, width: 40, height: 40 });
      expect(partial.targetSpacing).toBeNull();
      // Each axis is clipped on its own.
      const column = await measure(noneClipping(box(0, 0, 40, 40), 'overflow-x:clip', icon + clickable('left:0;top:100px;width:10px;height:30px') + outside), []);
      expect(column.targetBox).toEqual({ x: 0, y: 0, width: 10, height: 130 });
      // Clips of the elements between the control and the descendant apply too.
      const wrapped = await measure(noneWith(box(0, 0, 40, 40), `<span style="position:absolute;left:0;top:0;width:40px;height:40px;overflow:hidden">${icon + outside}</span>`), [neighbor]);
      expect(await hits()).toEqual([true, false]);
      expect(wrapped.targetBox).toEqual({ x: 0, y: 0, width: 10, height: 10 });
      expect(wrapped.targetSpacing).toBe('crowded');
      // A clip does not reach a positioned descendant whose containing block is outside it.
      const escaped = await measure(noneWith(box(0, 0, 40, 40), `<div style="width:40px;height:40px;overflow:hidden">${icon + outside}</div>`), [neighbor]);
      expect(await hits()).toEqual([true, true]);
      expect(escaped.targetBox).toEqual({ x: 0, y: 0, width: 130, height: 130 });
      // An <svg> clips its shapes to its viewport.
      const svgIcon = (shapes: string) => `<svg width="10" height="10" style="position:absolute;left:0;top:0;pointer-events:auto">${shapes}</svg>`;
      const svg = await measure(noneWith(box(0, 0, 40, 40), svgIcon('<rect width="130" height="130"></rect>')), []);
      expect(svg.targetBox).toEqual({ x: 0, y: 0, width: 10, height: 10 });
      expect((await measure(noneWith(box(0, 0, 40, 40), svgIcon('<svg><rect width="130" height="130"></rect></svg>')), [])).targetSpacing).toBe('inconclusive');
      // A control whose clickable descendants are all clipped away is not a pointer target.
      const hidden = await measure(noneClipping(box(0, 0, 40, 40), 'overflow:hidden', outside), [neighbor]);
      expect(hidden.isPointerTarget).toBe(false);
      expect(hidden.targetSpacing).toBeNull();
      // Neighbours are cut the same way: a clipped-away descendant next to the target does not crowd it.
      const reaching = clickable('left:-44px;top:0;width:16px;height:16px');
      expect((await measure(box(0, 0, 16, 16), [noneWith(box(60, 0, 16, 16), reaching)])).targetSpacing).toBe('crowded');
      expect((await measure(box(0, 0, 16, 16), [noneClipping(box(60, 0, 16, 16), 'overflow:hidden', reaching)])).targetSpacing).toBe('clear');
      // Clips the walk cannot place leave the target inconclusive rather than mismeasured.
      for (const css of ['clip-path:inset(0 30px 30px 0)', 'overflow:hidden;transform:scale(2)']) {
        const unmeasured = await measure(noneClipping(box(0, 0, 40, 40), css, icon + outside), []);
        expect(unmeasured.isPointerTarget, css).toBe(true);
        expect(unmeasured.targetBox, css).toBeNull();
        expect(unmeasured.targetSpacing, css).toBe('inconclusive');
      }
    });

    it('still excludes controls with no descendant that takes a pointer action', async () => {
      const neighbor = box(16, 0, 16, 16);
      const inert = '<span inert style="position:absolute;left:0;top:0;width:16px;height:16px;pointer-events:auto"></span>';
      for (const html of [
        '<span style="position:absolute;left:0;top:0;width:16px;height:16px"></span>',
        clickable('left:0;top:0;width:0;height:0'),
        clickable('left:0;top:0;width:16px;height:16px;visibility:hidden'),
        `<span style="display:none">${clickable('left:0;top:0;width:16px;height:16px')}</span>`,
        inert,
      ]) {
        const keyboardOnly = await measure(noneWith(box(0, 0, 16, 16), html), [neighbor]);
        expect(keyboardOnly.isPointerTarget, html).toBe(false);
        expect(keyboardOnly.targetBox, html).toBeUndefined();
        expect(keyboardOnly.targetSpacing, html).toBeNull();
        expect((await measure(box(0, 0, 16, 16), [noneWith(neighbor, html)])).targetSpacing, html).toBe('clear');
      }
      // A disabled control is not a target even when a descendant takes clicks.
      const disabled = await measureTree({ focused: box(0, 0, 16, 16), buttons: [noneWith(neighbor, clickable('left:0;top:0;width:16px;height:16px'))] }, 2000, 50_000, () => page.evaluate(() => {
        document.querySelector<HTMLButtonElement>('button:not(#focused)')!.disabled = true;
      }));
      expect(disabled.targetSpacing).toBe('clear');
    });

    it('reports a descendant walk cut short by the visit limit as inconclusive', async () => {
      const spans = '<span></span>'.repeat(60) + clickable('left:0;top:0;width:16px;height:16px');
      const focused = await measureTree({ focused: noneWith(box(0, 0, 40, 40), spans) }, 2000, 50);
      expect(focused.isPointerTarget).toBe(true);
      expect(focused.targetBox).toBeNull();
      expect(focused.targetSpacing).toBe('inconclusive');
      const neighbor = await measureTree({ focused: box(0, 0, 16, 16), buttons: [noneWith(box(60, 0, 16, 16), spans)] }, 2000, 50);
      expect(neighbor.targetSpacing).toBe('inconclusive');
      // Within the limit both are measured.
      expect((await measureTree({ focused: noneWith(box(0, 0, 40, 40), spans) }, 2000, 100)).targetBox).toEqual({ x: 0, y: 0, width: 16, height: 16 });
    });

    it('reads only the children it visits, however many a control has', async () => {
      // Each layout replaces the focused button with a pointer-events: none custom control whose
      // light tree and open shadow root hold this markup, `*` standing for 100,000 spans.
      const layouts = {
        children: { light: '*' },
        nested: { light: '<div>*</div>' },
        shadow: { shadow: '*' },
        assigned: { shadow: '<slot></slot>', light: '*' },
        fallback: { shadow: '<slot>*</slot>' },
      };
      const countChildReads = (layout: { light?: string; shadow?: string }) => measureTree({ focused: box(0, 0, 16, 16) }, 2000, 50, () => page.evaluate(({ light = '', shadow }) => {
        const spans = '<span></span>'.repeat(100_000);
        document.getElementById('focused')!.remove();
        const control = document.createElement('div');
        control.setAttribute('role', 'button');
        control.tabIndex = 0;
        control.style.cssText = 'position:absolute;left:0;top:0;width:40px;height:40px;pointer-events:none';
        if (shadow !== undefined)
          control.attachShadow({ mode: 'open' }).innerHTML = shadow.replace('*', spans);
        control.innerHTML = light.replace('*', spans);
        document.body.append(control);
        control.focus();
        // Counts the children the measurement reads through the DOM's child accessors; a child
        // list counts in full, as reading it hands the caller every child.
        const state = window as unknown as { childReads: number };
        state.childReads = 0;
        const countReads = <T>(proto: object, name: string, reads: (value: T) => number) => {
          const descriptor = Object.getOwnPropertyDescriptor(proto, name)!;
          Object.defineProperty(proto, name, { ...descriptor, get() {
            const value = descriptor.get!.call(this) as T;
            state.childReads += reads(value);
            return value;
          } });
        };
        for (const name of ['firstElementChild', 'lastElementChild', 'nextElementSibling', 'previousElementSibling'])
          countReads(Element.prototype, name, () => 1);
        for (const name of ['firstElementChild', 'lastElementChild'])
          countReads(DocumentFragment.prototype, name, () => 1);
        for (const name of ['firstChild', 'lastChild', 'nextSibling', 'previousSibling'])
          countReads(Node.prototype, name, () => 1);
        for (const proto of [Element.prototype, DocumentFragment.prototype])
          countReads(proto, 'children', (list: HTMLCollection) => list.length);
        countReads(Node.prototype, 'childNodes', (list: NodeList) => list.length);
        for (const name of ['assignedNodes', 'assignedElements'] as const) {
          const original = HTMLSlotElement.prototype[name] as (...args: unknown[]) => Node[];
          HTMLSlotElement.prototype[name] = function(this: HTMLSlotElement, ...args: unknown[]) {
            const nodes = original.apply(this, args);
            state.childReads += nodes.length;
            return nodes;
          } as never;
        }
      }, layout)).then(async point => ({ point, reads: await page.evaluate(() => (window as unknown as { childReads: number }).childReads) }));
      try {
        for (const [layout, markup] of Object.entries(layouts)) {
          const { point, reads } = await countChildReads(markup);
          expect(point.isPointerTarget, layout).toBe(true);
          expect(point.targetSpacing, layout).toBe('inconclusive');
          // A visit limit of 50 bounds the children read, not the 100,000 a full enumeration reads.
          expect(reads, layout).toBeLessThanOrEqual(200);
          await page.close();
          page = await browser.newPage();
        }
      } finally {
        await page.close();
        page = await browser.newPage();
      }
    });
  });

  it('bounds the elements it walks, not only the candidates it finds', async () => {
    // Counts the shadow-host checks the measurement itself makes, ordinary elements included.
    const countShadowRootReads = async (tree: Tree) => {
      const point = await measureTree(tree, 2000, 50_000, () => page.evaluate(() => {
        const state = window as unknown as { shadowRootReads?: number };
        const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')!;
        const patched = state.shadowRootReads !== undefined;
        state.shadowRootReads = 0;
        if (!patched) {
          Object.defineProperty(Element.prototype, 'shadowRoot', {
            ...descriptor,
            get() {
              state.shadowRootReads!++;
              return descriptor.get!.call(this);
            },
          });
        }
      }));
      return { point, reads: await page.evaluate(() => (window as unknown as { shadowRootReads: number }).shadowRootReads) };
    };
    try {
      const huge = await countShadowRootReads({ focused: box(0, 0, 16, 16), spans: 100_000 });
      expect(huge.point.targetSpacing).toBe('inconclusive');
      // The 50,000-element visit limit, plus a few reads to find the focused element; a full walk reads 100,000+.
      expect(huge.reads).toBeLessThanOrEqual(50_010);
      // Small pages are walked in full: crowding neighbours after ordinary elements and inside shadow roots are found.
      const small = await countShadowRootReads({ spans: 1_000, buttons: [box(48, 0, 16, 16)], shadows: [{ spans: 1_000, focused: box(0, 0, 16, 16) }, { spans: 1_000, buttons: [box(16, 0, 16, 16)] }] });
      expect(small.point.targetSpacing).toBe('crowded');
      expect(small.point.neighborTargets).toEqual([{ x: 16, y: 0, width: 16, height: 16 }]);
      const clear = await measureTree({ spans: 1_000, focused: box(0, 0, 16, 16), shadows: [{ spans: 1_000, buttons: [box(48, 0, 16, 16)] }] });
      expect(clear.targetSpacing).toBe('clear');
      // The visit limit is enforced on its own.
      const limited = await measureTree({ spans: 100, focused: box(0, 0, 16, 16), buttons: [box(16, 0, 16, 16)] }, 2000, 50);
      expect(limited.targetSpacing).toBe('inconclusive');
    } finally {
      await page.close();
      page = await browser.newPage();
    }
  });
});
