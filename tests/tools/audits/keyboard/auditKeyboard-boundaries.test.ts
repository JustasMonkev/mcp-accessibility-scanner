/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import keyboardTools, { collectFocusPoint, runKeyboardFocusAudit } from '@/tools/audits/auditKeyboard';
import { useChromiumBrowser } from '@tests/helpers/fixtures';

async function audit(page: Page, maxTabs: number) {
  const options = keyboardTools[0].schema.inputSchema.parse({ maxTabs });
  const focusState = await page.evaluateHandle(() => ({ identities: new WeakMap<Element, number>(), nextId: 0 }));
  try {
    return await runKeyboardFocusAudit(options, {
      pressKey: key => page.keyboard.press(key),
      getActiveElementInfo: () => page.evaluate(collectFocusPoint, {
        focusState, documentId: 1, checkTargetSize: true, checkFocusObscured: true,
        minTargetSize: 24, maxTargetCandidates: 2000, maxSpacingVisits: 50_000, maxTextLength: 200,
      }),
      onStep: async () => {},
      getCurrentUrl: async () => page.url(),
      activateSkipLink: async () => false,
      restorePage: async () => {},
      captureScreenshot: async label => label,
    });
  } finally {
    await focusState.dispose();
  }
}

describe('keyboard focus boundaries', () => {
  const browser = useChromiumBrowser();

  it('continues past distinct controls sharing the same outer iframe focus', async () => {
    const page = await browser.newPage();
    await page.setContent('<iframe srcdoc="<button>One</button><button>Two</button>"></iframe><button>After</button>');
    const result = await audit(page, 3);
    expect(result.stops).toMatchObject([{ tagName: 'IFRAME' }, { tagName: 'IFRAME' }, { name: 'After' }]);
    expect(result.focusTrap.detected).toBe(false);
  });

  it.each([
    ['application/xhtml+xml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><button id="first"/><button id="last"/></body></html>'],
    ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><rect tabindex="0" id="first"/><rect tabindex="0" id="last"/></svg>'],
  ])('does not count a wrap through the %s document fallback as a trap', async (mime, markup) => {
    const page = await browser.newPage();
    await page.goto(`data:${mime},${encodeURIComponent(markup)}`);
    const result = await audit(page, 4);
    expect(result.stops.map(stop => stop.id)).toEqual(['first', 'last', null, 'first']);
    expect(result.stops[2]).not.toHaveProperty('documentFallback');
    expect(result.focusTrap.detected).toBe(false);
  });

  it('names a control by its label without its own text', async () => {
    const page = await browser.newPage();
    await page.setContent(`<label for="size">Small</label><select id="size"><option>Small</option><option>Large</option></select>
      <label>Country <select><option>Austria</option><option>Belgium</option></select></label>
      <label>Small size <select><option>Small</option></select></label><label>Message for a friend <textarea>a</textarea></label>
      <button role="checkbox" aria-checked="false" id="terms"></button><label for="terms">Accept terms</label>`);
    const result = await audit(page, 5);
    expect(result.stops.map(stop => stop.name)).toEqual(['Small', 'Country', 'Small size', 'Message for a friend', 'Accept terms']);
  });

  it('reports a button that its own label covers as obstructed', async () => {
    const page = await browser.newPage();
    await page.setContent(`<button id="save" style="position:fixed;left:0;top:0;width:60px;height:30px">Save</button>
      <label for="save" style="position:fixed;left:0;top:0;width:60px;height:30px;background:white">Cover</label>`);
    const result = await audit(page, 1);
    expect(result.stops[0].obstruction).toEqual({ sampled: 5, blocked: 5, blockedBy: 'label' });
  });

  it('requires positive viewport overlap for visibility and obstruction sampling', async () => {
    const page = await browser.newPage();
    await page.setContent(`<style>button {position:fixed; width:30px; height:30px}</style>
      <button style="left:100vw"></button><button style="top:100vh"></button>
      <button style="right:100vw"></button><button style="bottom:100vh"></button>
      <button style="left:calc(100vw - 1px)"></button>`);
    const result = await audit(page, 5);
    expect(result.focusJumpIssues.map(stop => stop.step)).toEqual([1, 2, 3, 4]);
    expect(result.stops.map(stop => stop.obstruction?.sampled ?? null)).toEqual([null, null, null, null, 5]);
  });

  it.each(['before', 'after', 'absent'])('evaluates spacing despite unknown geometry (crowding witness: %s)', async order => {
    const page = await browser.newPage();
    const clipped = '<button style="left:100px;pointer-events:none"><span style="display:block;width:10px;height:10px;pointer-events:auto;clip-path:circle()"></span></button>';
    const adjacent = '<button style="left:16px"></button>';
    await page.setContent(`<style>button {position:absolute;left:0;top:0;width:16px;height:16px;border:0;padding:0}</style>
      <button></button>${order === 'before' ? adjacent : ''}${clipped}${order === 'after' ? adjacent : ''}`);
    const result = await audit(page, 1);
    expect(result.stops[0].targetSpacing).toBe(order === 'absent' ? 'inconclusive' : 'crowded');
    expect(result.targetSizeIssues).toHaveLength(order === 'absent' ? 0 : 1);
  });
});
