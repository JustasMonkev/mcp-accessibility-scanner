/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fc from 'fast-check';
import fs from 'fs';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { chromium, type Page } from 'playwright-core';
import auditTextSpacingTools, { buildTextSpacingFindings } from '@/tools/audits/auditTextSpacing';
import { Response } from '@/response';
import { Tab } from '@/browser/tab';
import {
  applyTextSpacing,
  measureTextSpacing,
  removeTextSpacing,
  textSpacingCss,
  textSpacingLayerPrefix,
  textSpacingOverrides,
  type TextSpacingFrameMeasurement,
} from '@/tools/audits/textSpacingMeasurement';
import { BrowserServerBackend } from '@/browserServerBackend';
import { resolveConfig } from '@/config';
import { firstTextBlock, makeTempDir, useChromiumBrowser } from '@tests/helpers/fixtures';

const emptyMeasurement: TextSpacingFrameMeasurement = { candidates: 1, measured: 1, truncated: 0, stoppedEarly: null, paragraphsTruncated: 0, stale: 0, overlapLinesTruncated: 0, clipped: [], overlapCount: 0, overlaps: [], blocked: [] };
const defaultMeasurement: TextSpacingFrameMeasurement = { ...emptyMeasurement, candidates: 2, measured: 2 };
const spacingTool = auditTextSpacingTools.find(entry => entry.schema.name === 'audit_text_spacing')!;

function createSpacingHarness(options: {
  apply?: 'ok' | 'hang';
  screenshot?: 'ok' | 'reject';
  mainMeasurement?: TextSpacingFrameMeasurement;
  childMeasure?: () => Promise<TextSpacingFrameMeasurement>;
} = {}) {
  const events: string[] = [];
  const removals = { count: 0 };
  const makeFrame = (isMain: boolean, measure: () => Promise<TextSpacingFrameMeasurement>): any => ({
    parentFrame: () => isMain ? null : {},
    url: () => isMain ? 'https://example.com/' : 'https://child.example/',
    isDetached: () => false,
    evaluate: vi.fn(async (fn: unknown) => {
      if (fn === measureTextSpacing)
        return measure();
      if (fn === applyTextSpacing)
        return options.apply === 'hang' ? new Promise(() => undefined) : undefined;
      if (fn === removeTextSpacing) {
        removals.count++;
        events.push(isMain ? 'main-remove' : 'child-remove');
        return 1;
      }
      throw new Error('unexpected evaluate');
    }),
  });
  const main = makeFrame(true, async () => options.mainMeasurement ?? defaultMeasurement);
  const child = options.childMeasure ? makeFrame(false, options.childMeasure) : null;
  const frames = child ? [main, child] : [main];
  const page = {
    frames: () => frames,
    mainFrame: () => main,
    url: () => 'https://example.com/',
    screenshot: vi.fn(async (_options: { path: string }) => {
      if (options.screenshot === 'reject')
        throw new Error('Protocol error: capture failed');
    }),
  };
  const tab: any = { page, modalStates: () => [], context: { outputFile: async (name: string) => `/tmp/${name}` }, url: Tab.prototype.url, saveFullPageScreenshot: Tab.prototype.saveFullPageScreenshot };
  const context: any = { currentTabOrDie: () => tab, config: {} };
  const written: { file: string; data: string }[] = [];
  vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, data) => {
    written.push({ file: String(file), data: String(data) });
  });
  return { context, page, main, child, events, removals, written };
}

describe('buildTextSpacingFindings', () => {
  it('names the clipping box and tailors the fix to how it clips', () => {
    const findings = buildTextSpacingFindings([{
      frameUrl: null,
      measurement: {
        ...emptyMeasurement,
        clipped: [{
          selector: '#cta',
          text: 'Subscribe',
          fontSizePx: 16,
          hiddenPercentBefore: 0,
          hiddenPercentAfter: 24.5,
          textBoxBefore: { x: 0, y: 0, width: 80, height: 18 },
          textBoxAfter: { x: 0, y: 0, width: 106, height: 18 },
          clippedBy: { selector: '#cta', overflowX: 'hidden', overflowY: 'hidden', width: '90px', height: '24px', maxWidth: 'none', maxHeight: 'none', whiteSpace: 'nowrap', textOverflow: 'ellipsis', lineClamp: 'none' },
        }],
      },
    }]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ check: 'text-clipped', wcag: '1.4.12', selector: '#cta', frameUrl: null });
    expect(findings[0].problem).toBe('"Subscribe" (#cta) is 24.5% hidden with text spacing applied (0% before), cut off by its own box (overflow: hidden, height: 24px, white-space: nowrap, text-overflow: ellipsis).');
    expect(findings[0].fix).toBe('On #cta: allow the text to wrap instead of truncating it on one line; replace the fixed height/max-height with min-height so the box grows with its text; or stop hiding the overflow (overflow: visible, or auto if a scrollbar is acceptable).');
  });

  it('reports overlaps with both elements and keeps the frame', () => {
    const findings = buildTextSpacingFindings([
      { frameUrl: 'http://frame.local/', measurement: { ...emptyMeasurement, overlapCount: 1, overlaps: [{ selector: '#a', text: 'Left', otherSelector: '#b', otherText: 'Right', overlap: { x: 1, y: 2, width: 3, height: 4 } }] } },
      { frameUrl: 'http://broken.local/', measurement: null },
    ]);
    expect(findings).toEqual([expect.objectContaining({
      check: 'text-overlap',
      frameUrl: 'http://frame.local/',
      problem: '"Left" (#a) overlaps "Right" (#b) with text spacing applied; they did not overlap before.',
      overlap: { otherSelector: '#b', otherText: 'Right', overlap: { x: 1, y: 2, width: 3, height: 4 } },
    })]);
  });
});

describe('audit_text_spacing tool handling, budgets and timeouts', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps the JSON report and reports the error when the screenshot capture fails', async () => {
    const { context, removals, written } = createSpacingHarness({ apply: 'ok', screenshot: 'reject' });
    const response = new Response(context, 'audit_text_spacing', {});
    await spacingTool.handle(context, spacingTool.schema.inputSchema.parse({ screenshot: true }), response);
    const text = response.result();
    expect(text).toContain('WARNING: no screenshot was saved: the screenshot could not be captured (Protocol error: capture failed).');
    expect(text).not.toContain('Screenshot (overrides applied)');
    expect(written.some(entry => entry.file.includes('audit-text-spacing-') && entry.file.endsWith('.json'))).toBe(true);
    expect(response.structuredContent()).toHaveProperty('screenshot', null);
    expect(removals.count).toBe(1);
  });

  it('property: concurrent spacing audits serialize and only publish screenshots actually captured with overrides', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 5 }), fc.boolean(), fc.boolean(),
        async (requested, applied, captured) => {
          vi.useFakeTimers();
          vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
          try {
            const { context, page, main } = createSpacingHarness({ apply: applied ? 'ok' : 'hang', screenshot: captured ? 'ok' : 'reject' });
            const evaluate = main.evaluate.getMockImplementation();
            const measurementGate = Promise.withResolvers<void>();
            const capture = Promise.withResolvers<void>();
            const cleanup = Promise.withResolvers<void>();
            const events: string[] = [];
            main.evaluate.mockImplementation(async (fn: unknown, args: unknown) => {
              if (fn === measureTextSpacing) {
                events.push('measure');
                await measurementGate.promise;
              }
              if (fn === applyTextSpacing)
                events.push('apply');
              if (fn === removeTextSpacing) {
                events.push('remove-start');
                await cleanup.promise;
                const result = await evaluate(fn, args);
                events.push('remove-end');
                return result;
              }
              return evaluate(fn, args);
            });
            const screenshot = page.screenshot.getMockImplementation()!;
            page.screenshot.mockImplementation(async options => {
              events.push('capture-start');
              await capture.promise;
              try {
                await screenshot(options);
              } finally {
                events.push('capture-end');
              }
            });
            const responses = requested.map(() => new Response(context, 'audit_text_spacing', {}));
            const runs = requested.map((screenshot, i) => spacingTool.handle(context, spacingTool.schema.inputSchema.parse({ screenshot }), responses[i]));
            const firstScreenshot = requested.indexOf(true);
            try {
              await vi.advanceTimersByTimeAsync(0);
              expect(events).toEqual(['measure']);
              measurementGate.resolve();
              if (applied && firstScreenshot !== -1) {
                const firstWave = [...Array<string>(firstScreenshot + 1).fill('measure'), 'apply', 'capture-start'];
                await vi.advanceTimersByTimeAsync(0);
                expect(events).toEqual(firstWave);
                capture.resolve();
                await vi.advanceTimersByTimeAsync(0);
                expect(events).toEqual([...firstWave, 'capture-end', 'remove-start']);
              }
            } finally {
              measurementGate.resolve();
              capture.resolve();
              cleanup.resolve();
              await vi.runAllTimersAsync();
              await Promise.all(runs);
            }
            const expected = requested.flatMap(takeScreenshot => {
              if (!takeScreenshot)
                return ['measure'];
              const captureEvents = applied ? ['capture-start', 'capture-end'] : [];
              return ['measure', 'apply', ...captureEvents, 'remove-start', 'remove-end'];
            });
            expect(events).toEqual(expected);
            for (const [i, response] of responses.entries()) {
              expect(!!response.structuredContent()?.screenshot).toBe(requested[i] && applied && captured);
              expect(response.result().includes('Screenshot (overrides applied)')).toBe(requested[i] && applied && captured);
            }
          } finally {
            vi.restoreAllMocks();
            vi.useRealTimers();
          }
        }), { numRuns: 12, examples: [[[true, true], false, true], [[false, true], true, false], [[true, true], true, true]] });
  });

  it('deletes its auto-named report and screenshot when the report write fails', async () => {
    const { context, page } = createSpacingHarness();
    const rm = vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
    const write = vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(new Error('ENOSPC: no space left on device'));
    const response = new Response(context, 'audit_text_spacing', {});

    await expect(spacingTool.handle(context, spacingTool.schema.inputSchema.parse({ screenshot: true }), response)).rejects.toThrow('ENOSPC');
    await response.cleanupFilesOnError();

    expect(rm.mock.calls.map(([file]) => file).sort()).toEqual([write.mock.calls[0][0], page.screenshot.mock.calls[0][0].path].sort());
  });

  it('bounds re-applying the overrides so a stalled frame cannot block cleanup or the report', async () => {
    vi.useFakeTimers();
    const { context, page, removals, written } = createSpacingHarness({ apply: 'hang', screenshot: 'ok' });
    const response = new Response(context, 'audit_text_spacing', {});
    const run = spacingTool.handle(context, spacingTool.schema.inputSchema.parse({ screenshot: true }), response);
    await vi.advanceTimersByTimeAsync(16_000);
    await run;
    expect(response.result()).toContain('WARNING: no screenshot was saved: the overrides could not be re-applied to main frame.');
    expect(page.screenshot).not.toHaveBeenCalled();
    expect(removals.count).toBe(1);
    expect(written.some(entry => entry.file.endsWith('.json'))).toBe(true);
  });

  it('property: late frame cleanup is reported truthfully in both partial reports and no-result errors', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 5001, max: 6999 }), fc.boolean(), fc.boolean(),
        async (arrival, tooLate, empty) => {
          vi.useFakeTimers();
          try {
            const delay = arrival + (tooLate ? 2000 : 0);
            const setup = createSpacingHarness({
              childMeasure: () => new Promise(resolve => setTimeout(() => {
                setup.events.push('child-measure-ended');
                resolve(defaultMeasurement);
              }, delay)),
              mainMeasurement: { ...defaultMeasurement, measured: empty ? 0 : defaultMeasurement.measured, stoppedEarly: empty ? 'node-limit' : null },
            });
            const response = new Response(setup.context, 'audit_text_spacing', {});
            const outcome = spacingTool.handle(setup.context, spacingTool.schema.inputSchema.parse({}), response)
                .then(() => ({ ok: true, message: response.result() }), error => ({ ok: false, message: String(error) }));
            await vi.runAllTimersAsync();
            const result = await outcome;
            expect(result.ok).toBe(!empty);
            if (!empty) {
              expect(result.message).toContain('https://child.example/: timed out after 5000ms');
              if (tooLate)
                expect(result.message).toContain('WARNING: the spacing overrides could not be removed from https://child.example/; reload the page before further testing.');
              else
                expect(result.message).not.toContain('reload');
            } else {
              expect(result.message.includes('reload')).toBe(tooLate);
            }
            expect(setup.events).toEqual(tooLate ? ['child-remove', 'child-measure-ended'] : ['child-measure-ended', 'child-remove']);
          } finally {
            vi.useRealTimers();
            vi.restoreAllMocks();
          }
        }), { numRuns: 14, examples: [[5001, true, true], [6999, false, true], [6000, false, false], [6000, true, false]] });
  });

  it('targets the same unique layer for screenshot cleanup and failed-frame recovery', async () => {
    const { context, main, child } = createSpacingHarness({ childMeasure: async () => { throw new Error('frame failed'); } });
    const response = new Response(context, 'audit_text_spacing', {});
    await spacingTool.handle(context, spacingTool.schema.inputSchema.parse({ screenshot: true }), response);
    const layerName = main.evaluate.mock.calls.find(([fn]: [unknown]) => fn === removeTextSpacing)[1];
    expect(layerName).toMatch(/^mcp-text-spacing-[a-f0-9]{32}$/);
    const css = textSpacingCss(layerName);
    expect(main.evaluate).toHaveBeenCalledWith(measureTextSpacing, expect.objectContaining({ css }));
    expect(main.evaluate).toHaveBeenCalledWith(applyTextSpacing, css);
    expect(child.evaluate).toHaveBeenCalledWith(removeTextSpacing, layerName);
    expect(response.result()).toContain('No new overlap or significant increase in clipping was detected in the measured text.');
  });

  it('passes the in-page budgets and surfaces partial coverage', async () => {
    vi.useFakeTimers();
    const setup = createSpacingHarness({
      childMeasure: async () => defaultMeasurement,
      mainMeasurement: { ...defaultMeasurement, truncated: 5, stoppedEarly: 'time-limit', paragraphsTruncated: 2 },
    });
    const response = new Response(setup.context, 'audit_text_spacing', {});
    const pending = spacingTool.handle(setup.context, spacingTool.schema.inputSchema.parse({}), response);
    await vi.advanceTimersByTimeAsync(0);
    await pending;

    const argsOf = (frame: any) => frame.evaluate.mock.calls.find(([fn]: [unknown]) => fn === measureTextSpacing)[1];
    expect(argsOf(setup.main)).toMatchObject({ maxNodes: 100_000, timeBudgetMs: 10_000 });
    expect(argsOf(setup.child)).toMatchObject({ maxNodes: 100_000, timeBudgetMs: 3_000 });
    const text = response.result();
    expect(text).toContain('Text elements measured: 4 (truncated: 5 more visible text elements were not measured)');
    expect(text).toContain('WARNING: measurement stopped early in 1 frame(s), so coverage is partial and findings cover only the elements measured:\n- main frame: in-page time budget reached');
    expect(text).toContain('WARNING: paragraph spacing was not verified on 2 paragraph(s) past maxElements.');
    expect(response.structuredContent()).toMatchObject({ summary: { framesPartial: 1, paragraphsTruncated: 2 } });
    const report = JSON.parse(setup.written.find(entry => entry.file.endsWith('.json'))!.data);
    expect(report.frames.partial).toEqual([{ frameUrl: 'main frame', stoppedBy: 'time-limit' }]);
  });

  it('reports the time budget instead of an empty page when it ran out before any text was measured', async () => {
    vi.useFakeTimers();
    const unmeasured = { ...emptyMeasurement, candidates: 3, measured: 0, truncated: 3 };
    const setup = createSpacingHarness({ childMeasure: async () => unmeasured, mainMeasurement: { ...unmeasured, stoppedEarly: 'time-limit' } });
    const pending = expect(spacingTool.handle(setup.context, spacingTool.schema.inputSchema.parse({}), new Response(setup.context, 'audit_text_spacing', {})))
        .rejects.toThrow('Text spacing measurement stopped before any text was measured (main frame: in-page time budget reached), so nothing was evaluated');
    await vi.advanceTimersByTimeAsync(0);
    await pending;
  });

  it.each([
    ['the main frame reached its discovery budget', { stoppedEarly: 'node-limit' as const, truncated: 3 }, 'Text spacing measurement stopped before any text was measured (main frame: more than 100000 elements)'],
    ['the main frame had no text', {}, 'No visible text was found to measure'],
  ])('keeps the reload warning when %s and a timed-out child frame was not confirmed clean', async (_label, mainResult, message) => {
    vi.useFakeTimers();
    const setup = createSpacingHarness({
      childMeasure: () => new Promise(() => undefined),
      mainMeasurement: { ...emptyMeasurement, candidates: 3, measured: 0, ...mainResult },
    });
    const pending = spacingTool.handle(setup.context, spacingTool.schema.inputSchema.parse({}), new Response(setup.context, 'audit_text_spacing', {}));
    const assertion = expect(pending).rejects.toThrow(message);
    const warning = expect(pending).rejects.toThrow('The page may still carry the spacing overrides (https://child.example/): reload it.');
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    await warning;
    expect(setup.events).toEqual(['child-remove']);
  });
});

const hasBundledChromium = fs.existsSync(chromium.executablePath());

describe.skipIf(!hasBundledChromium)('measureTextSpacing in a real page', () => {
  const browser = useChromiumBrowser();
  let sharedPage: Page | undefined;

  afterAll(async () => {
    await sharedPage?.close();
    sharedPage = undefined;
  });

  async function measure(
    html: string,
    options: { maxElements?: number; maxOverlapLines?: number; maxOverlaps?: number; maxNodes?: number; timeBudgetMs?: number; waitRaf?: boolean; keepPage?: boolean } = {},
  ) {
    const page = options.keepPage
      ? await browser.get().newPage({ viewport: { width: 800, height: 600 } })
      : (sharedPage ??= await browser.get().newPage({ viewport: { width: 800, height: 600 } }));
    try {
      await page.setContent(`<!doctype html><html><body style="font: 16px/1.2 sans-serif; margin: 8px">${html}</body></html>`);
      if (options.waitRaf)
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const result = await page.evaluate(measureTextSpacing, {
        css: textSpacingCss(`${textSpacingLayerPrefix}test`),
        maxElements: options.maxElements ?? 500,
        maxOverlapLines: options.maxOverlapLines ?? 200,
        maxOverlaps: options.maxOverlaps,
        maxNodes: options.maxNodes ?? 100_000,
        timeBudgetMs: options.timeBudgetMs ?? 10_000,
        overrides: textSpacingOverrides,
      });
      return { result, page };
    } catch (error) {
      if (options.keepPage)
        await page.close();
      throw error;
    }
  }

  it('property: skipped elements consume discovery budget without consuming the text budget or leaking styles', async () => {
    await fc.assert(fc.asyncProperty(fc.nat(18), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 3, max: 24 }),
        async (skipped, paragraphs, budget) => {
          const html = '<script></script>'.repeat(skipped) + '<p>Word</p>'.repeat(paragraphs);
          const { result, page } = await measure(html, { maxNodes: budget });
          const measured = Math.min(paragraphs, Math.max(0, budget - 3 - skipped));
          expect(result.measured).toBe(measured);
          expect(result.stoppedEarly).toBe(3 + skipped + paragraphs > budget ? 'node-limit' : null);
          expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
        }), { numRuns: 12, examples: [[20, 1, 10], [0, 3, 6], [4, 2, 3]] });
  });

  it.each(['height:30px', 'max-height:40px'])('advises replacing an author-set %s', async size => {
    const { result } = await measure('<button id="cta" style="' + size +
      ';font:16px sans-serif;width:165px;padding:0;border:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Subscribe to updates</button>');
    const [finding] = buildTextSpacingFindings([{ frameUrl: null, measurement: result }]);
    expect(finding).toMatchObject({ check: 'text-clipped', selector: '#cta', fix: expect.stringContaining('fixed height/max-height') });
  });

  it('measures and names clipped text in an attached Chromium without checkVisibility and Map.groupBy', async () => {
    const { result, page } = await measure('<script>delete Element.prototype.checkVisibility; delete Map.groupBy;</script>' +
      '<p>one</p><p style="visibility:hidden">hidden</p><p style="width:80px;height:18px;overflow:hidden">Clipped words here for sure</p>', { keepPage: true });
    onTestFinished(() => page.close());
    expect(result.measured).toBe(2);
    expect(result.clipped.map(clip => clip.selector)).toEqual(['body > p:nth-of-type(3)']);
  });

  it('counts all overlaps but only materializes the requested number of details per frame', async () => {
    const { result } = await measure('<style>span { position:absolute; top:0; font:20px/1 monospace }</style>' +
      '<span style="left:0">XXXXXXXXXX</span><span style="left:10ch">XXXXXXXXXX</span><span style="left:20ch">XXXXXXXXXX</span>', { maxOverlaps: 1 });
    expect(result.overlapCount).toBe(2);
    expect(result.overlaps).toHaveLength(1);
    onTestFinished(() => { vi.restoreAllMocks(); });
    const { context, written } = createSpacingHarness({ mainMeasurement: result, childMeasure: async () => result });
    await spacingTool.handle(context, spacingTool.schema.inputSchema.parse({ maxFindingsPerCheck: 1 }), new Response(context, 'audit_text_spacing', {}));
    const report = JSON.parse(written[0].data);
    expect(report).toMatchObject({ totalFindings: 4, countByCheck: { 'text-overlap': 4 }, truncatedChecks: ['text-overlap'] });
    expect(report.findings).toHaveLength(1);
  });

  it('property: an existing intersection suppresses a spacing overlap only if its line was within the comparison budget', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 1, max: 10 }), async (last, limit) => {
      const lines = Array<string>(last + 1).fill('wide label').join('<br>');
      const html = '<style>span { position:absolute;left:0;font:20px/1 monospace;white-space:pre }</style>' +
          '<span id="lines" style="top:0">' + lines + '</span>' +
          '<span id="peer" style="top:calc(' + 60 * last + 'px - ' + 2 * last + 'lh)">peer</span>';
      const { result } = await measure(html, { maxOverlapLines: limit });
      expect(result.overlaps.map(({ selector, otherSelector }) => [selector, otherSelector]))
          .toEqual(last < limit ? [] : [['#lines', '#peer']]);
      expect(result.overlapLinesTruncated).toBe(last < limit ? 0 : 1);
    }), { numRuns: 10, examples: [[200, 200], [200, 201]] });
  });

  it.each<{
    name: string;
    html: string;
    options?: Parameters<typeof measure>[1];
    check: (result: TextSpacingFrameMeasurement) => void;
  }>([
    {
      name: 'caps verified paragraphs at maxElements',
      html: Array.from({ length: 5 }, () => '<p><span>Child text</span></p>').join(''),
      options: { maxElements: 2 },
      check: r => expect(r).toMatchObject({ stoppedEarly: null, paragraphsTruncated: 3, truncated: 3 }),
    },
    {
      name: 'reports nothing for reflowing content',
      html: '<h1>Heading</h1><p>A paragraph that is free to wrap onto as many lines as it needs.</p><button style="padding: 4px 8px; min-height: 24px">Flexible button</button><div style="width: 160px; overflow: hidden"><span>Wraps inside a width-limited box that hides overflow</span></div>',
      check: r => expect(r).toMatchObject({ measured: 4, truncated: 0, stale: 0, clipped: [], overlaps: [], blocked: [] }),
    },
    {
      name: 'fixed-height ancestor clips text after spacing',
      html: '<div id="card" style="width: 200px; height: 40px; overflow: hidden"><p style="margin: 0">A card with two lines of text that fits now.</p></div>',
      check: r => {
        expect(r.clipped).toEqual([expect.objectContaining({ selector: '#card > p', hiddenPercentBefore: 0, clippedBy: expect.objectContaining({ selector: '#card', overflowY: 'hidden', height: '40px' }) })]);
        expect(r.clipped[0].hiddenPercentAfter).toBeGreaterThan(5);
      },
    },
    {
      name: 'single-line truncated label with auto height',
      html: '<button id="cta" style="font: 16px sans-serif; width: 165px; padding: 0; border: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">Subscribe to updates</button>',
      check: r => {
        expect(r.clipped).toEqual([expect.objectContaining({ selector: '#cta', hiddenPercentBefore: 0, clippedBy: expect.objectContaining({ selector: '#cta', whiteSpace: 'nowrap', textOverflow: 'ellipsis', height: 'auto', width: '165px' }) })]);
        const [finding] = buildTextSpacingFindings([{ frameUrl: null, measurement: r }]);
        expect(finding.problem).not.toContain('height:');
        expect(finding.fix).toBe('On #cta: allow the text to wrap instead of truncating it on one line; or stop hiding the overflow (overflow: visible, or auto if a scrollbar is acceptable).');
      },
    },
    {
      name: 'distinct selectors for identical overlapping siblings at the top of a shadow root',
      html: '<div id="host"><template shadowrootmode="open"><style>span { position: absolute; top: 0; font: 20px/1 monospace; }</style><span style="left: 0">XXXXXXXXXX</span><span style="left: 10ch">XXXXXXXXXX</span></template></div>',
      check: r => expect(r.overlaps).toEqual([expect.objectContaining({ selector: '#host >>> span:nth-of-type(1)', otherSelector: '#host >>> span:nth-of-type(2)' })]),
    },
    {
      name: 'newly overlapping text vs already overlapping text',
      html: '<div style="position: relative; height: 24px; width: 400px"><span id="left" style="position: absolute; left: 0; white-space: nowrap">Left label text</span><span id="right" style="position: absolute; left: 110px">Right</span></div><div style="position: relative; height: 24px; width: 400px"><span id="under" style="position: absolute; left: 0">Already</span><span id="over" style="position: absolute; left: 10px">overlapping</span></div>',
      check: r => expect(r.overlaps).toEqual([expect.objectContaining({ selector: '#left', otherSelector: '#right', text: 'Left label text', otherText: 'Right' })]),
    },
    {
      name: 'paragraph spacing pushing text out of fixed-height box',
      html: '<div id="box" style="height: 60px; overflow: hidden; width: 600px"><p style="margin: 0 0 4px">First paragraph</p><p id="second" style="margin: 0">Second paragraph</p></div>',
      check: r => expect(r.clipped.map(entry => entry.selector)).toContain('#second'),
    },
    {
      name: 'visually hidden sr-only text already clipped before overrides',
      html: '<span style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap">Screen reader only label</span><p>Visible</p>',
      check: r => expect(r).toMatchObject({ clipped: [], measured: 2 }),
    },
    {
      name: 'hidden elements skipped from maxElements budget',
      html: '<p style="display: none">gone</p><p style="visibility: hidden">invisible</p><p style="opacity: 0">transparent</p><p id="one">One</p><p>Two</p>',
      options: { maxElements: 1 },
      check: r => expect(r).toMatchObject({ candidates: 2, measured: 1, truncated: 1 }),
    },
    {
      name: 'author !important overridden while inline !important is reported blocked',
      html: '<style>.tight { letter-spacing: 0 !important; line-height: 1 !important; }</style><p class="tight">Author stylesheet</p><p id="inline" style="letter-spacing: 0 !important; word-spacing: 0 !important">Inline important</p>',
      check: r => expect(r.blocked).toEqual([{ selector: '#inline', text: 'Inline important', properties: ['letter-spacing', 'word-spacing'], inlineImportant: ['letter-spacing', 'word-spacing'] }]),
    },
    {
      name: 'sibling-type selector numbering with hidden siblings and duplicate IDs',
      html: '<main id="list"><section id="item"><span style="letter-spacing: 0 !important">First</span></section><aside style="letter-spacing: 0 !important">Note</aside><section hidden></section><section id="item"><span style="letter-spacing: 0 !important">Last</span></section></main>',
      check: r => expect(r.blocked.map(e => e.selector)).toEqual(['#list > section:nth-of-type(1) > span', '#list > aside', '#list > section:nth-of-type(3) > span']),
    },
    {
      name: 'form field shadowing children collection',
      html: '<form id="form"><input name="children"><label style="letter-spacing: 0 !important">Children</label></form>',
      check: r => expect(r.blocked.map(e => e.selector)).toEqual(['#form > label']),
    },
    {
      name: 'clipping checked past the overlap line limit (60 lines)',
      options: { maxOverlapLines: 20 },
      html: `<div style="height: 1000px; overflow: hidden"><div id="long" style="white-space: pre; font: 16px/1 sans-serif">${Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join('\n')}</div></div>`,
      check: r => {
        expect(r.clipped).toEqual([expect.objectContaining({ selector: '#long' })]);
        expect(r.clipped[0].hiddenPercentBefore).toBeLessThan(1);
        expect(r.clipped[0].hiddenPercentAfter).toBeGreaterThan(25);
        expect(r.overlapLinesTruncated).toBe(1);
      },
    },
    {
      name: 'paragraph spacing verified when text sits only in child elements',
      html: '<p id="nested" style="margin-bottom: 0 !important"><span>First paragraph</span></p><p><span>Second</span></p>',
      check: r => expect(r.blocked).toEqual([{ selector: '#nested', text: 'First paragraph', properties: ['margin-bottom'], inlineImportant: ['margin-bottom'] }]),
    },
    {
      name: 'display: contents text is measured and clipped by ancestor',
      html: '<div id="box" style="width: 200px; height: 20px; overflow: hidden"><span id="contents" style="display: contents">A label that wraps onto a second line once spaced</span></div>',
      check: r => expect(r).toMatchObject({ measured: 1, clipped: [expect.objectContaining({ selector: '#contents', clippedBy: expect.objectContaining({ selector: '#box' }) })] }),
    },
    {
      name: 'hidden display: contents contributes nothing',
      html: '<span style="display: contents; visibility: hidden">Hidden</span><p>Visible</p>',
      check: r => expect(r.measured).toBe(1),
    },
    {
      name: 'visible display: contents child of hidden display: contents parent',
      html: '<div id="box" style="width: 200px; height: 20px; overflow: hidden"><span style="display: contents; visibility: hidden"><span id="shown" style="display: contents; visibility: visible">A label that wraps onto a second line once spaced</span></span></div>',
      check: r => expect(r).toMatchObject({ measured: 1, clipped: [expect.objectContaining({ selector: '#shown', clippedBy: expect.objectContaining({ selector: '#box' }) })] }),
    },
    {
      name: 'absolutely positioned label escaping non-containing overflow: hidden',
      html: '<div style="position: relative; width: 600px; height: 60px"><div style="width: 130px; height: 20px; overflow: hidden"><span id="label" style="position: absolute; left: 0; top: 0; white-space: nowrap">Absolutely positioned</span></div></div>',
      check: r => expect(r.clipped).toEqual([]),
    },
    {
      name: 'absolutely positioned label clipped by its containing overflow: hidden box',
      html: '<div id="wrap" style="position: relative; width: 175px; height: 20px; overflow: hidden"><span id="label" style="position: absolute; left: 0; top: 0; white-space: nowrap">Absolutely positioned</span></div>',
      check: r => expect(r.clipped).toEqual([expect.objectContaining({ selector: '#label', clippedBy: expect.objectContaining({ selector: '#wrap' }) })]),
    },
    {
      name: 'scroll container hides overflow without reporting clip or overlap',
      html: '<div id="scroller" style="width: 300px; height: 60px; overflow: auto"><p style="margin: 0">First line of text<br>Second line of text<br>Third line of text</p></div><span id="after" style="display: block; margin-top: -2px">Label right below the scroll box</span>',
      check: r => expect(r).toMatchObject({ clipped: [], overlaps: [] }),
    },
    {
      name: 'overflow: visible spills onto following label as overlap',
      html: '<div style="width: 300px; height: 60px"><p id="spill" style="margin: 0">First line of text<br>Second line of text<br>Third line of text</p></div><span id="after" style="display: block; margin-top: -2px">Label right below the box</span>',
      check: r => expect(r.overlaps).toEqual([expect.objectContaining({ selector: '#spill', otherSelector: '#after' })]),
    },
    {
      name: 'content-visibility: auto acts as clipping containing block',
      html: '<div id="wrap" style="content-visibility: auto; contain-intrinsic-size: 175px 20px; width: 175px; height: 20px"><span id="label" style="position: absolute; left: 0; top: 0; white-space: nowrap">Absolutely positioned</span></div>',
      options: { maxElements: 50, waitRaf: true },
      check: r => expect(r.clipped).toEqual([expect.objectContaining({ selector: '#label', clippedBy: expect.objectContaining({ selector: '#wrap' }) })]),
    },
    {
      name: 'overlap truncation counted when only baseline exceeds line limit',
      html: `<div style="height: 2300px; overflow: hidden"><div style="white-space: pre; font: 8px/1 sans-serif">${Array.from({ length: 250 }, (_, i) => `Line ${i + 1}`).join('\n')}</div></div>`,
      check: r => expect(r.overlapLinesTruncated).toBe(1),
    },
    {
      name: 'overflow on non-replaced inline box does not clip',
      html: '<div id="card" style="width: 200px; height: 40px; overflow: hidden"><p style="margin: 0"><span id="inline" style="overflow: hidden">A card with two lines of text that fits now.</span></p></div>',
      check: r => expect(r.clipped).toEqual([expect.objectContaining({ selector: '#inline', hiddenPercentBefore: 0, clippedBy: expect.objectContaining({ selector: '#card' }) })]),
    },
    {
      name: 'scrollable contain: paint box does not lose content',
      html: '<div style="contain: paint; overflow: auto; width: 300px; height: 40px"><p style="margin: 0">First line of text<br>Second line of text</p></div>',
      options: { maxElements: 50, waitRaf: true },
      check: r => expect(r).toMatchObject({ measured: 1, clipped: [] }),
    },
    {
      name: 'scrollable content-visibility: auto box does not lose content',
      html: '<div style="content-visibility: auto; contain-intrinsic-size: 300px 40px; overflow: auto; width: 300px; height: 40px"><p style="margin: 0">First line of text<br>Second line of text</p></div>',
      options: { maxElements: 50, waitRaf: true },
      check: r => expect(r).toMatchObject({ measured: 1, clipped: [] }),
    },
    {
      name: 'non-scrollable contain: paint box clips overflowing content',
      html: '<div id="box" style="contain: paint; width: 300px; height: 40px"><p style="margin: 0">First line of text<br>Second line of text</p></div>',
      check: r => expect(r.clipped).toEqual([expect.objectContaining({ clippedBy: expect.objectContaining({ selector: '#box' }) })]),
    },
  ])('measures CSS behavior: $name', async ({ html, options, check }) => {
    const { result } = await measure(html, options);
    check(result);
  });

  it.each(['text/html', 'application/xhtml+xml'])('skips form control text in a %s document', async contentType => {
    const page = await browser.newPage();
    await page.goto(`data:${contentType},<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Text</p><textarea>Value</textarea></body></html>`);
    const result = await page.evaluate(measureTextSpacing, {
      css: textSpacingCss(textSpacingLayerPrefix + 'skip'), maxElements: 10, maxOverlapLines: 200,
      maxNodes: 100, timeBudgetMs: 10_000, overrides: textSpacingOverrides,
    });
    expect(result.measured).toBe(1);
  });

  it('restores styles instead of returning partial counts when overlap comparison runs out of time', async () => {
    const page = await browser.newPage();
    await page.setContent('<span>First</span><span>Second</span>');
    await expect(page.evaluate(measureTextSpacing, {
      css: textSpacingCss(textSpacingLayerPrefix + 'timeout'), maxElements: 10, maxOverlapLines: 200,
      maxNodes: 100, timeBudgetMs: 10_000, frameTimeoutMs: 0, overrides: textSpacingOverrides,
    })).rejects.toThrow('timed out comparing overlaps');
    expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
  });

  it('stops at timeBudgetMs=0 and leaves page styles and non-tool sheets untouched', async () => {
    const { result, page } = await measure('<p id="p">Some text</p>', { timeBudgetMs: 0, keepPage: true });
    try {
      expect(result).toMatchObject({ stoppedEarly: 'time-limit', measured: 0, clipped: [], overlaps: [] });
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    } finally {
      await page.close();
    }

    const clean = await measure('<p id="p">Some text</p>', { keepPage: true });
    try {
      expect(await clean.page.evaluate(() => ({
        adopted: document.adoptedStyleSheets.length,
        letterSpacing: getComputedStyle(document.getElementById('p')!).letterSpacing,
        lineHeight: getComputedStyle(document.getElementById('p')!).lineHeight,
        marginBottom: getComputedStyle(document.getElementById('p')!).marginBottom,
      }))).toEqual({ adopted: 0, letterSpacing: 'normal', lineHeight: '19.2px', marginBottom: '16px' });
    } finally {
      await clean.page.close();
    }

    const sheetPage = await browser.newPage();
    await sheetPage.setContent('<p>x</p><div id="host"></div>');
    const layerName = `${textSpacingLayerPrefix}test`;
    await sheetPage.evaluate(layer => {
      const own = new CSSStyleSheet();
      own.replaceSync('p { color: red }');
      const theme = new CSSStyleSheet();
      theme.replaceSync(`@layer ${layer}-theme { * { letter-spacing: 1em } }`);
      document.adoptedStyleSheets = [own, theme];
      document.getElementById('host')!.attachShadow({ mode: 'open' }).adoptedStyleSheets = [theme];
    }, layerName);
    await sheetPage.evaluate(applyTextSpacing, textSpacingCss(layerName));
    await sheetPage.evaluate(removeTextSpacing, layerName);
    expect(await sheetPage.evaluate(() => [document.adoptedStyleSheets.length, document.getElementById('host')!.shadowRoot!.adoptedStyleSheets.length])).toEqual([2, 1]);
  });

  it.each([1, 2, 3])('uses the first %i visible lines in both phases, retaining sweep order and the first largest box', async maxLines => {
    const { result, page } = await measure(`
      <style>
        span { position: absolute; font: 20px/1 monospace; white-space: pre; left: 0; }
        .lower { top: 160px; }
        .upper { top: 0; }
      </style>
      <span class="lower" id="short-first">XX<br>XXXXXXXXXXXXXXXXXXXX</span>
      <span class="lower" id="moves-closer" style="left: calc(240px - 8lh)">x<br>x</span>
      <span class="upper" id="wide">XXXXXXXXXX<br>XXXXXXXXXX<br>XXXXXXXXXX</span>
      <span class="upper" id="moves-in" style="left: calc(1500px - 50lh)">xx<br>yyyy<br>zzzz</span>`, { maxOverlapLines: maxLines, keepPage: true });
    try {
      await page.evaluate(applyTextSpacing, textSpacingCss(textSpacingLayerPrefix + 'expected'));
      const boxes = await page.evaluate((cap: number) => {
        const rect = (id: string, line: number) => {
          const range = document.createRange();
          range.selectNodeContents(document.getElementById(id)!.childNodes[line * 2]);
          const { x, y, width, height } = range.getBoundingClientRect();
          const round = (n: number) => Math.round(n * 10) / 10;
          return { x: round(x), y: round(y), width: round(width), height: round(height) };
        };
        return { upper: rect('moves-in', cap === 1 ? 0 : 1), lower: rect('moves-closer', 0) };
      }, maxLines);
      const expected = [{ selector: '#wide', otherSelector: '#moves-in', overlap: boxes.upper }];
      if (maxLines === 1)
        expected.push({ selector: '#short-first', otherSelector: '#moves-closer', overlap: boxes.lower });
      expect(result.overlaps.map(({ selector, otherSelector, overlap }) => ({ selector, otherSelector, overlap }))).toEqual(expected);
      expect(result.overlapLinesTruncated).toBe([4, 2, 0][maxLines - 1]);
    } finally {
      await page.close();
    }
  });

  it('measures open shadow roots and applies overrides under strict inline-style CSP', async () => {
    const shadowPage = await browser.newPage();
    await shadowPage.setContent('<body style="font: 16px/1.2 sans-serif"><div id="host"></div></body>');
    await shadowPage.evaluate(() => {
      document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<div class="box" style="height: 18px; width: 300px; overflow: hidden"><span>Shadow text fits on one line</span></div>';
    });
    const shadowResult = await shadowPage.evaluate(measureTextSpacing, { css: textSpacingCss(`${textSpacingLayerPrefix}test`), maxElements: 50, maxOverlapLines: 200, maxNodes: 100_000, timeBudgetMs: 10_000, overrides: textSpacingOverrides });
    expect(shadowResult.clipped).toEqual([expect.objectContaining({ selector: '#host >>> div > span', clippedBy: expect.objectContaining({ selector: '#host >>> div' }) })]);

    const cspPage = await browser.newPage();
    await cspPage.route('http://csp.local/', route => route.fulfill({
      contentType: 'text/html',
      headers: { 'content-security-policy': 'default-src \'none\'; style-src \'self\'' },
      body: '<!doctype html><body><div id="card" style="height: 40px; width: 200px; overflow: hidden"><p style="margin: 0">A card with two lines of text that fits now.</p></div></body>',
    }));
    await cspPage.goto('http://csp.local/');
    const cspResult = await cspPage.evaluate(measureTextSpacing, { css: textSpacingCss(`${textSpacingLayerPrefix}test`), maxElements: 50, maxOverlapLines: 200, maxNodes: 100_000, timeBudgetMs: 10_000, overrides: textSpacingOverrides });
    expect(cspResult).toMatchObject({ blocked: [], measured: 1 });
  });
});

const fixtureOrigin = 'http://fixture.local';
const pageHtml = `<!doctype html>
<html lang="en"><head><title>Spacing</title></head>
<body style="font: 16px/1.2 sans-serif">
  <h1>Pricing</h1>
  <p>Plain paragraph text wraps without trouble.</p>
  <button id="buy" style="font: 16px sans-serif; width: 100px; height: 28px; padding: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis">Buy the plan</button>
  <iframe src="http://frame.local/" style="width: 400px; height: 120px; border: 0"></iframe>
</body></html>`;
const frameHtml = `<!doctype html><body style="font: 16px/1.2 sans-serif; margin: 0">
  <div id="tile" style="width: 220px; height: 40px; overflow: hidden"><p style="margin: 0">Two lines of text in a fixed-height tile.</p></div>
</body>`;

describe.skipIf(!hasBundledChromium)('audit_text_spacing tool end-to-end', () => {
  const browser = useChromiumBrowser();

  async function startBackend() {
    const outputDir = await makeTempDir('mcp-text-spacing-');
    const config = await resolveConfig({
      outputDir,
      browser: { browserName: 'chromium', isolated: true, launchOptions: { headless: true, chromiumSandbox: false }, contextOptions: { viewport: { width: 1000, height: 700 } } },
      timeouts: { settle: 0 },
    });
    const backend = new BrowserServerBackend(config, {
      createContext: async () => {
        const browserContext = await browser.get().newContext(config.browser.contextOptions);
        await browserContext.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.origin === fixtureOrigin && url.pathname === '/')
            return route.fulfill({ contentType: 'text/html', body: pageHtml });
          if (url.origin === fixtureOrigin && url.pathname === '/huge')
            return route.fulfill({ contentType: 'text/html', body: `<!doctype html><body><div style="display:none">${'<span></span>'.repeat(100_001)}</div><p>Visible text after the budget</p></body>` });
          if (url.origin === fixtureOrigin && url.pathname === '/blank')
            return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body><img alt="" src="data:,"></body>' });
          if (url.origin === 'http://frame.local')
            return route.fulfill({ contentType: 'text/html', body: frameHtml });
          return route.fulfill({ status: 404, body: '' });
        });
        return { browserContext, close: () => browserContext.close() };
      },
    });
    onTestFinished(async () => {
      backend.serverClosed();
      await Promise.all(browser.get().contexts().map(context => context.close()));
    });
    await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: 'text-spacing' });
    return backend;
  }

  it('reports clipped text across frames, writes report/screenshot, restores page, and fails clearly on unmeasurable pages and invalid args', async () => {
    const backend = await startBackend();
    expect((await backend.listTools()).map(tool => tool.name)).toContain('audit_text_spacing');
    expect((await backend.callTool('browser_navigate', { url: `${fixtureOrigin}/` })).isError).not.toBe(true);

    const result = await backend.callTool('audit_text_spacing', { screenshot: true });
    expect(result.isError).not.toBe(true);
    const text = firstTextBlock(result);
    expect(text).toContain('Text spacing overrides (WCAG 1.4.12): line-height 1.5, letter-spacing 0.12em, word-spacing 0.16em, paragraph spacing 2em');
    expect(text).toContain('text-clipped | 2');
    expect(text).toContain('[text-clipped] WCAG 1.4.12 — "Buy the plan" (#buy)');
    expect(text).toContain('Frame: http://frame.local/');

    const structured = result.structuredContent as any;
    expect(structured).toMatchObject({
      kind: 'audit_text_spacing',
      summary: { totalFindings: 2, countByCheck: { 'text-clipped': 2, 'text-overlap': 0 }, framesUnmeasured: 0, overridesNotApplied: 0 },
    });
    expect(structured.findings.map((finding: any) => [finding.selector, finding.frameUrl, finding.clip.clippedBy.selector])).toEqual([
      ['#buy', null, '#buy'],
      ['#tile > p', 'http://frame.local/', '#tile'],
    ]);

    const report = JSON.parse(await fs.promises.readFile(structured.report.path, 'utf-8'));
    expect(report).toMatchObject({ version: 'v1', totalFindings: 2, metadata: { overrides: textSpacingOverrides }, frames: { total: 2, unmeasured: [] }, cleanupFailures: [] });
    expect((await fs.promises.readFile(structured.screenshot.path)).subarray(1, 4).toString()).toBe('PNG');

    const evaluate = await backend.callTool('browser_evaluate', { function: '() => [document.adoptedStyleSheets.length, getComputedStyle(document.getElementById("buy")).letterSpacing]' });
    expect(firstTextBlock(evaluate).replace(/\s+/g, '')).toContain('[0,"normal"]');

    // Unmeasurable /blank and /huge pages fail truthfully instead of reporting clean
    await backend.callTool('browser_navigate', { url: `${fixtureOrigin}/blank` });
    const blank = await backend.callTool('audit_text_spacing', {});
    expect(blank.isError).toBe(true);
    expect(firstTextBlock(blank)).toContain('No visible text was found to measure');

    await backend.callTool('browser_navigate', { url: `${fixtureOrigin}/huge` });
    const huge = await backend.callTool('audit_text_spacing', {});
    expect(huge.isError).toBe(true);
    const hugeText = firstTextBlock(huge);
    expect(hugeText).toContain('Text spacing measurement stopped before any text was measured (main frame: more than 100000 elements), so nothing was evaluated');
    expect(hugeText).not.toContain('No visible text was found');

    await expect(backend.callTool('audit_text_spacing', { maxElements: 1.5 })).rejects.toThrow('expected int');
    await expect(backend.callTool('audit_text_spacing', { maxElements: 0 })).rejects.toThrow('maxElements');
  });
});
