/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import { collectFocusPoint, type FocusPoint } from '../../../../src/tools/audits/auditKeyboard.js';
import { useChromiumBrowser } from '../../../helpers/fixtures.js';

type Box = { left: number; top: number; width: number; height: number; css?: string; inert?: boolean; html?: string };
type Tree = { focused?: Box; buttons?: Box[]; shadows?: Tree[]; host?: { css?: string; inert?: boolean }; spans?: number };

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, width, height });
const styled = (place: Box, css: string): Box => ({ ...place, css });
const nested = (tree: Tree, depth: number): Tree => depth ? { shadows: [nested(tree, depth - 1)] } : tree;
const roomy = Array.from({ length: 40 }, (_, index) => box(40 + index % 4, 0, 30, 30));

describe('audit_keyboard SC 2.5.8 spacing measurement', () => {
  const browser = useChromiumBrowser();
  let page: Page;

  beforeAll(async () => {
    page = await browser.get().newPage();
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

  it.each<{ name: string; focused?: Box; neighbors: Box[]; spacing: FocusPoint['targetSpacing']; expectedNeighbors?: number }>([
    { name: 'isolated', neighbors: [], spacing: 'clear', expectedNeighbors: 0 },
    { name: 'undersized neighbour with overlapping circles', neighbors: [box(20, 0, 16, 16)], spacing: 'crowded', expectedNeighbors: 1 },
    { name: 'undersized neighbour 48px away', neighbors: [box(48, 0, 16, 16)], spacing: 'clear', expectedNeighbors: 0 },
    { name: 'undersized strip box inside the circle', neighbors: [box(12, 0, 100, 10)], spacing: 'crowded', expectedNeighbors: 1 },
    { name: 'undersized strip clear of the circle', neighbors: [box(30, 0, 100, 10)], spacing: 'clear', expectedNeighbors: 0 },
    { name: 'asymmetric long strip itself', focused: box(12, 0, 100, 10), neighbors: [box(0, 0, 10, 10)], spacing: 'clear', expectedNeighbors: 0 },
    { name: 'target meeting minimum size', focused: box(0, 0, 24, 24), neighbors: [box(24, 0, 24, 24)], spacing: null },
  ])('measures $name as $spacing', async ({ focused = box(0, 0, 16, 16), neighbors, spacing, expectedNeighbors }) => {
    const point = await measure(focused, neighbors);
    expect(point.targetSpacing).toBe(spacing);
    if (expectedNeighbors !== undefined)
      expect(point.neighborTargets).toHaveLength(expectedNeighbors);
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
            button.setAttribute('title', 'Fallback');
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

  it('property: target spacing depends on clickable geometry, not candidate order, hidden boxes, or shadow depth', async () => {
    const blocker = fc.constantFrom('auto', 'none', 'inert', 'hidden', 'transparent');
    await fc.assert(fc.asyncProperty(fc.nat(45), fc.nat(3), blocker, fc.integer({ min: 8, max: 32 }), fc.boolean(),
        async (decoys, depth, mode, distance, early) => {
          const neighbor = { ...box(distance, 0, 16, 16), inert: mode === 'inert', css: {
            auto: '', none: 'pointer-events:none', inert: '', hidden: 'visibility:hidden', transparent: 'opacity:0',
          }[mode] };
          const focused = box(0, 0, 16, 16);
          const clear = Array.from({ length: decoys }, (_, i) => box(36 + i % 5, i % 8, 16, 16));
          let tree: Tree = { focused, buttons: early ? [neighbor, ...clear] : [...clear, neighbor] };
          if (depth)
            tree = { focused, buttons: clear, shadows: [nested({ buttons: [neighbor] }, depth - 1)] };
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

  it.each<{ name: string; tree: Tree; maxCandidates?: number; expected: Partial<FocusPoint> }>([
    { name: 'search cut short by candidate limit', tree: { focused: box(0, 0, 16, 16), buttons: roomy }, maxCandidates: 10, expected: { targetSpacing: 'inconclusive', neighborTargets: [] } },
    { name: 'crowding neighbour found within candidate limit', tree: { focused: box(0, 0, 16, 16), buttons: [box(20, 0, 16, 16), ...roomy] }, maxCandidates: 10, expected: { targetSpacing: 'crowded' } },
    { name: 'adjacent neighbour in same open shadow root', tree: { shadows: [{ focused: box(0, 0, 16, 16), buttons: [box(16, 0, 16, 16)] }] }, expected: { boundingBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'crowded', neighborTargets: [{ x: 16, y: 0, width: 16, height: 16 }] } },
    { name: 'neighbour three shadow roots below focused', tree: { focused: box(0, 0, 16, 16), shadows: [nested({ buttons: [box(16, 0, 16, 16)] }, 2)] }, expected: { targetSpacing: 'crowded' } },
    { name: 'focused and neighbour in sibling nested shadow roots', tree: { shadows: [nested({ focused: box(0, 0, 16, 16) }, 1), nested({ buttons: [box(16, 0, 16, 16)] }, 1)] }, expected: { targetSpacing: 'crowded' } },
    { name: 'roomy neighbour in nested shadow root', tree: { shadows: [nested({ focused: box(0, 0, 16, 16), buttons: [box(48, 0, 16, 16)] }, 2)] }, expected: { targetSpacing: 'clear' } },
    { name: 'shadow components truncated at candidate limit', tree: { focused: box(0, 0, 16, 16), shadows: Array.from({ length: 20 }, (_, i) => ({ buttons: [box(40 + i, 0, 30, 30)] })) }, maxCandidates: 10, expected: { targetSpacing: 'inconclusive' } },
    { name: 'empty shadow roots count against candidate limit', tree: { focused: box(0, 0, 16, 16), shadows: Array.from({ length: 20 }, () => ({})) }, maxCandidates: 10, expected: { targetSpacing: 'inconclusive' } },
    { name: 'shadow components within candidate limit', tree: { focused: box(0, 0, 16, 16), shadows: Array.from({ length: 20 }, (_, i) => ({ buttons: [box(40 + i, 0, 30, 30)] })) }, maxCandidates: 40, expected: { targetSpacing: 'clear' } },
  ])('handles shadow trees and candidate limits: $name', async ({ tree, maxCandidates, expected }) => {
    expect(await measureTree(tree, maxCandidates)).toMatchObject(expected);
  });

  it('ignores neighbours that cannot take a pointer action', async () => {
    const focused = box(0, 0, 16, 16);
    const neighbor = box(16, 0, 16, 16);
    expect((await measure(focused, [neighbor])).targetSpacing).toBe('crowded');
    expect((await measureTree({ focused, shadows: [{ buttons: [neighbor] }] })).targetSpacing).toBe('crowded');
    expect((await measure(focused, [styled(neighbor, 'opacity:0')])).targetSpacing).toBe('crowded');

    for (const css of ['visibility:hidden', 'visibility:collapse', 'pointer-events:none']) {
      expect((await measure(focused, [styled(neighbor, css)])).targetSpacing, css).toBe('clear');
      expect((await measureTree({ focused, shadows: [{ buttons: [styled(neighbor, css)] }] })).targetSpacing, `shadow ${css}`).toBe('clear');
      expect((await measureTree({ focused, shadows: [{ host: { css }, buttons: [neighbor] }] })).targetSpacing, `host ${css}`).toBe('clear');
    }
    expect((await measure(focused, [{ ...neighbor, inert: true }])).targetSpacing).toBe('clear');
    expect((await measureTree({ focused, shadows: [{ host: { inert: true }, buttons: [neighbor] }] })).targetSpacing).toBe('clear');
    expect((await measure(focused, [styled(neighbor, 'visibility:hidden'), neighbor])).targetSpacing).toBe('crowded');
    expect(await measure(styled(focused, 'pointer-events:none'), [neighbor])).toMatchObject({ isPointerTarget: false, targetSpacing: null });
  });

  describe('controls with pointer-events: none and a descendant that restores it', () => {
    const clickable = (css: string) => `<span style="position:absolute;pointer-events:auto;${css}"></span>`;
    const noneWith = (place: Box, html: string) => ({ ...styled(place, 'pointer-events:none'), html });
    const noneClipping = (place: Box, css: string, html: string) => ({ ...styled(place, `pointer-events:none;${css}`), html });

    const measureShadowControl = (shadowHtml: string, lightHtml: string, size = 40, buttons: Box[] = []) =>
      measureTree({ focused: box(0, 0, 16, 16), buttons }, 2000, 50_000, () => page.evaluate(({ shadowHtml, lightHtml, size }) => {
        document.getElementById('focused')!.remove();
        const control = document.createElement('div');
        control.setAttribute('role', 'button');
        control.tabIndex = 0;
        control.style.cssText = `position:absolute;left:0;top:0;width:${size}px;height:${size}px;pointer-events:none`;
        control.attachShadow({ mode: 'open' }).innerHTML = shadowHtml;
        control.innerHTML = lightHtml;
        document.body.append(control);
        control.focus();
      }, { shadowHtml, lightHtml, size }));

    it('still checks focused controls and neighbours by their clickable descendants, including slotted shadow content', async () => {
      const neighbor = box(16, 0, 16, 16);
      expect(await measure(noneWith(box(0, 0, 16, 16), clickable('left:0;top:0;width:16px;height:16px')), [neighbor]))
          .toMatchObject({ isPointerTarget: true, targetBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'crowded', neighborTargets: [{ x: 16, y: 0, width: 16, height: 16 }] });
      expect(await measure(noneWith(box(0, 0, 40, 40), clickable('left:0;top:0;width:10px;height:10px')), [box(10, 0, 16, 16)]))
          .toMatchObject({ isPointerTarget: true, targetBox: { x: 0, y: 0, width: 10, height: 10 }, targetSpacing: 'crowded' });
      expect(await measure(noneWith(box(0, 0, 16, 16), clickable('left:0;top:0;width:30px;height:30px')), [box(30, 0, 16, 16)]))
          .toMatchObject({ isPointerTarget: true, targetBox: { x: 0, y: 0, width: 30, height: 30 }, targetSpacing: null });

      expect(await measureShadowControl('<div><slot></slot></div>', clickable('left:0;top:0;width:16px;height:16px'), 16, [neighbor]))
          .toMatchObject({ targetBox: { x: 0, y: 0, width: 16, height: 16 }, targetSpacing: 'crowded' });
      const fallbackSlot = `<slot name="other"></slot><slot>${clickable('left:0;top:0;width:10px;height:10px')}</slot>`;
      expect((await measureShadowControl(fallbackSlot, '<span slot="other"></span>')).targetBox).toEqual({ x: 0, y: 0, width: 10, height: 10 });
      expect((await measureShadowControl(fallbackSlot, '<span slot="other"></span>text')).isPointerTarget).toBe(false);
      expect((await measureShadowControl(fallbackSlot, `<span slot="other"></span> ${clickable('left:20px;top:0;width:10px;height:10px')}`)).targetBox)
          .toEqual({ x: 20, y: 0, width: 10, height: 10 });

      // Neighbours measured by their clickable descendant
      const focused = box(0, 0, 16, 16);
      expect(await measure(focused, [noneWith(box(16, 0, 16, 16), clickable('left:0;top:0;width:16px;height:16px'))]))
          .toMatchObject({ targetSpacing: 'crowded', neighborTargets: [{ x: 16, y: 0, width: 16, height: 16 }] });
      expect(await measure(focused, [noneWith(box(60, 0, 16, 16), clickable('left:-44px;top:0;width:16px;height:16px'))]))
          .toMatchObject({ targetSpacing: 'crowded', neighborTargets: [{ x: 16, y: 0, width: 16, height: 16 }] });
      expect((await measure(focused, [noneWith(box(16, 0, 16, 16), clickable('left:44px;top:0;width:16px;height:16px'))])).targetSpacing).toBe('clear');
    });

    it('cuts clickable descendants to the overflow clips they sit in', async () => {
      const icon = clickable('left:0;top:0;width:10px;height:10px');
      const outside = clickable('left:100px;top:100px;width:30px;height:30px');
      const neighbor = box(14, 0, 16, 16);
      const hits = () => page.evaluate(() => [[5, 5], [110, 110]].map(([x, y]) => !!document.elementFromPoint(x, y)?.closest('#focused')));

      for (const css of ['overflow:hidden', 'overflow:clip', 'overflow:auto', 'contain:paint']) {
        const clipped = await measure(noneClipping(box(0, 0, 40, 40), css, icon + outside), [neighbor]);
        expect(await hits(), css).toEqual([true, false]);
        expect(clipped, css).toMatchObject({ isPointerTarget: true, targetBox: { x: 0, y: 0, width: 10, height: 10 }, targetSpacing: 'crowded' });
        expect((await measure(noneClipping(box(0, 0, 40, 40), css, icon + outside), [])).targetSpacing, css).toBe('clear');
      }
      expect(await measure(noneWith(box(0, 0, 40, 40), icon + outside), [neighbor]))
          .toMatchObject({ targetBox: { x: 0, y: 0, width: 130, height: 130 }, targetSpacing: null });
      expect(await hits()).toEqual([true, true]);
      expect(await measure(noneClipping(box(0, 0, 40, 40), 'overflow:hidden', icon + clickable('left:30px;top:30px;width:30px;height:30px')), []))
          .toMatchObject({ targetBox: { x: 0, y: 0, width: 40, height: 40 }, targetSpacing: null });
      expect((await measure(noneClipping(box(0, 0, 40, 40), 'overflow-x:clip', icon + clickable('left:0;top:100px;width:10px;height:30px') + outside), [])).targetBox)
          .toEqual({ x: 0, y: 0, width: 10, height: 130 });

      const wrapped = await measure(noneWith(box(0, 0, 40, 40), `<span style="position:absolute;left:0;top:0;width:40px;height:40px;overflow:hidden">${icon + outside}</span>`), [neighbor]);
      expect(await hits()).toEqual([true, false]);
      expect(wrapped).toMatchObject({ targetBox: { x: 0, y: 0, width: 10, height: 10 }, targetSpacing: 'crowded' });

      const escaped = await measure(noneWith(box(0, 0, 40, 40), `<div style="width:40px;height:40px;overflow:hidden">${icon + outside}</div>`), [neighbor]);
      expect(await hits()).toEqual([true, true]);
      expect(escaped.targetBox).toEqual({ x: 0, y: 0, width: 130, height: 130 });

      const svgIcon = (shapes: string) => `<svg width="10" height="10" style="position:absolute;left:0;top:0;pointer-events:auto">${shapes}</svg>`;
      expect((await measure(noneWith(box(0, 0, 40, 40), svgIcon('<rect width="130" height="130"></rect>')), [])).targetBox).toEqual({ x: 0, y: 0, width: 10, height: 10 });
      expect((await measure(noneWith(box(0, 0, 40, 40), svgIcon('<svg><rect width="130" height="130"></rect></svg>')), [])).targetSpacing).toBe('inconclusive');
      expect(await measure(noneClipping(box(0, 0, 40, 40), 'overflow:hidden', outside), [neighbor])).toMatchObject({ isPointerTarget: false, targetSpacing: null });

      const reaching = clickable('left:-44px;top:0;width:16px;height:16px');
      expect((await measure(box(0, 0, 16, 16), [noneWith(box(60, 0, 16, 16), reaching)])).targetSpacing).toBe('crowded');
      expect((await measure(box(0, 0, 16, 16), [noneClipping(box(60, 0, 16, 16), 'overflow:hidden', reaching)])).targetSpacing).toBe('clear');

      for (const css of ['clip-path:inset(0 30px 30px 0)', 'overflow:hidden;transform:scale(2)']) {
        expect(await measure(noneClipping(box(0, 0, 40, 40), css, icon + outside), []), css)
            .toMatchObject({ isPointerTarget: true, targetBox: null, targetSpacing: 'inconclusive' });
      }
    });

    it('still excludes controls with no descendant that takes a pointer action', async () => {
      const neighbor = box(16, 0, 16, 16);
      for (const html of [
        '<span style="position:absolute;left:0;top:0;width:16px;height:16px"></span>',
        clickable('left:0;top:0;width:0;height:0'),
        clickable('left:0;top:0;width:16px;height:16px;visibility:hidden'),
        `<span style="display:none">${clickable('left:0;top:0;width:16px;height:16px')}</span>`,
        '<span inert style="position:absolute;left:0;top:0;width:16px;height:16px;pointer-events:auto"></span>',
      ]) {
        const keyboardOnly = await measure(noneWith(box(0, 0, 16, 16), html), [neighbor]);
        expect(keyboardOnly, html).toMatchObject({ isPointerTarget: false, targetSpacing: null });
        expect(keyboardOnly.targetBox, html).toBeUndefined();
        expect((await measure(box(0, 0, 16, 16), [noneWith(neighbor, html)])).targetSpacing, html).toBe('clear');
      }
      const disabled = await measureTree({ focused: box(0, 0, 16, 16), buttons: [noneWith(neighbor, clickable('left:0;top:0;width:16px;height:16px'))] }, 2000, 50_000, () => page.evaluate(() => {
        document.querySelector<HTMLButtonElement>('button:not(#focused)')!.disabled = true;
      }));
      expect(disabled.targetSpacing).toBe('clear');
    });

    it('reports a descendant walk cut short by the visit limit as inconclusive', async () => {
      const spans = '<span></span>'.repeat(60) + clickable('left:0;top:0;width:16px;height:16px');
      expect(await measureTree({ focused: noneWith(box(0, 0, 40, 40), spans) }, 2000, 50))
          .toMatchObject({ isPointerTarget: true, targetBox: null, targetSpacing: 'inconclusive' });
      expect((await measureTree({ focused: box(0, 0, 16, 16), buttons: [noneWith(box(60, 0, 16, 16), spans)] }, 2000, 50)).targetSpacing).toBe('inconclusive');
      expect((await measureTree({ focused: noneWith(box(0, 0, 40, 40), spans) }, 2000, 100)).targetBox).toEqual({ x: 0, y: 0, width: 16, height: 16 });
    });

    it('reads only the children it visits, however many a control has', async () => {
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
          expect(point, layout).toMatchObject({ isPointerTarget: true, targetSpacing: 'inconclusive' });
          expect(reads, layout).toBeLessThanOrEqual(200);
          await page.close();
          page = await browser.get().newPage();
        }
      } finally {
        await page.close();
        page = await browser.get().newPage();
      }
    });
  });

  it('bounds the elements it walks, not only the candidates it finds', async () => {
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
      expect(huge.reads).toBeLessThanOrEqual(50_010);
      const small = await countShadowRootReads({ spans: 1_000, buttons: [box(48, 0, 16, 16)], shadows: [{ spans: 1_000, focused: box(0, 0, 16, 16) }, { spans: 1_000, buttons: [box(16, 0, 16, 16)] }] });
      expect(small.point).toMatchObject({ targetSpacing: 'crowded', neighborTargets: [{ x: 16, y: 0, width: 16, height: 16 }] });
      expect((await measureTree({ spans: 1_000, focused: box(0, 0, 16, 16), shadows: [{ spans: 1_000, buttons: [box(48, 0, 16, 16)] }] })).targetSpacing).toBe('clear');
      expect((await measureTree({ spans: 100, focused: box(0, 0, 16, 16), buttons: [box(16, 0, 16, 16)] }, 2000, 50)).targetSpacing).toBe('inconclusive');
    } finally {
      await page.close();
      page = await browser.get().newPage();
    }
  });
});
