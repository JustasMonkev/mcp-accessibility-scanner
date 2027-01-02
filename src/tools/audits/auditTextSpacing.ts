/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { measure } from '@/utils/telemetry';
import { truncateDataUrls } from '@/utils/dataUrl';
import { errorMessage } from '@/utils/log';
import { safeIsoTimestampForFileName } from '@/utils/fileUtils';
import { rejectAfterTimeout, settleWithin, withConcurrency } from '@/utils/timeout';
import { defineTabTool } from '@/tools/tool';
import { fileResource, renderCheckSummaryTable, reserveReportPath, writeJsonReport } from '@/tools/audits/report';
import {
  applyTextSpacing,
  measureTextSpacing,
  removeTextSpacing,
  textSpacingCss,
  textSpacingLayerPrefix,
  textSpacingOverrides,
  type TextSpacingClip,
  type TextSpacingClipper,
  type TextSpacingFrameMeasurement,
  type TextSpacingOverlap,
} from '@/tools/audits/textSpacingMeasurement';

import type { Frame, Page } from 'playwright-core';
import type { Tab } from '@/browser/tab';
import type { Response } from '@/response';

type TextSpacingFinding = {
  wcag: '1.4.12'; frameUrl: string | null; selector: string; text: string; problem: string; fix: string;
} & ({ check: 'text-clipped'; clip: Omit<TextSpacingClip, 'selector' | 'text'> } | { check: 'text-overlap'; overlap: Omit<TextSpacingOverlap, 'selector' | 'text'> });
type TextSpacingCheck = TextSpacingFinding['check'];
type FrameOutcome = { frame: Frame; frameUrl: string | null; measurement: TextSpacingFrameMeasurement | null; error: string | null; evaluation: Promise<unknown> };

const maxDiscoveryNodes = 100_000;
const cleanupTimeoutMs = 2_000;
const maxOverlapLines = 200;

const frameLabel = (frame: Frame): string | null => frame.parentFrame() === null ? null : truncateDataUrls(frame.url()) || 'about:blank';
const frameName = (frame: Frame) => frameLabel(frame) ?? 'main frame';
const frameTimeoutMs = (frame: Frame) => frame.parentFrame() === null ? 15_000 : 5_000;
const stoppedByDesc = (reason: NonNullable<TextSpacingFrameMeasurement['stoppedEarly']>) =>
  reason === 'time-limit' ? 'in-page time budget reached' : `more than ${maxDiscoveryNodes} elements`;
const firstErrorLine = (error: unknown) => errorMessage(error).split('\n')[0];

function clipperDescription(clipper: TextSpacingClipper): string {
  return [
    `overflow: ${clipper.overflowX === clipper.overflowY ? clipper.overflowX : `${clipper.overflowX} ${clipper.overflowY}`}`,
    ...(clipper.height !== 'auto' ? [`height: ${clipper.height}`] : []),
    ...(clipper.maxHeight !== 'none' ? [`max-height: ${clipper.maxHeight}`] : []),
    ...(clipper.whiteSpace === 'nowrap' || clipper.whiteSpace === 'pre' ? [`white-space: ${clipper.whiteSpace}`] : []),
    ...(clipper.textOverflow !== 'clip' ? [`text-overflow: ${clipper.textOverflow}`] : []),
    ...(clipper.lineClamp !== 'none' ? [`-webkit-line-clamp: ${clipper.lineClamp}`] : []),
  ].join(', ');
}

function clipFix(clipper: TextSpacingClipper | null): string {
  if (!clipper)
    return 'Let the text\'s container grow with its content instead of clipping it.';
  const steps = [
    ...(clipper.lineClamp !== 'none' ? ['drop the -webkit-line-clamp limit (or offer the full text another way)'] : []),
    ...(clipper.whiteSpace === 'nowrap' || clipper.whiteSpace === 'pre' || clipper.textOverflow !== 'clip' ? ['allow the text to wrap instead of truncating it on one line'] : []),
    ...(clipper.height !== 'auto' || clipper.maxHeight !== 'none' ? ['replace the fixed height/max-height with min-height so the box grows with its text'] : []),
    'or stop hiding the overflow (overflow: visible, or auto if a scrollbar is acceptable)',
  ];
  return `On ${clipper.selector}: ${steps.join('; ')}.`;
}

/** @public */
export function buildTextSpacingFindings(outcomes: { frameUrl: string | null; measurement: TextSpacingFrameMeasurement | null }[]): TextSpacingFinding[] {
  const findings: TextSpacingFinding[] = [];
  for (const { frameUrl, measurement } of outcomes) {
    if (!measurement)
      continue;
    for (const { selector, text, ...clip } of measurement.clipped) {
      const where = clip.clippedBy ? `, cut off by ${clip.clippedBy.selector === selector ? 'its own box' : clip.clippedBy.selector} (${clipperDescription(clip.clippedBy)})` : '';
      findings.push({
        check: 'text-clipped', wcag: '1.4.12', frameUrl, selector, text,
        problem: `"${text}" (${selector}) is ${clip.hiddenPercentAfter}% hidden with text spacing applied (${clip.hiddenPercentBefore}% before)${where}.`,
        fix: clipFix(clip.clippedBy), clip,
      });
    }
    for (const { selector, text, ...overlap } of measurement.overlaps) {
      findings.push({
        check: 'text-overlap', wcag: '1.4.12', frameUrl, selector, text,
        problem: `"${text}" (${selector}) overlaps "${overlap.otherText}" (${overlap.otherSelector}) with text spacing applied; they did not overlap before.`,
        fix: 'Let the text push surrounding content instead of overlapping it: avoid fixed heights and absolute positioning around text that can grow, and reserve space with min-height, padding or flex/grid gaps.',
        overlap,
      });
    }
  }
  return findings;
}

async function cleanupFrame(frame: Frame, layerName: string): Promise<boolean> {
  let ok = false;
  await settleWithin(frame.evaluate(removeTextSpacing, layerName).then(() => { ok = true; }), cleanupTimeoutMs);
  return ok;
}

async function measureFrame(frame: Frame, { maxElements, maxFindingsPerCheck }: z.output<typeof auditTextSpacingSchema>, css: string): Promise<FrameOutcome> {
  const frameUrl = frameLabel(frame);
  const timeoutMs = frameTimeoutMs(frame);
  const evaluation = frame.evaluate(measureTextSpacing, {
    css, maxElements, maxOverlapLines, maxOverlaps: maxFindingsPerCheck, maxNodes: maxDiscoveryNodes, frameTimeoutMs: timeoutMs,
    timeBudgetMs: frame.parentFrame() === null ? 10_000 : 3_000, overrides: textSpacingOverrides,
  });
  try {
    return { frame, frameUrl, measurement: await rejectAfterTimeout(evaluation, timeoutMs, `timed out after ${timeoutMs}ms`), error: null, evaluation };
  } catch (error) {
    return { frame, frameUrl, measurement: null, error: firstErrorLine(error), evaluation };
  }
}

async function captureWithOverrides(tab: Tab, outcomes: FrameOutcome[], sheet: { layerName: string; css: string }, cleanupFailures: string[]): Promise<{ path: string | null; error: string | null }> {
  const styled = outcomes.flatMap(outcome => outcome.measurement !== null ? [outcome.frame] : []);
  let path: string | null = null;
  let error: string | null = null;
  try {
    const applied = await Promise.all(styled.map(frame =>
      rejectAfterTimeout(frame.evaluate(applyTextSpacing, sheet.css), frameTimeoutMs(frame), 'timed out').then(() => true, () => false)));
    const unstyled = styled.flatMap((frame, index) => applied[index] ? [] : [frameName(frame)]);
    if (unstyled.length) {
      error = `the overrides could not be re-applied to ${unstyled.join(', ')}`;
    } else {
      await tab.saveFullPageScreenshot(`audit-text-spacing-${safeIsoTimestampForFileName()}.png`).then(
          file => { path = file; },
          captureError => { error = `the screenshot could not be captured (${firstErrorLine(captureError)})`; },
      );
    }
  } finally {
    for (const frame of styled) {
      if (!frame.isDetached() && !await cleanupFrame(frame, sheet.layerName))
        cleanupFailures.push(frameName(frame));
    }
  }
  return { path, error };
}

const auditTextSpacingSchema = z.object({
  maxElements: z.number().int().min(1).max(5000).default(1000).describe('Maximum visible text elements measured per frame; extra elements are reported as truncated.'),
  maxFindingsPerCheck: z.number().int().min(1).max(200).default(20).describe('Maximum findings listed per check; the full count is still reported.'),
  screenshot: z.boolean().default(false).describe('Also save a full-page screenshot of the page with the text spacing overrides applied.'),
  reportFile: z.string().optional().describe('Output JSON report file name.'),
});

const pageLocks = new WeakMap<Page, Promise<void>>();

async function runTextSpacingAudit(tab: Tab, params: z.output<typeof auditTextSpacingSchema>, response: Response, reportPath: string): Promise<void> {
  const layerName = `${textSpacingLayerPrefix}${randomUUID().replaceAll('-', '')}`;
  const css = textSpacingCss(layerName);
  const page = tab.page;
  const frames = page.frames();

  let completed = 0;
  const outcomes = await withConcurrency(frames, async frame => {
    const outcome = await measure('spacing.measure', () => measureFrame(frame, params, css), true);
    await response.reportProgress({ progress: ++completed, total: frames.length, message: `Measured text spacing in ${completed}/${frames.length} frame(s)` });
    return outcome;
  });

  const cleanupFailures = (await Promise.all(outcomes.filter(outcome => outcome.error !== null && !outcome.frame.isDetached()).map(async outcome => {
    let ended = false;
    await settleWithin(outcome.evaluation.finally(() => { ended = true; }), cleanupTimeoutMs);
    const cleaned = await cleanupFrame(outcome.frame, layerName);
    return ended && cleaned ? null : outcome.frameUrl ?? 'main frame';
  }))).filter(failure => failure !== null);

  const reloadWarning = cleanupFailures.length ? ` The page may still carry the spacing overrides (${cleanupFailures.join(', ')}): reload it.` : '';
  const main = outcomes.find(outcome => outcome.frame === page.mainFrame());
  if (!main?.measurement)
    throw new Error(`Text spacing could not be measured in the main frame (${main?.error ?? 'frame not found'}); nothing was evaluated.${reloadWarning}`);

  const sum = (key: 'candidates' | 'measured' | 'truncated' | 'stale' | 'overlapLinesTruncated' | 'paragraphsTruncated') =>
    outcomes.reduce((total, outcome) => total + (outcome.measurement?.[key] ?? 0), 0);
  const totals = { candidates: sum('candidates'), measured: sum('measured'), truncated: sum('truncated'), stale: sum('stale'), overlapLinesTruncated: sum('overlapLinesTruncated'), paragraphsTruncated: sum('paragraphsTruncated') };
  const partialFrames = outcomes.flatMap(outcome => outcome.measurement?.stoppedEarly ? [{ frameUrl: outcome.frameUrl ?? 'main frame', stoppedBy: outcome.measurement.stoppedEarly }] : []);
  if (totals.measured === 0) {
    if (partialFrames.length)
      throw new Error(`Text spacing measurement stopped before any text was measured (${partialFrames.map(entry => `${entry.frameUrl}: ${stoppedByDesc(entry.stoppedBy)}`).join('; ')}), so nothing was evaluated: the page is too large or slow to measure within audit_text_spacing's in-page budgets.${reloadWarning}`);
    if (totals.stale)
      throw new Error(`Every text element was removed from the page while it was being measured (the page re-rendered), so nothing was evaluated. Wait for the page to settle and run audit_text_spacing again.${reloadWarning}`);
    throw new Error(`No visible text was found to measure, so nothing was evaluated. Navigate to a page with rendered text (or wait for it to load) and run audit_text_spacing again.${reloadWarning}`);
  }

  const findings = buildTextSpacingFindings(outcomes);
  const countByCheck: Record<TextSpacingCheck, number> = {
    'text-clipped': outcomes.reduce((total, outcome) => total + (outcome.measurement?.clipped.length ?? 0), 0),
    'text-overlap': outcomes.reduce((total, outcome) => total + (outcome.measurement?.overlapCount ?? 0), 0),
  };
  const checks = Object.keys(countByCheck) as TextSpacingCheck[];
  const truncatedChecks = checks.filter(check => countByCheck[check] > params.maxFindingsPerCheck);
  const listedFindings = checks.flatMap(check => findings.filter(finding => finding.check === check).slice(0, params.maxFindingsPerCheck));
  const blocked = outcomes.flatMap(outcome => (outcome.measurement?.blocked ?? []).map(entry => ({ ...entry, frameUrl: outcome.frameUrl })));
  const unmeasuredFrames = outcomes.flatMap(outcome => outcome.error === null ? [] : [{ frameUrl: outcome.frameUrl ?? 'main frame', error: outcome.error }]);
  const { path: screenshotPath, error: screenshotError } = params.screenshot ? await captureWithOverrides(tab, outcomes, { layerName, css }, cleanupFailures) : { path: null, error: null };
  if (screenshotPath)
    response.deleteFileOnError(screenshotPath);

  const totalFindings = countByCheck['text-clipped'] + countByCheck['text-overlap'];
  const report = {
    version: 'v1',
    metadata: { url: tab.url(), options: params, overrides: textSpacingOverrides, generatedAt: new Date().toISOString() },
    elements: totals,
    frames: { total: frames.length, unmeasured: unmeasuredFrames, partial: partialFrames },
    overridesNotApplied: { count: blocked.length, elements: blocked },
    cleanupFailures, screenshotError, countByCheck, totalFindings, truncatedChecks, findings: listedFindings,
  };
  const reportResource = await writeJsonReport(response, reportPath, report, {
    name: 'audit-text-spacing-report',
    title: 'Audit text spacing JSON report',
    description: 'JSON report for text clipped or overlapping under the WCAG 1.4.12 text spacing overrides.',
  });
  const screenshotResource = screenshotPath ? fileResource(response, screenshotPath, {
    name: 'audit-text-spacing-screenshot',
    title: 'Page with text spacing overrides applied',
    description: 'Full-page screenshot taken while the WCAG 1.4.12 text spacing overrides were applied.',
    mimeType: 'image/png',
  }) : null;

  response.addCode('// Applied the WCAG 1.4.12 text spacing overrides, compared text geometry before and after, then removed them.');
  response.addResult([
    `Text spacing overrides (WCAG 1.4.12): line-height ${textSpacingOverrides.lineHeight}, letter-spacing ${textSpacingOverrides.letterSpacingEm}em, word-spacing ${textSpacingOverrides.wordSpacingEm}em, paragraph spacing ${textSpacingOverrides.paragraphSpacingEm}em`,
    `Text elements measured: ${totals.measured}${totals.truncated ? ` (truncated: ${totals.truncated} more visible text elements were not measured${partialFrames.length ? '' : '; raise maxElements'})` : ''}`,
    ...(partialFrames.length ? [`WARNING: measurement stopped early in ${partialFrames.length} frame(s), so coverage is partial and findings cover only the elements measured:`, ...partialFrames.map(entry => `- ${entry.frameUrl}: ${stoppedByDesc(entry.stoppedBy)}`)] : []),
    ...(totals.paragraphsTruncated ? [`WARNING: paragraph spacing was not verified on ${totals.paragraphsTruncated} paragraph(s) past maxElements.`] : []),
    ...(totals.overlapLinesTruncated ? [`WARNING: ${totals.overlapLinesTruncated} element(s) have more than ${maxOverlapLines} text lines; overlap was checked on their first ${maxOverlapLines} lines only (clipping was checked on every line).`] : []),
    ...(totals.stale ? [`WARNING: ${totals.stale} element(s) were removed from the page while it was being measured and were not evaluated; re-run once the page is stable.`] : []),
    ...(unmeasuredFrames.length ? [`WARNING: ${unmeasuredFrames.length} frame(s) could not be measured and contribute no findings:`, ...unmeasuredFrames.map(entry => `- ${entry.frameUrl}: ${entry.error}`)] : []),
    ...(blocked.length ? [`WARNING: the overrides did not take effect on ${blocked.length} element(s) (the page's own styles, e.g. inline !important, won the cascade over this tool's author-level stylesheet), so the audit did not cover the full text spacing there. A user stylesheet's !important rules outrank author !important, so this is a coverage gap, not proof that users cannot adjust spacing:`, ...blocked.slice(0, 20).map(entry => `- ${entry.selector}${entry.frameUrl ? ` [frame ${entry.frameUrl}]` : ''}: ${entry.properties.join(', ')}${entry.inlineImportant.length ? ` (inline !important: ${entry.inlineImportant.join(', ')})` : ''}`), ...(blocked.length > 20 ? [`- ... ${blocked.length - 20} more in the JSON report`] : [])] : []),
    ...(screenshotError ? [`WARNING: no screenshot was saved: ${screenshotError}.`] : []),
    ...(cleanupFailures.length ? [`WARNING: the spacing overrides could not be removed from ${cleanupFailures.join(', ')}; reload the page before further testing.`] : []),
    ...renderCheckSummaryTable(totalFindings, countByCheck, truncatedChecks, params.maxFindingsPerCheck),
    '',
    ...(listedFindings.length
      ? listedFindings.map(finding => `- [${finding.check}] WCAG ${finding.wcag} — ${finding.problem}\n  Fix: ${finding.fix}\n  Selector: ${finding.selector}${finding.frameUrl ? `\n  Frame: ${finding.frameUrl}` : ''}`)
      : ['- No new overlap or significant increase in clipping was detected in the measured text. This is a heuristic result, not a WCAG 1.4.12 pass: check the screenshot or the page for lost meaning or function.']),
    '',
    `JSON report: ${reportResource.path}`,
    ...(screenshotResource ? [`Screenshot (overrides applied): ${screenshotResource.path}`] : []),
  ].join('\n'), {
    kind: 'audit_text_spacing',
    report: reportResource,
    screenshot: screenshotResource,
    page: { url: tab.url() },
    summary: {
      elementsCandidates: totals.candidates,
      elementsMeasured: totals.measured,
      elementsTruncated: totals.truncated,
      elementsStale: totals.stale,
      elementsOverlapLinesTruncated: totals.overlapLinesTruncated,
      framesUnmeasured: unmeasuredFrames.length,
      framesPartial: partialFrames.length,
      paragraphsTruncated: totals.paragraphsTruncated,
      overridesNotApplied: blocked.length,
      totalFindings,
      countByCheck,
      truncatedChecks,
    },
    findings: listedFindings,
    reportUri: reportResource.uri,
  });
}

const auditTextSpacing = defineTabTool({
  capability: 'core',
  schema: {
    name: 'audit_text_spacing',
    title: 'Audit text spacing (WCAG 1.4.12)',
    description: 'Apply the WCAG 1.4.12 text spacing overrides (line-height 1.5, letter-spacing 0.12em, word-spacing 0.16em, paragraph spacing 2em) and report text that becomes clipped or overlapping. The page is restored afterwards.',
    inputSchema: auditTextSpacingSchema,
    type: 'readOnly',
  },
  handle: async (tab, params, response) => {
    const reportPath = await reserveReportPath(tab.context, response, params.reportFile, 'audit-text-spacing');
    const previous = pageLocks.get(tab.page);
    const { promise: current, resolve: release } = Promise.withResolvers<void>();
    pageLocks.set(tab.page, current);
    await previous;
    try {
      await runTextSpacingAudit(tab, params, response, reportPath);
    } finally {
      release();
      if (pageLocks.get(tab.page) === current)
        pageLocks.delete(tab.page);
    }
  },
});

export default [auditTextSpacing];
