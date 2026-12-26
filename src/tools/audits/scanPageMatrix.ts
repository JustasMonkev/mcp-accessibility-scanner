import { z } from 'zod';
import type { Page } from 'playwright-core';
import { observations, measure } from '@/utils/telemetry';
import { rejectOnAbort } from '@/utils/timeout';
import { logUnhandledError } from '@/utils/log';
import { defineTabTool } from '@/tools/tool';
import { reserveReportPath, writeJsonReport } from '@/tools/audits/report';
import {
  assertRuleOptionsValid,
  axeReportOptions,
  axeScanOptions,
  axeScanSchema,
  prepareAxeResults,
  runAxeScan,
  summarizeAxeViolations,
  unscannedFrameLines,
  type AxeNode,
} from '@/tools/audits/axe';

import type { ModalState, Tab } from '@/browser/tab';
import type { Context } from '@/browser/context';
import type { Response } from '@/response';

const variantSchema = z.object({
  name: z.string().min(1).describe('Variant name.'),
  viewport: z.object({ width: z.number().int().min(1), height: z.number().int().min(1) }).optional(),
  media: z.object({
    colorScheme: z.enum(['light', 'dark']).optional(),
    forcedColors: z.enum(['active', 'none']).optional(),
    contrast: z.enum(['more', 'no-preference']).optional(),
    reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
  }).optional(),
  zoomPercent: z.number().int().min(50).max(400).optional(),
});

const defaultVariants: Variant[] = [
  { name: 'baseline' },
  { name: 'mobile', viewport: { width: 375, height: 812 } },
  { name: 'desktop', viewport: { width: 1280, height: 720 } },
  { name: 'forced-colors', media: { forcedColors: 'active', contrast: 'more' } },
  { name: 'reduced-motion', media: { reducedMotion: 'reduce' } },
  { name: 'zoom-200', zoomPercent: 200 },
];

const scanPageMatrixSchema = z.object({
  variants: z.array(variantSchema).min(1).optional().describe('Variant list to run. Defaults to baseline/mobile/desktop/forced-colors/reduced-motion/zoom-200.'),
  includeIncomplete: z.boolean().default(true).describe('Also report Axe "incomplete" results per variant — checks Axe could not decide automatically.'),
  waitAfterApplyMs: z.number().int().min(0).max(5000).default(250).describe('Wait after applying each variant before scanning.'),
  reloadBetweenVariants: z.boolean().default(false).describe('Reload page between variants.'),
  ...axeScanSchema.shape,
});

type Variant = z.output<typeof variantSchema>;
type ScanPageMatrixParams = z.output<typeof scanPageMatrixSchema>;
type VariantMedia = NonNullable<Variant['media']>;
type MediaState = { [K in keyof VariantMedia]-?: NonNullable<VariantMedia[K]> | null };
type PageState = { viewport: { width: number; height: number } | null; zoom: { value: string; priority: string }; media: MediaState };
type TargetDifference = { count: number; samples: AxeNode['target'][] };
type DialogPhase = { variant: string } | 'capture' | 'finishing' | 'restore';
type VariantScan = Awaited<ReturnType<typeof scanVariant>>;
type VariantResult = VariantScan['result'];

async function capturePageState(page: Page): Promise<PageState> {
  const viewport = page.viewportSize();
  const state = await page.evaluate((): Pick<PageState, 'zoom' | 'media'> => {
    const first = <T extends string>(feature: string, values: T[]): T | null =>
      values.find(value => matchMedia(`(${feature}: ${value})`).matches) ?? null;
    return {
      zoom: { value: document.documentElement.style.getPropertyValue('zoom'), priority: document.documentElement.style.getPropertyPriority('zoom') },
      media: {
        colorScheme: first('prefers-color-scheme', ['dark', 'light']),
        forcedColors: first('forced-colors', ['active']) ?? 'none',
        reducedMotion: first('prefers-reduced-motion', ['reduce']) ?? 'no-preference',
        contrast: first('prefers-contrast', ['more', 'no-preference']),
      },
    };
  });
  return { viewport, ...state };
}

function computeDiffFromBaseline(baselineCounts: Record<string, number>, variantCounts: Record<string, number>) {
  const newViolationIds: string[] = [];
  const resolvedViolationIds: string[] = [];
  const changedCounts: Record<string, { baseline: number; variant: number }> = {};
  for (const id of new Set([...Object.keys(baselineCounts), ...Object.keys(variantCounts)])) {
    const baseline = baselineCounts[id] ?? 0;
    const variant = variantCounts[id] ?? 0;
    if (!baseline && variant)
      newViolationIds.push(id);
    else if (baseline && !variant)
      resolvedViolationIds.push(id);
    if (baseline !== variant)
      changedCounts[id] = { baseline, variant };
  }
  return { newViolationIds: newViolationIds.sort(), resolvedViolationIds: resolvedViolationIds.sort(), changedCounts };
}

async function applyPageState(page: Page, state: PageState, signal: AbortSignal | undefined, reload = false) {
  signal?.throwIfAborted();
  if (state.viewport)
    await page.setViewportSize(state.viewport);
  signal?.throwIfAborted();
  await page.emulateMedia(state.media);
  signal?.throwIfAborted();
  if (reload) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    signal?.throwIfAborted();
  }
  await page.evaluate(({ value, priority }) => { document.documentElement.style.setProperty('zoom', value, priority); }, state.zoom);
}

const dialogPhaseWhere = { finishing: 'after the last variant was scanned', restore: 'while the original state was being restored' };

function watchForDialog(tab: Tab, context: Context) {
  const controller = new AbortController();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  let dialog: ModalState | undefined;
  const interruption = (phase: DialogPhase): Error => {
    if (phase === 'capture')
      return new Error(['The page opened a dialog while the matrix scan was reading its original viewport, media and zoom, so the scan stopped before applying any variant; the page was not changed.', ...tab.modalStatesMarkdown()].join('\n'));
    const where = typeof phase === 'object' ? `during variant "${phase.variant}"` : dialogPhaseWhere[phase];
    const teardown = context.hasTool('browser_close') ? ' Closing the browser with browser_close cancels the restore instead.' : '';
    return new Error([`The page opened a dialog ${where} that the matrix scan does not answer, so the scan stopped. The paused page cannot be restored until the dialog closes; the server will attempt to restore the original viewport, media and zoom once it does, so verify them before continuing.${teardown}`, ...tab.modalStatesMarkdown()].join('\n'));
  };
  const onModalState = (state: ModalState) => {
    if (state.type !== 'dialog' || dialog)
      return;
    dialog = state;
    controller.abort(new Error('A dialog interrupted the matrix scan.'));
    open();
  };
  tab.on('modalState', onModalState);
  const present = tab.modalStates().find(state => state.type === 'dialog');
  if (present)
    onModalState(present);
  return {
    signal: controller.signal,
    interruption,
    guard: async <T>(work: Promise<T>, phase: DialogPhase): Promise<T> => {
      const outcome = await Promise.race([work.then(value => ({ value })), opened]).catch((error: unknown) => {
        if (!dialog)
          throw error;
      });
      if (dialog)
        throw interruption(phase);
      return (outcome as { value: T }).value;
    },
    dispose: () => tab.off('modalState', onModalState),
  };
}

async function scanVariant(tab: Tab, variant: Variant, original: PageState, params: ScanPageMatrixParams, signal?: AbortSignal) {
  const media: MediaState = {
    colorScheme: variant.media?.colorScheme ?? original.media.colorScheme,
    forcedColors: variant.media?.forcedColors ?? original.media.forcedColors,
    contrast: variant.media?.contrast ?? original.media.contrast,
    reducedMotion: variant.media?.reducedMotion ?? original.media.reducedMotion,
  };
  await applyPageState(tab.page, {
    viewport: variant.viewport ?? original.viewport,
    media,
    zoom: variant.zoomPercent !== undefined ? { value: `${variant.zoomPercent}%`, priority: 'important' } : original.zoom,
  }, signal, params.reloadBetweenVariants);
  await rejectOnAbort(() => measure('page.ready', () => tab.waitForTimeout(params.waitAfterApplyMs), true), signal);
  signal?.throwIfAborted();
  if (variant.zoomPercent !== undefined) {
    await tab.page.evaluate(requested => {
      const zoom = getComputedStyle(document.documentElement).getPropertyValue('zoom');
      const percent = zoom.endsWith('%') ? Number.parseFloat(zoom) : Number(zoom) * 100;
      if (!Number.isFinite(percent) || Math.abs(percent - requested) > 0.001)
        throw new Error(`Could not apply ${requested}% zoom: computed zoom is ${zoom || 'unsupported'}.`);
    }, variant.zoomPercent);
    signal?.throwIfAborted();
  }
  const axeResult = await runAxeScan(tab.page, axeScanOptions(params));
  signal?.throwIfAborted();
  const violations = prepareAxeResults(axeResult.violations, params.maxNodesPerViolation);
  const summary = summarizeAxeViolations(violations.deduped);
  await observations.getStore()?.page(tab.page, false, summary);
  return {
    targetKeysByRule: new Map(violations.deduped.map(({ id, nodes }) => [id, new Set(nodes.map(node => JSON.stringify(node.target)))])),
    incompleteRuleIds: axeResult.incomplete.map(result => result.id),
    result: {
      name: variant.name,
      url: axeResult.url,
      applied: { viewport: variant.viewport ?? null, media, zoomPercent: variant.zoomPercent ?? null },
      summary,
      ruleWarning: axeResult.ruleWarning,
      unscannedFrames: axeResult.unscannedFrames,
      violations: violations.trimmed,
      incomplete: params.includeIncomplete ? prepareAxeResults(axeResult.incomplete, params.maxNodesPerViolation).trimmed : [],
      nodeCountByRuleId: summary.byRuleId,
      comparisonIncompleteRuleIds: [] as string[],
      targetChangesFromBaseline: null as Record<string, { added: TargetDifference; removed: TargetDifference }> | null,
      diffFromBaseline: null as ReturnType<typeof computeDiffFromBaseline> | null,
    },
  };
}

function targetDifference(keys: Set<string> | undefined, other: Set<string> | undefined, sampleLimit: number): TargetDifference {
  const samples: AxeNode['target'][] = [];
  let count = 0;
  for (const key of keys ?? []) {
    if (!other?.has(key) && ++count <= sampleLimit)
      samples.push(JSON.parse(key) as AxeNode['target']);
  }
  return { count, samples };
}

function compareWithBaseline(baseline: VariantScan, variant: VariantScan, sampleLimit: number) {
  const { result } = variant;
  const violatedRuleIds = new Set([...baseline.targetKeysByRule.keys(), ...variant.targetKeysByRule.keys()]);
  result.comparisonIncompleteRuleIds = [...new Set([...baseline.incompleteRuleIds, ...variant.incompleteRuleIds])]
      .filter(id => violatedRuleIds.has(id)).sort();
  if (result.ruleWarning || baseline.result.ruleWarning || result.url !== baseline.result.url || result.unscannedFrames.length || baseline.result.unscannedFrames.length || result.comparisonIncompleteRuleIds.length)
    return;
  result.diffFromBaseline = computeDiffFromBaseline(baseline.result.nodeCountByRuleId, result.nodeCountByRuleId);
  result.targetChangesFromBaseline = {};
  if (variant === baseline)
    return;
  for (const id of violatedRuleIds) {
    const added = targetDifference(variant.targetKeysByRule.get(id), baseline.targetKeysByRule.get(id), sampleLimit);
    const removed = targetDifference(baseline.targetKeysByRule.get(id), variant.targetKeysByRule.get(id), sampleLimit);
    if (added.count || removed.count)
      result.targetChangesFromBaseline[id] = { added, removed };
  }
}

async function scanVariants(
  run: { tab: Tab; variants: Variant[]; original: PageState; params: ScanPageMatrixParams; response: Response; dialog: ReturnType<typeof watchForDialog>; signal?: AbortSignal; canceled: AbortSignal },
  trackRestore: (restore: Promise<void>) => void
): Promise<VariantResult[]> {
  const { tab, variants, original, params, response, dialog, signal, canceled } = run;
  const scanSignal = AbortSignal.any(signal ? [signal, dialog.signal, canceled] : [dialog.signal, canceled]);
  let inFlight: Promise<unknown> = Promise.resolve();
  const variantResults: VariantResult[] = [];
  let baseline: VariantScan | undefined;
  let restoredInCall = false;
  try {
    for (const [index, variant] of variants.entries()) {
      const scanning = measure('variant.scan', () => scanVariant(tab, variant, original, params, scanSignal), true);
      inFlight = scanning;
      const scan = await dialog.guard(scanning, { variant: variant.name });
      scanSignal.throwIfAborted();
      baseline ??= scan;
      compareWithBaseline(baseline, scan, params.maxNodesPerViolation);
      variantResults.push(scan.result);
      await dialog.guard(response.reportProgress({
        progress: variantResults.length,
        total: variants.length,
        message: `Scanned variant ${variantResults.length}/${variants.length}: ${variant.name}`,
      }), index === variants.length - 1 ? 'finishing' : { variant: variant.name });
    }
  } finally {
    const restore = inFlight.catch(() => {}).then(() => applyPageState(tab.page, original, canceled));
    trackRestore(restore);
    if (!dialog.signal.aborted) {
      await dialog.guard(restore, 'restore');
      restoredInCall = true;
    }
  }
  if (!restoredInCall)
    throw dialog.interruption('finishing');
  return variantResults;
}

function renderMatrixTable(variantResults: VariantResult[], includeIncomplete: boolean, reportPath: string): string {
  const baselineMissedFrames = !!variantResults[0]?.unscannedFrames.length;
  const ruleWarning = variantResults.find(result => result.ruleWarning)?.ruleWarning;
  const unscanned = variantResults.flatMap(result => result.unscannedFrames.length ? [`${result.name}: ${result.unscannedFrames.join(', ')}`] : []);
  return [
    ...(ruleWarning ? [ruleWarning, ''] : []),
    ...unscannedFrameLines(unscanned, {
      unit: 'variant(s)',
      trailingLines: ['Baseline deltas are reported as "n/a" wherever the two scans did not cover the same documents.', ''],
    }),
    'Variant | Violations | Nodes | Incomplete | Top new vs baseline | Rules with changed target paths',
    '--- | --- | --- | --- | --- | ---',
    ...variantResults.map(result => {
      const reasons = [
        ...(result.ruleWarning || variantResults[0].ruleWarning ? ['no rules ran'] : []),
        ...(result.url !== variantResults[0].url ? ['page URL differs from baseline'] : []),
        ...(result.unscannedFrames.length || baselineMissedFrames ? ['coverage differs'] : []),
        ...(result.comparisonIncompleteRuleIds.length ? [`incomplete checks: ${result.comparisonIncompleteRuleIds.join(', ')}`] : []),
      ];
      const topNew = result.diffFromBaseline ? result.diffFromBaseline.newViolationIds.slice(0, 5).join(', ') || '-' : `n/a (${reasons.join('; ')})`;
      const changedTargets = result.targetChangesFromBaseline ? Object.keys(result.targetChangesFromBaseline).length : 'n/a';
      return `${result.name} | ${result.summary.totalRules} | ${result.summary.totalNodes} | ${includeIncomplete ? String(result.incomplete.length) : '-'} | ${topNew} | ${changedTargets}`;
    }),
    '',
    `JSON report: ${reportPath}`,
  ].join('\n');
}

const scanPageMatrix = defineTabTool({
  capability: 'core',
  schema: {
    name: 'scan_page_matrix',
    title: 'Scan accessibility variants',
    description: 'Run accessibility scans across viewport/media/zoom variants and compare with baseline.',
    inputSchema: scanPageMatrixSchema,
    type: 'destructive',
  },
  exclusive: true,

  handle: async (tab, params, response, signal) => {
    signal?.throwIfAborted();
    assertRuleOptionsValid(axeScanOptions(params));
    const context = response.context;
    const reportPath = await reserveReportPath(context, response, params.reportFile, 'scan-matrix');
    const variants = params.variants ?? defaultVariants;
    const claim = context.claimPage('scan_page_matrix', tab.page);
    const dialog = watchForDialog(tab, context);
    let restored: Promise<void> = Promise.resolve();
    let variantResults: VariantResult[];
    try {
      const original = await dialog.guard(capturePageState(tab.page), 'capture');
      if (!original.viewport && variants.some(variant => variant.viewport))
        throw new Error('Viewport variants require a configured viewport (for example --viewport-size=1280,720). Native viewport sizing cannot be restored; use variants without viewport changes on this tab.');
      signal?.throwIfAborted();
      variantResults = await scanVariants({ tab, variants, original, params, response, dialog, signal, canceled: claim.canceled }, restorePromise => { restored = restorePromise; });
    } finally {
      dialog.dispose();
      context.holdExclusiveUntil('scan_page_matrix', restored);
      void restored.catch(error => {
        if (!claim.canceled.aborted)
          logUnhandledError(error);
      }).finally(claim.release);
    }

    signal?.throwIfAborted();
    const baseline = variantResults[0];
    const report = {
      version: 'v2',
      metadata: {
        url: baseline.url,
        baselineVariant: baseline.name,
        options: { ...axeReportOptions(params), waitAfterApplyMs: params.waitAfterApplyMs, reloadBetweenVariants: params.reloadBetweenVariants },
        generatedAt: new Date().toISOString(),
      },
      variants: variantResults.map(({ url, ...rest }) => ({ ...rest, differentPageUrl: url === baseline.url ? null : url })),
    };
    response.deleteFileOnError(reportPath);
    const reportResource = await writeJsonReport(response, reportPath, report, {
      name: 'scan-page-matrix-report',
      title: 'Scan page matrix JSON report',
      description: 'JSON report containing per-variant Axe results and baseline deltas.',
    });
    signal?.throwIfAborted();
    response.addCode('// Applied viewport/media/zoom variants and compared Axe deltas against baseline.');
    response.addResult(renderMatrixTable(variantResults, params.includeIncomplete, reportResource.path), {
      kind: 'scan_page_matrix',
      version: 'v2',
      report: reportResource,
      page: { url: report.metadata.url },
      baselineVariant: report.metadata.baselineVariant,
      variants: report.variants.map(variant => ({
        name: variant.name,
        differentPageUrl: variant.differentPageUrl,
        totalViolations: variant.summary.totalRules,
        totalNodes: variant.summary.totalNodes,
        totalIncomplete: params.includeIncomplete ? variant.incomplete.length : null,
        ruleWarning: variant.ruleWarning,
        unscannedFrames: variant.unscannedFrames,
        comparisonIncompleteRuleIds: variant.comparisonIncompleteRuleIds,
        newViolationIds: variant.diffFromBaseline?.newViolationIds ?? null,
        resolvedViolationIds: variant.diffFromBaseline?.resolvedViolationIds ?? null,
        changedRuleIds: variant.diffFromBaseline ? Object.keys(variant.diffFromBaseline.changedCounts) : null,
        changedTargetRuleIds: variant.targetChangesFromBaseline ? Object.keys(variant.targetChangesFromBaseline).sort() : null,
        reportUri: reportResource.uri,
      })),
    });
  },
});

export default [scanPageMatrix];
