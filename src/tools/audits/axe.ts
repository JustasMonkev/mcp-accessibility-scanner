import axe from 'axe-core/axe.min.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { measure } from '@/utils/telemetry';
import { truncateDataUrls } from '@/utils/dataUrl';
import { rejectAfterTimeout, withConcurrency } from '@/utils/timeout';

import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';

declare global {
  interface Window {
    axe?: typeof axe;
    __mcpAccessibilityScannerAxe?: typeof axe;
    __mcpAccessibilityScannerAxeReady?: string;
  }
}

const axeTagValues = [
  'wcag2a', 'wcag2aa', 'wcag2aaa', 'wcag21a', 'wcag21aa', 'wcag21aaa',
  'wcag22a', 'wcag22aa', 'wcag22aaa', 'section508', 'cat.aria', 'cat.color',
  'cat.forms', 'cat.keyboard', 'cat.language', 'cat.name-role-value',
  'cat.parsing', 'cat.semantics', 'cat.sensory-and-visual-cues',
  'cat.structure', 'cat.tables', 'cat.text-alternatives', 'cat.time-and-media',
  'best-practice', 'experimental',
] as const;

type AxeTag = (typeof axeTagValues)[number];
const defaultAxeTags: readonly AxeTag[] = axeTagValues.filter(tag => tag.startsWith('wcag') || tag === 'section508');

export type AxeNode = { target: axe.NodeResult['target']; html: string; failureSummary: string | null };
export type AxeViolation = { id: string; impact: axe.ImpactValue | null | undefined; tags: string[]; help: string; helpUrl: string; description: string; nodes: AxeNode[] };
export type AxeScanResult = { url: string; violations: AxeViolation[]; incomplete: AxeViolation[]; passes: number; inapplicable: number; unscannedFrames: string[]; ruleWarning?: string };
export type AxeScanOptions = { includeIncomplete?: boolean; tags?: readonly AxeTag[]; rules?: readonly string[]; disableRules?: readonly string[]; include?: readonly string[]; exclude?: readonly string[] };

export const axeFilters = {
  includeSelectors: z.array(z.string().min(1)).optional().describe('CSS selectors to restrict the scan to, e.g. ["#checkout-form"]. Omit to scan the whole page. Each selector may match multiple elements.'),
  excludeSelectors: z.array(z.string().min(1)).optional().describe('CSS selectors to exclude from the scan, e.g. ["#cookie-banner", "iframe.chat-widget"]. Applied after includeSelectors, so it can carve regions out of an included subtree.'),
  withRules: z.array(z.string().min(1)).min(1).optional().describe('Run only these Axe rule ids, e.g. ["color-contrast", "image-alt"]. Axe can run a rule list or a tag list but never both, so setting withRules ignores violationsTag entirely. Unknown rule ids are rejected rather than silently skipped, and so is an empty list — omit the option to scan by tags instead.'),
  disableRules: z.array(z.string().min(1)).optional().describe('Axe rule ids to skip, e.g. ["color-contrast"]. Unlike withRules this narrows whatever is already selected, so it applies to violationsTag and withRules alike. Disabling every rule in withRules is an error, not an empty scan. Unknown rule ids are rejected rather than silently skipped.'),
};

export const axeScanSchema = z.object({
  violationsTag: z.array(z.enum(axeTagValues)).min(1).default([...defaultAxeTags]).describe('Axe tags to include in scans.'),
  maxNodesPerViolation: z.number().int().min(1).max(50).default(10).describe('Maximum nodes kept per violation in the report.'),
  reportFile: z.string().optional().describe('Output JSON report file name.'),
  ...axeFilters,
});

type ScanParams = z.output<typeof axeScanSchema> & { includeIncomplete: boolean };

export const axeReportOptions = ({ violationsTag, includeIncomplete, includeSelectors, excludeSelectors, withRules, disableRules, maxNodesPerViolation }: ScanParams) => ({
  violationsTag,
  includeIncomplete,
  includeSelectors: includeSelectors ?? null,
  excludeSelectors: excludeSelectors ?? null,
  withRules: withRules ?? null,
  disableRules: disableRules ?? null,
  maxNodesPerViolation,
});

export const axeScanOptions = (params: ScanParams): AxeScanOptions =>
  ({ includeIncomplete: params.includeIncomplete, tags: params.violationsTag, rules: params.withRules, disableRules: params.disableRules, include: params.includeSelectors, exclude: params.excludeSelectors });

let knownRuleIds: Set<string> | undefined;

export function assertRuleOptionsValid(options: Pick<AxeScanOptions, 'rules' | 'disableRules'>): string[] {
  if (options.rules && !options.rules.length)
    throw new Error('withRules is an empty list, which would silently fall back to scanning the full tag set. Omit withRules to scan by tags, or name at least one rule id.');
  for (const [label, ids] of [['withRules', options.rules ?? []], ['disableRules', options.disableRules ?? []]] as const) {
    if (!ids.length)
      continue;
    const known = knownRuleIds ??= new Set(axe.getRules().map(rule => rule.ruleId));
    const unknown = ids.filter(id => !known.has(id));
    if (unknown.length)
      throw new Error(`Unknown Axe rule id(s) in ${label}: ${unknown.join(', ')}. See https://dequeuniversity.com/rules/axe/ for valid ids.`);
  }
  if (!options.rules?.length)
    return [];
  const disabled = new Set(options.disableRules ?? []);
  const rules = options.rules.filter(rule => !disabled.has(rule));
  if (!rules.length)
    throw new Error(`disableRules disabled every rule in withRules (${options.rules.join(', ')}), leaving nothing to scan.`);
  return rules;
}

async function assertScopeSelectorsResolve(page: Page, include: readonly string[], exclude: readonly string[]) {
  if (!include.length && !exclude.length)
    return;
  const counts = await page.evaluate(list => list.map(selector => {
    try { return document.querySelectorAll(selector).length; } catch { return -1; }
  }), [...include, ...exclude]);
  for (const [label, list, offset] of [['includeSelectors', include, 0], ['excludeSelectors', exclude, include.length]] as const) {
    const invalid = list.filter((_, i) => counts[offset + i] === -1);
    if (invalid.length)
      throw new Error(`Invalid CSS in ${label}: ${invalid.join(', ')}`);
  }
  const unmatched = include.filter((_, i) => counts[i] === 0);
  if (unmatched.length)
    throw new Error(`No elements matched includeSelectors: ${unmatched.join(', ')}. The scan would have silently covered less of the page than requested.`);
}

const axeReadyMarker = '__mcpAccessibilityScannerAxeReady';
const axeReadyNonce = randomUUID();
let axeReadySequence = 0;

type AxeInstaller = { install: (token: string) => void };
const cachedInstallers = new WeakMap<Frame, JSHandle<AxeInstaller>>();
const installerVersions = new WeakMap<Frame, number>();
const watchedPages = new WeakSet<Page>();

// Return `{ install }` so Playwright's remote-object description stays tiny instead of serializing axe.source.
const installerSource = `(function install(token) {\n${axe.source}\n;axe.configure({ allowedOrigins: ['<unsafe_all_origins>'], branding: { application: 'playwright' } });\nif (token) window[${JSON.stringify(axeReadyMarker)}] = token;\nreturn { install };\n})`;
const axeForNamesSource = `(() => {\nconst hadAxe = 'axe' in window, pageAxe = window.axe;\nlet installed;\ntry {\n${axe.source}\ninstalled = window.axe;\n} finally { if (hadAxe) window.axe = pageAxe; else delete window.axe; }\nif (!installed || installed === pageAxe) throw new Error('axe-core was not installed');\nwindow["__mcpAccessibilityScannerAxe"] = installed;\n})();`;

const disposeHandle = (handle?: JSHandle<AxeInstaller>) => { void handle?.dispose().catch(() => {}); };
function invalidateInstaller(frame: Frame) {
  installerVersions.set(frame, (installerVersions.get(frame) ?? 0) + 1);
  const existing = cachedInstallers.get(frame);
  cachedInstallers.delete(frame);
  disposeHandle(existing);
}

async function installAxe(frame: Frame, token = '') {
  const existing = cachedInstallers.get(frame);
  if (existing) {
    try {
      await frame.evaluate(({ installer, token }) => { installer.install(token); }, { installer: existing, token });
      return;
    } catch (error) {
      if (await frame.evaluate(() => true, existing).catch(() => false))
        throw error;
      if (cachedInstallers.get(frame) === existing)
        invalidateInstaller(frame);
    }
  }
  const version = (installerVersions.get(frame) ?? 0) + 1;
  installerVersions.set(frame, version);
  const handle = await frame.evaluateHandle<AxeInstaller>(`${installerSource}(${JSON.stringify(token)})`);
  if (installerVersions.get(frame) !== version || frame.isDetached()) {
    disposeHandle(handle);
    return;
  }
  const previous = cachedInstallers.get(frame);
  cachedInstallers.set(frame, handle);
  disposeHandle(previous);
}

export const frameConcurrency = 4;
export const frameReadTimeoutMs = (frame: Frame): number => frame.parentFrame() === null ? 10_000 : 1000;
export const injectAxeForNames = (frame: Frame): Promise<boolean> => frame.evaluate(axeForNamesSource).then(() => true, () => false);
export const withFrameTimeout = <T>(work: Promise<T>, fallback: T, timeoutMs = 1000): Promise<T> =>
  rejectAfterTimeout(work, timeoutMs, 'timeout').catch(() => fallback);

function describeFrame(frame: Frame): string {
  const rawUrl = truncateDataUrls(frame.url()) || 'about:blank';
  const url = rawUrl.length > 2048 ? `${rawUrl.slice(0, 2045)}...` : rawUrl;
  const name = truncateDataUrls(frame.name().replace(/\s+/g, ' ').trim()).slice(0, 80);
  return name ? `${url} (name="${name}")` : url;
}

const hasAxe = (frame: Frame, token: string) =>
  withFrameTimeout(frame.evaluate(({ marker, token }) => window[marker] === token, { marker: axeReadyMarker, token } as const), false);

type FrameScope = { included: boolean; excluded: boolean; hidden: boolean };

function inspectFrameScope(frameElement: Element, scope: { include: string[]; exclude: string[] }): FrameScope {
  const ancestors: Element[] = [];
  for (let current: Element | null = frameElement; current;) {
    ancestors.push(current);
    const slotted: Element = current.assignedSlot ?? current;
    const root = slotted.getRootNode();
    current = slotted.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  const roots: (Document | ShadowRoot)[] = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot)
        roots.push(el.shadowRoot);
    }
  }
  const isVisibleOnTop = (root: Document | ShadowRoot, modal: Element) => {
    const style = getComputedStyle(modal);
    const rect = modal.getBoundingClientRect();
    const visible = modal.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })
      ?? (style.display !== 'none' && !['hidden', 'collapse'].includes(style.visibility) && style.opacity !== '0');
    return visible && rect.width > 0 && rect.height > 0 && root.elementsFromPoint(rect.left + 1, rect.top + 1).includes(modal);
  };
  const hidesItsSubtree = (el: Element): boolean => {
    const style = getComputedStyle(el);
    const parent = el.assignedSlot?.parentElement ?? el.parentElement;
    let collapsedByDetails = false;
    if (parent?.localName === 'details' && !parent.hasAttribute('open')) {
      const children = [...parent.children].flatMap(child => {
        if (child.localName !== 'slot')
          return [child];
        const assigned = (child as HTMLSlotElement).assignedElements({ flatten: true });
        return assigned.length ? assigned : [...child.children];
      });
      collapsedByDetails = !(el.localName === 'summary' && children.find(child => child.localName === 'summary') === el);
    }
    return el.getAttribute('aria-hidden') === 'true' || style.display === 'none' || el.hasAttribute('inert')
      || collapsedByDetails || (el !== frameElement && style.getPropertyValue('content-visibility') === 'hidden');
  };
  const matchesSelector = (selector: string) => ancestors.some(el => el.matches(selector));
  const openModals = roots.flatMap(root => [...root.querySelectorAll('dialog:modal')].filter(modal => isVisibleOnTop(root, modal)));
  const blockedByModal = openModals.length > 0 && !openModals.some(modal => ancestors.includes(modal));
  const vis = getComputedStyle(frameElement).visibility;
  return {
    included: scope.include.some(matchesSelector),
    excluded: scope.exclude.some(matchesSelector),
    hidden: blockedByModal || ancestors.some(hidesItsSubtree) || vis === 'hidden' || vis === 'collapse',
  };
}

async function readFrameElement<T>(frame: Frame, fallback: T, read: (element: ElementHandle) => Promise<T>): Promise<T> {
  const elementPromise = frame.frameElement().catch(() => null);
  const element = await withFrameTimeout(elementPromise, null);
  if (!element) {
    void elementPromise.then(late => late?.dispose().catch(() => {}));
    return fallback;
  }
  try {
    return await withFrameTimeout(read(element), fallback);
  } finally {
    await element.dispose().catch(() => {});
  }
}

async function isFrameInScope(frame: Frame, mainFrame: Frame, include: readonly string[], exclude: readonly string[]): Promise<boolean> {
  let includeMatched = !include.length;
  for (let current = frame, parent = current.parentFrame(); parent; current = parent, parent = current.parentFrame()) {
    const scope = parent === mainFrame ? { include: [...include], exclude: [...exclude] } : { include: [], exclude: [] };
    const matches = await readFrameElement<FrameScope | null>(current, null, el => el.evaluate(inspectFrameScope, scope));
    if (!matches)
      return true;
    if (matches.hidden || matches.excluded)
      return false;
    includeMatched ||= matches.included;
  }
  return includeMatched;
}

const sameSequence = <T>(left: readonly T[], right: readonly T[]) => left.length === right.length && left.every((value, i) => value === right[i]);

async function hasReachableAxe(frame: Frame, token: string): Promise<boolean> {
  if (!await hasAxe(frame, token))
    return false;
  const reachable = await readFrameElement(frame, false, el => el.evaluate(node => {
    for (let current = node; ;) {
      const root = current.getRootNode();
      if (!(root instanceof ShadowRoot))
        return true;
      if (root.host.shadowRoot !== root)
        return false;
      current = root.host;
    }
  }));
  return reachable && await hasAxe(frame, token);
}

async function injectAxeIntoFrames(page: Page, include: readonly string[], exclude: readonly string[]): Promise<string[]> {
  if (!watchedPages.has(page)) {
    watchedPages.add(page);
    page.on('framenavigated', invalidateInstaller);
    page.on('framedetached', invalidateInstaller);
  }
  const token = `${axe.version}:${axeReadyNonce}:${++axeReadySequence}`;
  const mainFrame = page.mainFrame();
  const childFrames = () => page.frames().filter(frame => frame !== mainFrame);
  // Only child frames need a per-scan readiness marker. Keeping the main script
  // byte-identical across navigations lets the browser reuse compiled code, not Axe state.
  await installAxe(mainFrame);
  await withConcurrency(childFrames(), frame => withFrameTimeout(installAxe(frame, token), undefined));

  let previous: { frames: Frame[]; covered: boolean[]; inScope: Frame[] } | undefined;
  for (let round = 0; round < 4; round++) {
    const frames = childFrames();
    const covered = await withConcurrency(frames, frame => hasReachableAxe(frame, token));
    const withoutAxe = new Set(frames.filter((_, i) => !covered[i]));
    const missed = frames.filter(frame => {
      for (let cur: Frame | null = frame; cur && cur !== mainFrame; cur = cur.parentFrame()) {
        if (withoutAxe.has(cur))
          return true;
      }
      return false;
    });
    const scopeResults = await withConcurrency(missed, frame => isFrameInScope(frame, mainFrame, include, exclude));
    const inScope = missed.filter((_, i) => scopeResults[i]);
    if (!sameSequence(frames, childFrames())) {
      previous = undefined;
      continue;
    }
    if (!missed.length)
      return [];
    if (previous && sameSequence(frames, previous.frames) && sameSequence(covered, previous.covered) && sameSequence(inScope, previous.inScope))
      return inScope.map(describeFrame);
    previous = { frames, covered, inScope };
  }
  throw new Error('The frame tree kept changing while Axe coverage was checked. Retry the scan once the page settles.');
}

async function runAxeInPage({ context, options }: { context: axe.ElementContext | null; options: axe.RunOptions }) {
  if (!window.axe)
    throw new Error('axe-core is not loaded in this frame.');
  // Axe otherwise keeps only the first incomplete node, hiding additional frame failures.
  const includeIncomplete = options.resultTypes?.includes('incomplete');
  if (!includeIncomplete && window.frames.length)
    options.resultTypes = ['violations', 'incomplete'];
  const results = await window.axe.run(context ?? document, options);
  // Only execution errors carry check data. Installation misses are already reported by URL.
  const failedFrames = results.incomplete.find(rule => rule.id === 'frame-tested')?.nodes
      .filter(node => node.all.some(check => check.id === 'frame-tested' && check.data))
      .map(node => node.target);
  const stringify = window.JSON?.stringify;
  const useJson = !('toJSON' in Array.prototype) && typeof stringify === 'function'
    && /^function stringify\(\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(stringify));
  const findings = (rules: axe.Result[], details = true) => rules.map(({ id, impact, tags, help, helpUrl, description, nodes }) => {
    const projected: AxeNode[] = details ? nodes.map(({ target, html, failureSummary }) => ({ target, html, failureSummary: failureSummary ?? null })) : [];
    return { id, impact, tags, help, helpUrl, description, nodes: useJson ? stringify(projected) : projected };
  });
  return {
    url: results.url,
    failedFrames,
    violations: findings(results.violations),
    incomplete: findings(results.incomplete, includeIncomplete),
    passes: results.passes.length,
    inapplicable: results.inapplicable.length,
  };
}

export async function runAxeScan(page: Page, options: AxeScanOptions = {}): Promise<AxeScanResult> {
  const rules = assertRuleOptionsValid(options);
  const include = options.include ?? [];
  const exclude = options.exclude ?? [];
  await assertScopeSelectorsResolve(page, include, exclude);

  const axeOptions: axe.RunOptions = rules.length
    ? { runOnly: { type: 'rule', values: rules } }
    : { runOnly: { type: 'tag', values: [...(options.tags ?? defaultAxeTags)] } };
  if (!rules.length && options.disableRules?.length)
    axeOptions.rules = Object.fromEntries(options.disableRules.map(rule => [rule, { enabled: false }]));
  // Axe still returns rule IDs for omitted result types, needed for matrix comparisons.
  axeOptions.resultTypes = options.includeIncomplete === false ? ['violations'] : ['violations', 'incomplete'];

  const context = include.length || exclude.length ? { include: [...include], exclude: [...exclude] } : null;
  const unscannedFrames = await measure('axe.inject', () => injectAxeIntoFrames(page, include, exclude), true);
  const { failedFrames, ...results } = await measure('axe.execute', () => page.evaluate(runAxeInPage, { context, options: axeOptions }), true);
  for (const target of failedFrames ?? [])
    unscannedFrames.push(`Axe execution failed at ${truncateDataUrls(JSON.stringify(target)).slice(0, 2048)}`);
  const decode = (list: typeof results.violations): AxeViolation[] =>
    list.map(rule => ({ ...rule, nodes: typeof rule.nodes === 'string' ? JSON.parse(rule.nodes) as AxeNode[] : rule.nodes }));
  const ruleWarning = !rules.length && !results.violations.length && !results.incomplete.length && !results.passes && !results.inapplicable
    ? 'WARNING: Axe ran no rules for the selected tags and scope. Check violationsTag and disableRules before interpreting zero violations.'
    : undefined;
  return { ...results, violations: decode(results.violations), incomplete: decode(results.incomplete), unscannedFrames, ruleWarning };
}

export function unscannedFrameLines(frames: readonly string[], options: { unit?: string; maxEntries?: number; trailingLines?: readonly string[] } = {}): string[] {
  if (!frames.length)
    return [];
  return [
    ...(options.unit ? [] : ['']),
    options.unit
      ? `WARNING: Axe could not scan frames on ${frames.length} ${options.unit}; their contents contribute no findings below.`
      : `WARNING: Axe could not scan ${frames.length} frame(s); their contents contribute no findings above:`,
    ...frames.slice(0, options.maxEntries ?? frames.length).map(frame => `- ${frame}`),
    ...(options.trailingLines ?? ['A frame that is still loading may succeed on a re-run; one that consistently fails must be audited on its own.']),
  ];
}

function dedupeAxeNodes(nodes: AxeNode[]): AxeNode[] {
  const seen = new Set<string>();
  return nodes.filter(node => {
    const key = `${JSON.stringify(node.target ?? [])}|${node.html ?? ''}`;
    return !seen.has(key) && !!seen.add(key);
  });
}

export function prepareAxeResults(violations: AxeViolation[], maxNodesPerViolation: number) {
  const deduped = violations.map(violation => ({ ...violation, nodes: dedupeAxeNodes(violation.nodes) }));
  const trimmed = deduped.map(violation => ({ ...violation, nodes: violation.nodes.slice(0, maxNodesPerViolation) }));
  return { deduped, trimmed };
}

export function summarizeAxeViolations(violations: AxeViolation[]) {
  const byImpact: Record<string, number> = {};
  const byRuleId: Record<string, number> = {};
  let totalNodes = 0;
  for (const { id, impact, nodes } of violations) {
    const key = impact ?? 'unknown';
    byImpact[key] = (byImpact[key] ?? 0) + nodes.length;
    byRuleId[id] = (byRuleId[id] ?? 0) + nodes.length;
    totalNodes += nodes.length;
  }
  return { totalRules: violations.length, totalNodes, byImpact, byRuleId };
}
