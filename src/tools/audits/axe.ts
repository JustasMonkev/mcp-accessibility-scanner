import axe from 'axe-core/axe.min.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { truncateDataUrls } from '../../utils/dataUrl.js';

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

const defaultAxeTags: readonly AxeTag[] = axeTagValues.filter(
    tag => tag.startsWith('wcag') || tag === 'section508'
);
export type AxeNode = {
  target: axe.NodeResult['target'];
  html: string;
  failureSummary: string | null;
};

export type AxeViolation = {
  id: string;
  impact: axe.ImpactValue | null | undefined;
  tags: string[];
  help: string;
  helpUrl: string;
  description: string;
  nodes: AxeNode[];
};

export type AxeScanResult = {
  url: string;
  violations: AxeViolation[];
  incomplete: AxeViolation[];
  passes: { id: string }[];
  inapplicable: { id: string }[];
  unscannedFrames: string[];
};

export type AxeScanOptions = {
  tags?: readonly AxeTag[];
  rules?: readonly string[];
  disableRules?: readonly string[];
  include?: readonly string[];
  exclude?: readonly string[];
};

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

type ScanParams = z.output<typeof axeScanSchema>;

export function axeReportOptions(params: ScanParams & { includeIncomplete: boolean }) {
  return {
    violationsTag: params.violationsTag,
    includeIncomplete: params.includeIncomplete,
    includeSelectors: params.includeSelectors ?? null,
    excludeSelectors: params.excludeSelectors ?? null,
    withRules: params.withRules ?? null,
    disableRules: params.disableRules ?? null,
    maxNodesPerViolation: params.maxNodesPerViolation,
  };
}

export function axeScanOptions(params: ScanParams): AxeScanOptions {
  return {
    tags: params.violationsTag,
    rules: params.withRules,
    disableRules: params.disableRules,
    include: params.includeSelectors,
    exclude: params.excludeSelectors,
  };
}

let knownRuleIds: Set<string> | undefined;
function assertRuleIdsExist(ruleIds: readonly string[], label: 'withRules' | 'disableRules') {
  if (!ruleIds.length)
    return;
  const known = knownRuleIds ??= new Set(axe.getRules().map(rule => rule.ruleId));
  const unknown = ruleIds.filter(ruleId => !known.has(ruleId));
  if (unknown.length)
    throw new Error(`Unknown Axe rule id(s) in ${label}: ${unknown.join(', ')}. See https://dequeuniversity.com/rules/axe/ for valid ids.`);
}

export function assertRuleOptionsValid(options: Pick<AxeScanOptions, 'rules' | 'disableRules'>): string[] {
  if (options.rules && !options.rules.length)
    throw new Error('withRules is an empty list, which would silently fall back to scanning the full tag set. Omit withRules to scan by tags, or name at least one rule id.');
  assertRuleIdsExist(options.rules ?? [], 'withRules');
  assertRuleIdsExist(options.disableRules ?? [], 'disableRules');
  if (!options.rules?.length)
    return [];
  const disabled = new Set(options.disableRules ?? []);
  const rules = options.rules.filter(rule => !disabled.has(rule));
  if (!rules.length)
    throw new Error(`disableRules disabled every rule in withRules (${options.rules.join(', ')}), leaving nothing to scan.`);
  return rules;
}

async function assertScopeSelectorsResolve(
  page: Page,
  include: readonly string[],
  exclude: readonly string[]
) {
  if (!include.length && !exclude.length)
    return;
  const selectors = [...include, ...exclude];
  const counts = await page.evaluate(list => list.map(selector => {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return -1;
    }
  }), selectors);

  for (const [label, list, offset] of [
    ['includeSelectors', include, 0],
    ['excludeSelectors', exclude, include.length],
  ] as const) {
    const invalid = list.filter((_, index) => counts[offset + index] === -1);
    if (invalid.length)
      throw new Error(`Invalid CSS in ${label}: ${invalid.join(', ')}`);
  }

  const unmatched = include.filter((_, index) => counts[index] === 0);
  if (unmatched.length)
    throw new Error(`No elements matched includeSelectors: ${unmatched.join(', ')}. The scan would have silently covered less of the page than requested.`);
}

const axeReadyMarker = '__mcpAccessibilityScannerAxeReady';
let axeReadySequence = 0;
const axeReadyNonce = randomUUID();

const axeConfigureSource = `;axe.configure({ allowedOrigins: ['<unsafe_all_origins>'], branding: { application: 'playwright' } });`;

type AxeInstaller = { install: (token: string) => void };

const cachedInstallers = new WeakMap<Frame, JSHandle<AxeInstaller>>();
const installerVersions = new WeakMap<Frame, number>();
const watchedPages = new WeakSet<Page>();

// Return `{ install }` instead of bare `install` so Playwright's remote-object
// description stays tiny instead of serializing the full axe source.
const installerSource = [
  '(function install(token) {',
  axe.source,
  axeConfigureSource,
  `window[${JSON.stringify(axeReadyMarker)}] = token;`,
  'return { install };',
  '})',
].join('\n');

function disposeHandle(handle: JSHandle<AxeInstaller> | undefined): void {
  void handle?.dispose().catch(() => {});
}

function invalidateInstaller(frame: Frame): void {
  installerVersions.set(frame, (installerVersions.get(frame) ?? 0) + 1);
  const existing = cachedInstallers.get(frame);
  cachedInstallers.delete(frame);
  disposeHandle(existing);
}

function watchPageFrames(page: Page): void {
  if (watchedPages.has(page))
    return;
  watchedPages.add(page);
  page.on('framenavigated', invalidateInstaller);
  page.on('framedetached', invalidateInstaller);
}

async function tryReuseInstaller(frame: Frame, token: string): Promise<boolean> {
  const handle = cachedInstallers.get(frame);
  if (!handle)
    return false;
  try {
    await frame.evaluate(({ installer, token }) => { installer.install(token); }, { installer: handle, token });
    return true;
  } catch (error) {
    // Probe the handle without running install() so engine errors propagate
    // while stale post-navigation handles fall back to recompilation.
    const isHandleAlive = await frame.evaluate(() => true, handle).catch(() => false);
    if (isHandleAlive)
      throw error;
    if (cachedInstallers.get(frame) === handle)
      invalidateInstaller(frame);
    return false;
  }
}

async function installAxe(frame: Frame, token: string): Promise<void> {
  if (await tryReuseInstaller(frame, token))
    return;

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

const axeForNamesGlobal = '__mcpAccessibilityScannerAxe';
const axeForNamesSource = [
  '(() => {',
  'const hadAxe = \'axe\' in window;',
  'const pageAxe = window.axe;',
  'let installed;',
  'try {',
  axe.source,
  'installed = window.axe;',
  '} finally {',
  'if (hadAxe) window.axe = pageAxe; else delete window.axe;',
  '}',
  `if (!installed || installed === pageAxe) throw new Error('axe-core was not installed');`,
  `window[${JSON.stringify(axeForNamesGlobal)}] = installed;`,
  '})();',
].join('\n');

const mainFrameInjectionTimeoutMs = 10_000;
const childFrameInjectionTimeoutMs = 1000;
const maxCoverageCheckRounds = 4;

export const frameConcurrency = 4;

export function frameReadTimeoutMs(frame: Frame): number {
  return frame.parentFrame() === null ? mainFrameInjectionTimeoutMs : childFrameInjectionTimeoutMs;
}

export async function injectAxeForNames(frame: Frame): Promise<boolean> {
  return frame.evaluate(axeForNamesSource).then(() => true, () => false);
}

export async function withFrameTimeout<T>(work: Promise<T>, fallback: T, timeoutMs = childFrameInjectionTimeoutMs): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => fallback),
      new Promise<T>(resolve => {
        timeoutId = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function withConcurrency<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  let next = 0;
  const results: R[] = [];
  await Promise.all(Array.from(
      { length: Math.min(frameConcurrency, items.length) },
      async () => {
        while (next < items.length) {
          const index = next++;
          results[index] = await run(items[index]);
        }
      },
  ));
  return results;
}

const maxFrameNameLength = 80;
const maxFrameUrlLength = 2048;

function describeFrame(frame: Frame): string {
  const rawUrl = truncateDataUrls(frame.url()) || 'about:blank';
  const url = rawUrl.length > maxFrameUrlLength ? `${rawUrl.slice(0, maxFrameUrlLength - 3)}...` : rawUrl;
  const name = truncateDataUrls(frame.name().replace(/\s+/g, ' ').trim()).slice(0, maxFrameNameLength);
  return name ? `${url} (name="${name}")` : url;
}

async function hasAxe(frame: Frame, token: string): Promise<boolean> {
  return withFrameTimeout(
      frame.evaluate(({ marker, token }) => window[marker] === token, { marker: axeReadyMarker, token } as const),
      false,
  );
}

type FrameScope = {
  included: boolean;
  excluded: boolean;
  hidden: boolean;
};

function inspectFrameScope(frameElement: Element, scope: { include: string[], exclude: string[] }): FrameScope {
  function composedAncestorsOf(element: Element): Element[] {
    const ancestors: Element[] = [];
    let current: Element | null = element;
    while (current) {
      ancestors.push(current);
      const slotted: Element = current.assignedSlot ?? current;
      const root = slotted.getRootNode();
      current = slotted.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return ancestors;
  }

  function allDocumentAndShadowRoots(): (Document | ShadowRoot)[] {
    const roots: (Document | ShadowRoot)[] = [document];
    for (const root of roots) {
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot)
          roots.push(element.shadowRoot);
      }
    }
    return roots;
  }

  function isVisibleOnTop(root: Document | ShadowRoot, modal: Element): boolean {
    const style = getComputedStyle(modal);
    const rect = modal.getBoundingClientRect();
    const visible = modal.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ??
      (style.display !== 'none' && !['hidden', 'collapse'].includes(style.visibility) && style.opacity !== '0');
    return visible && rect.width > 0 && rect.height > 0 && root.elementsFromPoint(rect.left + 1, rect.top + 1).includes(modal);
  }

  function flattenedChildrenOf(parent: Element): Element[] {
    return [...parent.children].flatMap(child => {
      if (child.localName !== 'slot')
        return [child];
      const assigned = (child as HTMLSlotElement).assignedElements({ flatten: true });
      return assigned.length ? assigned : [...child.children];
    });
  }

  function isCollapsedByClosedDetails(element: Element, parent: Element | null): boolean {
    if (parent?.localName !== 'details' || parent.hasAttribute('open'))
      return false;
    const isSummaryOfDetails = element.localName === 'summary' && flattenedChildrenOf(parent).find(child => child.localName === 'summary') === element;
    return !isSummaryOfDetails;
  }

  function hidesItsSubtree(element: Element): boolean {
    const parent = element.assignedSlot?.parentElement ?? element.parentElement;
    const style = getComputedStyle(element);
    return element.getAttribute('aria-hidden') === 'true'
      || style.display === 'none'
      || element.hasAttribute('inert')
      || isCollapsedByClosedDetails(element, parent)
      || (element !== frameElement && style.getPropertyValue('content-visibility') === 'hidden');
  }

  const ancestors = composedAncestorsOf(frameElement);
  const matchesSelector = (selector: string) => ancestors.some(element => element.matches(selector));
  const openModals = allDocumentAndShadowRoots().flatMap(root => [...root.querySelectorAll('dialog:modal')].filter(modal => isVisibleOnTop(root, modal)));
  const blockedByModal = openModals.length > 0 && !openModals.some(modal => ancestors.includes(modal));
  const frameVisibility = getComputedStyle(frameElement).visibility;
  const hidden = blockedByModal
    || ancestors.some(hidesItsSubtree)
    || frameVisibility === 'hidden'
    || frameVisibility === 'collapse';
  return { included: scope.include.some(matchesSelector), excluded: scope.exclude.some(matchesSelector), hidden };
}

async function readFrameElement<T>(
  frame: Frame,
  fallback: T,
  read: (element: ElementHandle) => Promise<T>
): Promise<T> {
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

async function isFrameInScope(
  frame: Frame,
  mainFrame: Frame,
  include: readonly string[],
  exclude: readonly string[]
): Promise<boolean> {
  let includeMatched = !include.length;
  let current = frame;
  for (let parent = current.parentFrame(); parent; parent = current.parentFrame()) {
    const matches = await readFrameElement<FrameScope | null>(current, null, element => element.evaluate(
        inspectFrameScope,
        parent === mainFrame
          ? { include: [...include], exclude: [...exclude] }
          : { include: [], exclude: [] },
    ));
    if (!matches)
      return true;
    if (matches.hidden)
      return false;
    if (matches.excluded)
      return false;
    includeMatched ||= matches.included;
    current = parent;
  }
  return includeMatched;
}

function findFramesMissedByAxe(
  frames: readonly Frame[],
  covered: readonly boolean[],
  mainFrame: Frame
): Frame[] {
  const withoutAxe = new Set(frames.filter((_, index) => !covered[index]));
  return frames.filter(frame => {
    for (let current: Frame | null = frame; current && current !== mainFrame; current = current.parentFrame()) {
      if (withoutAxe.has(current))
        return true;
    }
    return false;
  });
}

function sameSequence<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function injectAxeIntoFrames(
  page: Page,
  include: readonly string[],
  exclude: readonly string[]
): Promise<string[]> {
  watchPageFrames(page);
  const token = `${axe.version}:${axeReadyNonce}:${++axeReadySequence}`;
  const mainFrame = page.mainFrame();
  await installAxe(mainFrame, token);
  await withConcurrency(
      childFramesOf(page),
      frame => withFrameTimeout(installAxe(frame, token), undefined),
  );

  let previous: { frames: Frame[], covered: boolean[], inScope: Frame[] } | undefined;
  for (let round = 0; round < maxCoverageCheckRounds; round++) {
    const frames = childFramesOf(page);
    const covered = await withConcurrency(frames, frame => hasReachableAxe(frame, token));
    const missed = findFramesMissedByAxe(frames, covered, mainFrame);
    const scopeResults = await withConcurrency(missed, frame => isFrameInScope(frame, mainFrame, include, exclude));
    const inScope = missed.filter((_, index) => scopeResults[index]);
    if (!sameSequence(frames, childFramesOf(page))) {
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

function childFramesOf(page: Page): Frame[] {
  const mainFrame = page.mainFrame();
  return page.frames().filter(frame => frame !== mainFrame);
}

function isFrameElementReachable(element: Element): boolean {
  for (let current = element; ;) {
    const root = current.getRootNode();
    if (!(root instanceof ShadowRoot))
      return true;
    if (root.host.shadowRoot !== root)
      return false;
    current = root.host;
  }
}

async function hasReachableAxe(frame: Frame, token: string): Promise<boolean> {
  if (!await hasAxe(frame, token))
    return false;
  const reachable = await readFrameElement(frame, false, element => element.evaluate(isFrameElementReachable));
  return reachable && await hasAxe(frame, token);
}

async function runAxeInPage({ context, options }: { context: axe.ElementContext | null, options: axe.RunOptions }) {
  if (!window.axe)
    throw new Error('axe-core is not loaded in this frame.');
  const results = await window.axe.run(context ?? document, options);
  // Avoid Playwright's per-field serialization for large node lists. Fall back
  // to object transfer if the page has installed custom JSON serialization.
  const stringify = window.JSON?.stringify;
  const useJson = !('toJSON' in Array.prototype) && typeof stringify === 'function'
    && /^function stringify\(\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(stringify));
  const encodeNodes = (nodes: axe.NodeResult[]) => {
    const projected = nodes.map((node): AxeNode => ({
      target: node.target,
      html: node.html,
      failureSummary: node.failureSummary ?? null,
    }));
    return useJson ? stringify(projected) : projected;
  };
  const findings = (rules: axe.Result[]) => rules.map(rule => ({
    id: rule.id,
    impact: rule.impact,
    tags: rule.tags,
    help: rule.help,
    helpUrl: rule.helpUrl,
    description: rule.description,
    nodes: encodeNodes(rule.nodes),
  }));
  return {
    url: results.url,
    violations: findings(results.violations),
    incomplete: findings(results.incomplete),
    passes: results.passes.map(rule => ({ id: rule.id })),
    inapplicable: results.inapplicable.map(rule => ({ id: rule.id })),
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
  axeOptions.resultTypes = ['violations', 'incomplete'];

  const context = include.length || exclude.length ? { include: [...include], exclude: [...exclude] } : null;

  const unscannedFrames = await injectAxeIntoFrames(page, include, exclude);
  const results = await page.evaluate(runAxeInPage, { context, options: axeOptions });
  const decodeFindings = (rules: typeof results.violations): AxeViolation[] => rules.map(rule => ({
    ...rule,
    nodes: typeof rule.nodes === 'string' ? JSON.parse(rule.nodes) as AxeNode[] : rule.nodes,
  }));
  return {
    ...results,
    violations: decodeFindings(results.violations),
    incomplete: decodeFindings(results.incomplete),
    unscannedFrames,
  };
}

export function unscannedFrameLines(
  frames: readonly string[],
  options: { unit?: string, maxEntries?: number, trailingLines?: readonly string[] } = {}
): string[] {
  if (!frames.length)
    return [];
  const entries = frames.slice(0, options.maxEntries ?? frames.length);
  return [
    ...(options.unit ? [] : ['']),
    options.unit
      ? `WARNING: Axe could not be installed in frames on ${frames.length} ${options.unit}; their contents were not scanned and contribute no findings below.`
      : `WARNING: Axe could not be installed in ${frames.length} frame(s), whose contents were not scanned and contribute no findings above:`,
    ...entries.map(frame => `- ${frame}`),
    ...(options.trailingLines ?? ['A frame that is still loading may succeed on a re-run; one that consistently fails must be audited on its own.']),
  ];
}

function dedupeAxeNodes(nodes: AxeNode[]): AxeNode[] {
  const seen = new Set<string>();
  return nodes.filter(node => {
    const key = `${JSON.stringify(node.target ?? [])}|${node.html ?? ''}`;
    if (seen.has(key))
      return false;
    seen.add(key);
    return true;
  });
}

/** @public */
export function trimAxeResults(
  violations: AxeViolation[],
  options: { maxNodesPerViolation: number; dedupe?: boolean }
): AxeViolation[] {
  const shouldDedupe = options.dedupe ?? true;
  return violations.map(violation => ({
    ...violation,
    nodes: (shouldDedupe ? dedupeAxeNodes(violation.nodes) : violation.nodes).slice(0, options.maxNodesPerViolation),
  }));
}

export function prepareAxeResults(
  violations: AxeViolation[],
  maxNodesPerViolation: number
): { deduped: AxeViolation[]; trimmed: AxeViolation[] } {
  const deduped = violations.map(violation => ({
    ...violation,
    nodes: dedupeAxeNodes(violation.nodes),
  }));
  return { deduped, trimmed: trimAxeResults(deduped, { maxNodesPerViolation, dedupe: false }) };
}

export function summarizeAxeViolations(violations: AxeViolation[]) {
  const byImpact: Record<string, number> = {};
  const byRuleId: Record<string, number> = {};
  let totalNodes = 0;

  for (const violation of violations) {
    const impact = violation.impact ?? 'unknown';
    const nodeCount = violation.nodes.length;
    byImpact[impact] = (byImpact[impact] ?? 0) + nodeCount;
    byRuleId[violation.id] = (byRuleId[violation.id] ?? 0) + nodeCount;
    totalNodes += nodeCount;
  }

  return {
    totalRules: violations.length,
    totalNodes,
    byImpact,
    byRuleId,
  };
}
