import { z } from 'zod';
import { defineTabTool } from './tool.js';
import { measureScreenReaderElements } from './screenReaderMeasurement.js';
import { reserveReportPath, writeJsonReport } from './report.js';

import type { ElementFacts, Rect } from './screenReaderMeasurement.js';

/** @public */
export type { ElementFacts, Rect } from './screenReaderMeasurement.js';

type AriaTreeNode = {
  role: string;
  name: string | null;
  level: number | null;
  ref: string | null;
  depth: number;
  parent: number | null;
};

/** @public */
export type ScreenReaderNode = AriaTreeNode & ElementFacts & { childCount: number };

/** @public */
export type ScreenReaderCheck =
  | 'missing-accessible-name'
  | 'uninformative-accessible-name'
  | 'filename-as-accessible-name'
  | 'label-in-name-mismatch'
  | 'duplicate-accessible-name'
  | 'reading-order-mismatch';

type ScreenReaderFinding = {
  check: ScreenReaderCheck;
  wcag: string;
  ref: string | null;
  role: string;
  name: string | null;
  selector: string | null;
  problem: string;
  fix: string;
};

type PushFinding = (finding: ScreenReaderFinding, detail?: string) => void;

type ResponseFinding = Pick<ScreenReaderFinding, 'check' | 'ref' | 'role' | 'name' | 'selector'> & { detail?: string };

type InconclusiveName = { ref: string; role: string; selector: string | null };

type ScreenReaderAuditResult = {
  findings: ScreenReaderFinding[];
  details: (string | undefined)[];
  countByCheck: Record<ScreenReaderCheck, number>;
  truncatedChecks: ScreenReaderCheck[];
  /**
   * Controls with no name in the snapshot whose accessible name could not be measured:
   * a name carried by their children cannot be ruled out, so they are not counted as missing.
   * `elements` lists at most `maxFindingsPerCheck` of them; `count` is the full number.
   */
  inconclusiveNames: { count: number; elements: InconclusiveName[] };
};

type ScreenReaderAuditOptions = {
  checkNames: boolean;
  checkReadingOrder: boolean;
  maxFindingsPerCheck: number;
};

const namedRoles = new Set([
  'link', 'button', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox',
  'listbox', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'treeitem', 'option', 'img', 'image',
]);

const labelInNameRoles = new Set([
  'link', 'button', 'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'tab', 'option', 'treeitem',
]);

const uninformativeNames = new Set([
  'click here', 'click', 'here', 'this link', 'link', 'read more', 'more', 'more info',
  'more information', 'more details', 'details', 'learn more', 'see more', 'view more',
  'read this', 'full story', 'go', 'untitled', 'image', 'photo', 'picture', 'graphic',
  'spacer', 'placeholder',
]);

const missingNameFix = 'Give it visible text, an aria-label, or an aria-labelledby pointing at visible text.';
const missingImageNameFix = 'Describe it with alt text (or a <title> child for inline SVG), or mark it decorative with alt="" and aria-hidden="true".';

const checkGuidance: Record<ScreenReaderCheck, { wcag: string; problem: string; fix: string }> = {
  'missing-accessible-name': {
    wcag: '4.1.2 Name, Role, Value',
    problem: 'Exposes no accessible name in the browser accessibility tree; assistive technology may announce only its role.',
    fix: `${missingNameFix} Images: ${missingImageNameFix}`,
  },
  'uninformative-accessible-name': {
    wcag: '2.4.4 Link Purpose (In Context) / 2.4.9',
    problem: 'Exposes a generic accessible name in the browser accessibility tree, which lacks context on its own in a links or controls list.',
    fix: 'Rename it after its destination or action (e.g. "Pricing details"), or extend it with visually hidden text.',
  },
  'filename-as-accessible-name': {
    wcag: '1.1.1 Non-text Content',
    problem: 'Exposes a file name as its accessible name in the browser accessibility tree instead of a description of the image.',
    fix: 'Replace the alt text with a description of what the image shows.',
  },
  'label-in-name-mismatch': {
    wcag: '2.5.3 Label in Name',
    problem: 'Its browser accessibility-tree name does not contain its visible text, which can prevent voice-control activation by the visible label.',
    fix: 'Make the accessible name start with the visible text, e.g. aria-label="<visible text> <current name>".',
  },
  'duplicate-accessible-name': {
    wcag: '2.4.4 Link Purpose (In Context)',
    problem: 'Sibling controls share this browser accessible name but lead to different targets.',
    fix: 'Give each one a distinct accessible name, or append visually hidden text that names its target.',
  },
  'reading-order-mismatch': {
    wcag: '1.3.2 Meaningful Sequence',
    problem: 'The Playwright ARIA snapshot order of its children differs from their visual order.',
    fix: 'Verify the intended sequence with assistive technology. If it is confusing, align the source and visual order.',
  },
};

const filenameNamePattern = /\.(jpe?g|png|gif|webp|svg|avif|bmp|tiff?|ico)$/i;
const cameraFileNamePattern = /^(img|dsc|dscn|pxl|screenshot|image|photo)[-_ ]?\d{3,}$/i;

const minLayoutSizePx = 2;
const layoutTolerancePx = 1;
const bandOverlapRatio = 0.5;

function normalizeText(value: string | null): string {
  if (!value)
    return '';
  return value.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/** @public */
export function parseAriaSnapshot(snapshot: string): AriaTreeNode[] {
  const nodes: AriaTreeNode[] = [];
  const stack: { depth: number; index: number }[] = [];
  for (const rawLine of snapshot.split('\n')) {
    const quotedKey = /^(\s*)- '((?:[^']|'')*)'(.*)$/.exec(rawLine);
    const key = quotedKey ? `${quotedKey[1]}- ${quotedKey[2].replace(/''/g, '\'')}` : rawLine.split(/:\s|:$/)[0];
    const match = /^(\s*)- ([a-zA-Z]+)(?:\s+(?:"((?:[^"\\]|\\.)*)"|(\/(?:.*\/)?)))?(.*)$/.exec(key);
    if (!match)
      continue;
    const [, indentation, role, quotedName, slashName, metadata] = match;
    const depth = indentation.length;
    while (stack.length && stack[stack.length - 1].depth >= depth)
      stack.pop();
    const levelMatch = /\[level=(\d+)\]/.exec(metadata);
    nodes.push({
      role,
      name: quotedName === undefined ? slashName ?? null : quotedName.replace(/\\(.)/g, '$1'),
      level: levelMatch ? Number(levelMatch[1]) : null,
      ref: /\[ref=([^\]]+)\]/.exec(metadata)?.[1] ?? null,
      depth,
      parent: stack.length ? stack[stack.length - 1].index : null,
    });
    stack.push({ depth, index: nodes.length - 1 });
  }
  return nodes;
}

type Quote = (text: string) => string;

const reportQuote: Quote = text => `"${text}"`;

function nameLabel(node: ScreenReaderNode, quote = reportQuote): string {
  if (node.name)
    return quote(node.name);
  if (node.visibleText)
    return `showing ${quote(node.visibleText.slice(0, 40))}`;
  return 'no name';
}

function describe(node: ScreenReaderNode, quote = reportQuote): string {
  return `${node.role} ${nameLabel(node, quote)}${node.selector ? ` (${node.selector})` : ''}`;
}

function isImageRole(role: string): boolean {
  return role === 'img' || role === 'image';
}

function checkGuidanceFor(check: ScreenReaderCheck, findings: ResponseFinding[]) {
  const guidance = checkGuidance[check];
  if (check !== 'missing-accessible-name')
    return guidance;
  const images = new Set(findings.flatMap(finding => finding.check === check ? [isImageRole(finding.role)] : []));
  if (images.size === 2)
    return guidance;
  return { ...guidance, fix: images.has(true) ? missingImageNameFix : missingNameFix };
}

function shownTextDetail(node: ScreenReaderNode): string | undefined {
  return !node.name && node.visibleText ? nameLabel(node, JSON.stringify) : undefined;
}

type Axis = 'x' | 'y';

function spanOf(rect: Rect, axis: Axis): { start: number, size: number, end: number } {
  const start = axis === 'x' ? rect.x : rect.y;
  const size = axis === 'x' ? rect.width : rect.height;
  return { start, size, end: start + size };
}

function overlapRatio(a: Rect, b: Rect, axis: Axis): number {
  const first = spanOf(a, axis);
  const second = spanOf(b, axis);
  const overlap = Math.min(first.end, second.end) - Math.max(first.start, second.start);
  const smaller = Math.min(first.size, second.size);
  return smaller <= 0 ? 0 : overlap / smaller;
}

function uniqueSpansInOrder(rects: Rect[], axis: Axis): Rect[] {
  const sorted = [...rects].sort((first, second) => spanOf(first, axis).start - spanOf(second, axis).start || spanOf(first, axis).size - spanOf(second, axis).size);
  return sorted.filter((rect, index) => {
    if (index === 0)
      return true;
    const current = spanOf(rect, axis);
    const previous = spanOf(sorted[index - 1], axis);
    return current.start !== previous.start || current.size !== previous.size;
  });
}

class DisjointSets {
  private readonly _parent: number[];
  count: number;

  constructor(size: number) {
    this._parent = Array.from({ length: size }, (_, index) => index);
    this.count = size;
  }

  union(first: number, second: number): void {
    const firstRoot = this._root(first);
    const secondRoot = this._root(second);
    if (firstRoot === secondRoot)
      return;
    this._parent[secondRoot] = firstRoot;
    this.count--;
  }

  private _root(index: number): number {
    let root = index;
    while (this._parent[root] !== root)
      root = this._parent[root];
    while (this._parent[index] !== root) {
      const next = this._parent[index];
      this._parent[index] = root;
      index = next;
    }
    return root;
  }
}

function countBands(rects: Rect[], axis: Axis): number {
  const ordered = uniqueSpansInOrder(rects, axis);
  const bands = new DisjointSets(ordered.length);
  for (let i = 0; i < ordered.length; i++) {
    const end = spanOf(ordered[i], axis).end;
    for (let j = i + 1; j < ordered.length && spanOf(ordered[j], axis).start < end; j++) {
      if (overlapRatio(ordered[i], ordered[j], axis) < bandOverlapRatio)
        continue;
      bands.union(i, j);
      if (bands.count === 1)
        return 1;
    }
  }
  return bands.count;
}

function isLayoutRelevant(node: ScreenReaderNode): node is ScreenReaderNode & { rect: Rect } {
  if (!node.ref || !node.rect || node.positionFixed || node.floating || node.ariaHidden)
    return false;
  if (!/[\p{L}\p{N}]/u.test(node.visibleText ?? ''))
    return false;
  const { x, y, width, height } = node.rect;
  return width >= minLayoutSizePx && height >= minLayoutSizePx && x + width > 0 && y + height > 0;
}

function restoreDistilledNames(nodes: ScreenReaderNode[]): ScreenReaderNode[] {
  return nodes.map(node => node.name === null && node.accessibleName ? { ...node, name: node.accessibleName } : node);
}

function hasNamedControlAncestor(nodes: ScreenReaderNode[], index: number): boolean {
  for (let parent = nodes[index].parent; parent !== null; parent = nodes[parent].parent) {
    if (nodes[parent].name?.trim() && labelInNameRoles.has(nodes[parent].role))
      return true;
  }
  return false;
}

function checkAccessibleNames(nodes: ScreenReaderNode[], push: PushFinding, pushInconclusive: (element: InconclusiveName) => void) {
  for (const [index, node] of nodes.entries()) {
    if (!node.ref || node.ariaHidden)
      continue;
    const name = node.name?.trim() ?? '';
    const base = {
      ref: node.ref,
      role: node.role,
      name: node.name,
      selector: node.selector,
    };

    const isImage = isImageRole(node.role);
    if (!name && namedRoles.has(node.role) && !(isImage && hasNamedControlAncestor(nodes, index))) {
      if (!node.nameMeasured) {
        pushInconclusive({ ref: node.ref, role: node.role, selector: node.selector });
        continue;
      }
      push({
        ...base,
        check: 'missing-accessible-name',
        wcag: checkGuidance['missing-accessible-name'].wcag,
        problem: `${describe(node)} exposes no accessible name in the browser accessibility tree; assistive technology may announce only its role.`,
        fix: isImage ? missingImageNameFix : missingNameFix,
      }, shownTextDetail(node));
      continue;
    }

    if (!name)
      continue;

    const isNamedRole = namedRoles.has(node.role);

    if (isNamedRole && uninformativeNames.has(normalizeText(name))) {
      push({
        ...base,
        check: 'uninformative-accessible-name',
        wcag: checkGuidance['uninformative-accessible-name'].wcag,
        problem: `${describe(node)} exposes the generic accessible name "${name}" in the browser accessibility tree, which lacks context on its own in a links or controls list.`,
        fix: checkGuidance['uninformative-accessible-name'].fix,
      });
    }

    if (isImage && (filenameNamePattern.test(name) || cameraFileNamePattern.test(name))) {
      push({
        ...base,
        check: 'filename-as-accessible-name',
        wcag: checkGuidance['filename-as-accessible-name'].wcag,
        problem: `${describe(node)} exposes the file name "${name}" as its accessible name in the browser accessibility tree instead of a description of the image.`,
        fix: checkGuidance['filename-as-accessible-name'].fix,
      });
    }

    const visibleText = node.visibleText?.trim() ?? '';
    if (visibleLabelMissingFromName(node, visibleText, name)) {
      push({
        ...base,
        check: 'label-in-name-mismatch',
        wcag: checkGuidance['label-in-name-mismatch'].wcag,
        problem: `${describe(node)} shows visible text "${visibleText}" while its browser accessibility-tree name is "${name}", which can prevent voice-control activation by the visible label.`,
        fix: `Make the accessible name start with the visible text, e.g. aria-label="${visibleText} ${name}".`,
      }, `visible text ${JSON.stringify(visibleText)}`);
    }
  }
}

function visibleLabelMissingFromName(node: ScreenReaderNode, visibleText: string, name: string): boolean {
  const normalizedVisible = normalizeText(visibleText);
  const isLeaf = node.childCount === 0;
  return labelInNameRoles.has(node.role)
    && isLeaf
    && !!normalizedVisible
    && visibleText.length <= 60
    && /[\p{L}\p{N}]/u.test(visibleText)
    && !normalizeText(name).includes(normalizedVisible);
}

function checkDuplicateNames(nodes: ScreenReaderNode[], push: PushFinding) {
  const controls = nodes.values().filter(node => node.ref && !node.ariaHidden && labelInNameRoles.has(node.role));
  const siblingsWithSameName = Map.groupBy(controls, node => {
    const normalized = normalizeText(node.name);
    return normalized ? `${node.parent ?? -1}|${node.role}|${normalized}` : undefined;
  });
  siblingsWithSameName.delete(undefined);

  for (const group of siblingsWithSameName.values()) {
    const targets = new Set(group.map(node => node.href));
    if (group.length < 2 || targets.has(null) || targets.size < 2)
      continue;
    const shownTargets = [...targets].slice(0, 4).join(', ');
    push({
      check: 'duplicate-accessible-name',
      wcag: checkGuidance['duplicate-accessible-name'].wcag,
      ref: group[0].ref,
      role: group[0].role,
      name: group[0].name,
      selector: group[0].selector,
      problem: `${group.length} sibling ${group[0].role}s share the browser accessible name "${group[0].name}" but lead to different targets (${shownTargets}).`,
      fix: checkGuidance['duplicate-accessible-name'].fix,
    }, `${group.length} siblings, targets: ${shownTargets}`);
  }
}

type ReadingAxis = {
  isInverted: (furthest: Rect, current: Rect) => boolean;
  sortKey: (rect: Rect) => number;
};

function readingAxis(horizontal: boolean, rtl: boolean): ReadingAxis {
  if (!horizontal)
    return { isInverted: (a, b) => a.y >= b.y + b.height - layoutTolerancePx, sortKey: rect => rect.y };
  if (rtl)
    return { isInverted: (a, b) => a.x + a.width <= b.x + layoutTolerancePx, sortKey: rect => -(rect.x + rect.width) };
  return { isInverted: (a, b) => a.x >= b.x + b.width - layoutTolerancePx, sortKey: rect => rect.x };
}

function visitsBackwards(rects: Rect[], axis: ReadingAxis): boolean {
  let furthest = rects[0];
  for (const current of rects.slice(1)) {
    if (axis.isInverted(furthest, current))
      return true;
    if (axis.sortKey(current) > axis.sortKey(furthest))
      furthest = current;
  }
  return false;
}

function checkReadingOrder(nodes: ScreenReaderNode[], push: PushFinding) {
  const childrenByParent = Map.groupBy(nodes.filter(isLayoutRelevant), node => node.parent ?? null);

  for (const [parentIndex, siblings] of childrenByParent) {
    if (parentIndex === null || siblings.length < 2)
      continue;
    const rects = siblings.map(node => node.rect);
    const rows = countBands(rects, 'y');
    const columns = countBands(rects, 'x');
    const horizontal = rows === 1 && columns > 1;
    const vertical = columns === 1 && rows > 1;
    if (!horizontal && !vertical)
      continue;

    const parent = nodes[parentIndex];
    const parentDirection = parent?.rect && parent.tagName !== 'iframe' ? parent.direction : siblings[0].direction;
    const rtl = parentDirection === 'rtl';
    const axis = readingAxis(horizontal, rtl);
    if (!visitsBackwards(rects, axis))
      continue;

    const visualOrder = [...siblings].sort((a, b) => axis.sortKey(a.rect) - axis.sortKey(b.rect));
    const label = (list: ScreenReaderNode[], quote = reportQuote) => list.slice(0, 6).map(node => describe(node, quote)).join(' -> ')
        + (list.length > 6 ? ` -> ... (+${list.length - 6})` : '');
    const parentText = parent ? shownTextDetail(parent) : undefined;
    const direction = rtl ? 'right-to-left ' : '';
    push({
      check: 'reading-order-mismatch',
      wcag: checkGuidance['reading-order-mismatch'].wcag,
      ref: parent?.ref ?? siblings[0].ref,
      role: parent?.role ?? 'generic',
      name: parent?.name ?? null,
      selector: parent?.selector ?? null,
      problem: `Inside ${parent ? describe(parent) : 'the page'}, the Playwright ARIA snapshot order is [${label(siblings)}] while the ${direction}visual order is [${label(visualOrder)}].`,
      fix: checkGuidance['reading-order-mismatch'].fix,
    }, `${parentText ? `${parentText}; ` : ''}snapshot order [${label(siblings, JSON.stringify)}]; ${direction}visual order [${label(visualOrder, JSON.stringify)}]`);
  }
}

function inheritAriaHidden(nodes: ScreenReaderNode[]): ScreenReaderNode[] {
  const hidden = nodes.map(node => node.ariaHidden);
  return nodes.map((node, index) => {
    if (node.parent !== null && hidden[node.parent])
      hidden[index] = true;
    return hidden[index] === node.ariaHidden ? node : { ...node, ariaHidden: true };
  });
}

/** @public */
export function analyzeScreenReader(
  rawNodes: ScreenReaderNode[],
  options: ScreenReaderAuditOptions
): ScreenReaderAuditResult {
  const nodes = restoreDistilledNames(inheritAriaHidden(rawNodes));

  const findings: ScreenReaderFinding[] = [];
  const details: (string | undefined)[] = [];
  const countByCheck = {
    'missing-accessible-name': 0,
    'uninformative-accessible-name': 0,
    'filename-as-accessible-name': 0,
    'label-in-name-mismatch': 0,
    'duplicate-accessible-name': 0,
    'reading-order-mismatch': 0,
  } satisfies Record<ScreenReaderCheck, number>;

  const push = (finding: ScreenReaderFinding, detail?: string) => {
    countByCheck[finding.check]++;
    if (countByCheck[finding.check] > options.maxFindingsPerCheck)
      return;
    findings.push(finding);
    details.push(detail);
  };

  const inconclusiveNames: ScreenReaderAuditResult['inconclusiveNames'] = { count: 0, elements: [] };
  const pushInconclusive = (element: InconclusiveName) => {
    if (++inconclusiveNames.count <= options.maxFindingsPerCheck)
      inconclusiveNames.elements.push(element);
  };

  if (options.checkNames) {
    checkAccessibleNames(nodes, push, pushInconclusive);
    checkDuplicateNames(nodes, push);
  }
  if (options.checkReadingOrder)
    checkReadingOrder(nodes, push);

  const truncatedChecks = (Object.keys(countByCheck) as ScreenReaderCheck[])
      .filter(check => countByCheck[check] > options.maxFindingsPerCheck);
  return { findings, details, countByCheck, truncatedChecks, inconclusiveNames };
}

const auditScreenReaderSchema = z.object({
  checkNames: z.boolean().default(true).describe('Check browser accessibility-tree name quality (missing, generic, filename, label-in-name, duplicate sibling names).'),
  checkReadingOrder: z.boolean().default(true).describe('Compare Playwright ARIA snapshot order against visual position to flag possible reading-order mismatches.'),
  maxElements: z.number().int().min(1).max(2000).default(400).describe('Maximum accessibility tree elements to analyze; extra elements are reported as truncated.'),
  maxFindingsPerCheck: z.number().int().min(1).max(200).default(20).describe('Maximum findings kept per check; the full count is still reported.'),
  reportFile: z.string().optional().describe('Output JSON report file name.'),
});

const auditScreenReader = defineTabTool({
  capability: 'core',
  schema: {
    name: 'audit_screen_reader',
    title: 'Audit accessibility tree names and reading order',
    description: 'Heuristic audit of browser accessibility-tree names and visual order versus Playwright ARIA snapshot order using element geometry. Does not drive a screen reader or verify announcements; manual assistive-technology verification is still required.',
    inputSchema: auditScreenReaderSchema,
    type: 'readOnly',
  },

  handle: async (tab, params, response) => {
    const reportPath = await reserveReportPath(tab.context, response, params.reportFile, 'audit-screen-reader');
    const ariaNodes = parseAriaSnapshot(await tab.page.ariaSnapshot({ mode: 'ai' }));

    const measurement = await measureScreenReaderElements(tab.page, ariaNodes, {
      maxElements: params.maxElements,
      checkNames: params.checkNames,
      needsName: index => ariaNodes[index].name === null && (params.checkReadingOrder || namedRoles.has(ariaNodes[index].role)),
      reportProgress: progress => response.reportProgress(progress),
    });
    const { factsByIndex, totalElements, analyzedElements, limitations } = measurement;
    const { unresolvedElements: unresolvedCount, unmeasuredNames, truncatedElements, stoppedAtFrameWorkLimit, stoppedAtRefWorkLimit } = limitations;

    const result = analyzeScreenReader(withElementFacts(ariaNodes, factsByIndex), params);

    const summary = summarizeFindings(result);
    const { totalFindings } = summary;

    const report = {
      version: 'v1',
      metadata: {
        url: tab.page.url(),
        options: params,
        generatedAt: new Date().toISOString(),
      },
      elements: {
        total: totalElements,
        analyzed: analyzedElements,
        unresolved: unresolvedCount,
        unmeasuredNames,
        truncated: truncatedElements > 0 || stoppedAtFrameWorkLimit !== null || stoppedAtRefWorkLimit !== null,
      },
      countByCheck: result.countByCheck,
      totalFindings,
      truncatedChecks: result.truncatedChecks,
      findings: result.findings,
      inconclusiveNames: result.inconclusiveNames,
    };

    const reportResource = await writeJsonReport(response, reportPath, report, {
      name: 'audit-screen-reader-report',
      title: 'Audit screen reader JSON report',
      description: 'JSON report for heuristic browser accessibility-tree name quality and reading-order findings (not real screen-reader output).',
    });
    response.setStructuredContent({
      kind: 'audit_screen_reader',
      report: reportResource,
      page: {
        url: tab.page.url(),
      },
      summary: {
        elementsTotal: totalElements,
        elementsAnalyzed: analyzedElements,
        elementsUnresolved: unresolvedCount,
        elementsWithoutMeasuredName: unmeasuredNames,
        elementsTruncated: truncatedElements,
        totalFindings,
        countByCheck: result.countByCheck,
        truncatedChecks: result.truncatedChecks,
      },
      checks: summary.checks,
      findings: summary.findings,
      inconclusiveNames: result.inconclusiveNames,
      reportUri: reportResource.uri,
    });

    response.addCode('// Read the accessibility tree with page.ariaSnapshot() and compared names and geometry against reading order.');
    response.addResult(renderScreenReaderSummary(result, summary, measurement, params, reportResource.path));
  },
});

const emptyFacts: ElementFacts = {
  tagName: null,
  selector: null,
  visibleText: null,
  href: null,
  accessibleName: null,
  nameMeasured: false,
  rect: null,
  direction: 'ltr',
  positionFixed: false,
  floating: false,
  ariaHidden: false,
};

function withElementFacts(ariaNodes: AriaTreeNode[], factsByIndex: ReadonlyMap<number, ElementFacts>): ScreenReaderNode[] {
  const childCounts = new Map<number, number>();
  for (const node of ariaNodes) {
    if (node.parent !== null)
      childCounts.set(node.parent, (childCounts.get(node.parent) ?? 0) + 1);
  }
  return ariaNodes.map((node, index) => ({
    ...node,
    ...(factsByIndex.get(index) ?? emptyFacts),
    ref: factsByIndex.has(index) ? node.ref : null,
    childCount: childCounts.get(index) ?? 0,
  }));
}

type Measurement = Awaited<ReturnType<typeof measureScreenReaderElements>>;

function elementCountSuffix({ totalElements, analyzedElements, limitations }: Measurement): string {
  if (limitations.stoppedAtRefWorkLimit !== null)
    return ` (stopped after ${analyzedElements} of ${totalElements}: timed-out ref lookups reached the ${limitations.stoppedAtRefWorkLimit}-operation limit; re-run once the page is stable)`;
  if (limitations.stoppedAtFrameWorkLimit !== null)
    return ` (stopped after ${analyzedElements} of ${totalElements}: timed-out frame work reached the ${limitations.stoppedAtFrameWorkLimit}-operation limit; re-run once the page is stable)`;
  if (limitations.truncatedElements > 0)
    return ` (truncated: analyzed the first ${analyzedElements} of ${totalElements}; raise maxElements to see the rest)`;
  return '';
}

function renderEmptySummaryLine(result: ScreenReaderAuditResult, measurement: Measurement, options: ScreenReaderAuditOptions): string {
  if (!options.checkNames && !options.checkReadingOrder)
    return '- No checks were enabled; nothing was evaluated.';
  if (measurement.analyzedElements === 0)
    return '- No accessibility-tree elements were analyzed; nothing was evaluated.';
  const { unresolvedElements, unmeasuredNames, truncatedElements, stoppedAtFrameWorkLimit, stoppedAtRefWorkLimit } = measurement.limitations;
  const partial = truncatedElements || unresolvedElements || unmeasuredNames || result.inconclusiveNames.count || stoppedAtFrameWorkLimit !== null || stoppedAtRefWorkLimit !== null;
  return partial
    ? '- No heuristic issues flagged, but coverage was partial (see warnings above); unevaluated or inconclusive elements were not tested.'
    : '- No heuristic issues flagged in the analyzed elements.';
}

function renderFindingLine({ role, name, selector, ref, detail }: ResponseFinding): string {
  return `- ${role}${name === null ? '' : ` ${JSON.stringify(name)}`}${selector ? ` (${selector})` : ''}${ref ? ` [ref=${ref}]` : ''}${detail ? `: ${detail}` : ''}`;
}

function summarizeFindings(result: ScreenReaderAuditResult) {
  const findings = result.findings.map(({ check, ref, role, name, selector }, index): ResponseFinding => {
    const detail = result.details[index];
    return detail === undefined ? { check, ref, role, name, selector } : { check, ref, role, name, selector, detail };
  });
  const shownChecks = (Object.keys(result.countByCheck) as ScreenReaderCheck[]).filter(check => findings.some(finding => finding.check === check));
  return {
    totalFindings: Object.values(result.countByCheck).reduce((sum, count) => sum + count, 0),
    checks: Object.fromEntries(shownChecks.map(check => [check, checkGuidanceFor(check, findings)])),
    findings,
  };
}

function renderScreenReaderSummary(result: ScreenReaderAuditResult, { totalFindings, checks, findings }: ReturnType<typeof summarizeFindings>, measurement: Measurement, options: ScreenReaderAuditOptions, reportPath: string): string {
  const { unresolvedElements, unmeasuredNames } = measurement.limitations;
  const findingBlocks = Object.entries(checks).map(([check, { wcag, fix }]) => [
    `[${check}] WCAG ${wcag}`,
    `Fix: ${fix}`,
    ...findings.flatMap(finding => finding.check === check ? [renderFindingLine(finding)] : []),
  ].join('\n'));
  return [
    `Elements analyzed: ${measurement.analyzedElements}${elementCountSuffix(measurement)}`,
    ...(unresolvedElements > 0
      ? [`WARNING: ${unresolvedElements} of these went stale before measurement (the page re-rendered mid-audit, or their frame stopped answering) and were not evaluated; findings may be incomplete. Re-run once the page is stable.`]
      : []),
    ...(unmeasuredNames > 0
      ? [`WARNING: accessible names could not be measured for ${unmeasuredNames} of these (axe-core could not be installed or run in their frame); name findings there rely on the snapshot alone.`]
      : []),
    ...(result.inconclusiveNames.count > 0
      ? [`Missing name inconclusive (no snapshot name, accessible name not measured; not counted as missing-accessible-name): ${result.inconclusiveNames.count}${result.inconclusiveNames.count > result.inconclusiveNames.elements.length ? ` (showing ${result.inconclusiveNames.elements.length})` : ''}`,
        ...result.inconclusiveNames.elements.map(element => `- ${element.role} ${element.selector ?? ''} Ref: ${element.ref}`.replace(/\s+/g, ' '))]
      : []),
    `Findings: ${totalFindings}`,
    'Check | Findings',
    '--- | ---',
    ...Object.entries(result.countByCheck).map(([check, count]) => `${check} | ${count}`),
    ...(result.truncatedChecks.length
      ? ['', `Showing at most ${options.maxFindingsPerCheck} findings per check; truncated: ${result.truncatedChecks.join(', ')}`]
      : []),
    '',
    findingBlocks.length ? findingBlocks.join('\n\n') : renderEmptySummaryLine(result, measurement, options),
    '',
    'Browser evidence only: this heuristic audit inspects browser accessibility-tree names and element geometry; it does not test actual screen-reader speech, announcements, or full-page assistive-technology behavior (manual verification required).',
    `JSON report: ${reportPath}`,
  ].join('\n');
}

export default [
  auditScreenReader,
];
