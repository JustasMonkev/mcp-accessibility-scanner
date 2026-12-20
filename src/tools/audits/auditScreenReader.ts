import { z } from 'zod';
import { measure } from '@/utils/telemetry';
import { defineTabTool } from '@/tools/tool';
import { measureScreenReaderElements, type ElementFacts, type Rect } from '@/tools/audits/screenReaderMeasurement';
import { renderCheckSummaryTable, reserveReportPath, writeJsonReport } from '@/tools/audits/report';

/** @public */
export type { ElementFacts, Rect } from '@/tools/audits/screenReaderMeasurement';

type AriaTreeNode = { role: string; name: string | null; level: number | null; ref: string | null; depth: number; parent: number | null };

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

type ScreenReaderFinding = { check: ScreenReaderCheck; wcag: string; ref: string | null; role: string; name: string | null; selector: string | null; problem: string; fix: string };
type InconclusiveName = { ref: string; role: string; selector: string | null };
type ScreenReaderAuditOptions = { checkNames: boolean; checkReadingOrder: boolean; maxFindingsPerCheck: number };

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
const filenamePattern = /\.(jpe?g|png|gif|webp|svg|avif|bmp|tiff?|ico)$/i;
const cameraFileNamePattern = /^(img|dsc|dscn|pxl|screenshot|image|photo)[-_ ]?\d{3,}$/i;

const normalizeText = (value: string | null) =>
  value ? value.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/gu, ' ').trim() : '';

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

function describe(node: ScreenReaderNode): string {
  let label = 'no name';
  if (node.name)
    label = `"${node.name}"`;
  else if (node.visibleText)
    label = `showing "${node.visibleText.slice(0, 40)}"`;
  return `${node.role} ${label}${node.selector ? ` (${node.selector})` : ''}`;
}

function formsOneBand(rects: Rect[], axis: 'x' | 'y'): boolean {
  const spans = rects
      .map(rect => axis === 'x' ? { start: rect.x, size: rect.width, end: rect.x + rect.width } : { start: rect.y, size: rect.height, end: rect.y + rect.height })
      .sort((a, b) => a.start - b.start || a.size - b.size);
  const unique = spans.filter((span, i) => !i || span.start !== spans[i - 1].start || span.size !== spans[i - 1].size);
  const parent = unique.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i)
      i = parent[i] = parent[parent[i]];
    return i;
  };
  let bands = unique.length;
  for (let i = 0; i < unique.length && bands > 1; i++) {
    const a = unique[i];
    const first = root(i);
    for (let j = i + 1; j < unique.length && unique[j].start < a.end; j++) {
      if ((Math.min(a.end, unique[j].end) - unique[j].start) / Math.min(a.size, unique[j].size) < 0.5)
        continue;
      const second = root(j);
      if (first !== second) {
        parent[second] = first;
        bands--;
      }
    }
  }
  return bands === 1;
}

function isLayoutRelevant(node: ScreenReaderNode): node is ScreenReaderNode & { rect: Rect } {
  return !!node.ref && !!node.rect && !node.positionFixed && !node.floating && !node.ariaHidden
    && /[\p{L}\p{N}]/u.test(node.visibleText ?? '')
    && node.rect.width >= 2 && node.rect.height >= 2 && node.rect.x + node.rect.width > 0 && node.rect.y + node.rect.height > 0;
}

function checkAccessibleNames(nodes: ScreenReaderNode[], push: (finding: ScreenReaderFinding) => void, pushInconclusive: (el: InconclusiveName) => void) {
  const hasNamedControlAncestor = (index: number) => {
    for (let parentIndex = nodes[index].parent; parentIndex !== null; parentIndex = nodes[parentIndex].parent) {
      if (nodes[parentIndex].name?.trim() && labelInNameRoles.has(nodes[parentIndex].role))
        return true;
    }
    return false;
  };
  const emit = (node: ScreenReaderNode, check: ScreenReaderCheck, wcag: string, problem: string, fix: string) =>
    push({ ref: node.ref, role: node.role, name: node.name, selector: node.selector, check, wcag, problem, fix });

  for (const [index, node] of nodes.entries()) {
    if (!node.ref || node.ariaHidden)
      continue;
    const name = node.name?.trim() ?? '';
    const isImage = node.role === 'img' || node.role === 'image';
    if (!name) {
      if (!namedRoles.has(node.role) || (isImage && hasNamedControlAncestor(index)))
        continue;
      if (!node.nameMeasured) {
        pushInconclusive({ ref: node.ref, role: node.role, selector: node.selector });
        continue;
      }
      emit(node, 'missing-accessible-name', '4.1.2 Name, Role, Value',
          `${describe(node)} exposes no accessible name in the browser accessibility tree; assistive technology may announce only its role.`,
          isImage
            ? 'Describe it with alt text (or a <title> child for inline SVG), or mark it decorative with alt="" and aria-hidden="true".'
            : 'Give it visible text, an aria-label, or an aria-labelledby pointing at visible text.');
      continue;
    }
    if (namedRoles.has(node.role) && uninformativeNames.has(normalizeText(name))) {
      emit(node, 'uninformative-accessible-name', '2.4.4 Link Purpose (In Context) / 2.4.9',
          `${describe(node)} exposes the generic accessible name "${name}" in the browser accessibility tree, which lacks context on its own in a links or controls list.`,
          'Rename it after its destination or action (e.g. "Pricing details"), or extend it with visually hidden text.');
    }
    if (isImage && (filenamePattern.test(name) || cameraFileNamePattern.test(name))) {
      emit(node, 'filename-as-accessible-name', '1.1.1 Non-text Content',
          `${describe(node)} exposes the file name "${name}" as its accessible name in the browser accessibility tree instead of a description of the image.`,
          'Replace the alt text with a description of what the image shows.');
    }
    const visibleText = node.visibleText?.trim() ?? '';
    const normalizedVisible = normalizeText(visibleText);
    if (labelInNameRoles.has(node.role) && node.childCount === 0 && normalizedVisible && visibleText.length <= 60 && /[\p{L}\p{N}]/u.test(visibleText) && !normalizeText(name).includes(normalizedVisible)) {
      emit(node, 'label-in-name-mismatch', '2.5.3 Label in Name',
          `${describe(node)} shows visible text "${visibleText}" while its browser accessibility-tree name is "${name}", which can prevent voice-control activation by the visible label.`,
          `Make the accessible name start with the visible text, e.g. aria-label="${visibleText} ${name}".`);
    }
  }
}

function checkDuplicateNames(nodes: ScreenReaderNode[], push: (finding: ScreenReaderFinding) => void) {
  const groups = Map.groupBy(nodes.values().filter(node => node.ref && !node.ariaHidden && labelInNameRoles.has(node.role)), node => {
    const normalized = normalizeText(node.name);
    return normalized ? `${node.parent ?? -1}|${node.role}|${normalized}` : undefined;
  });
  groups.delete(undefined);
  for (const group of groups.values()) {
    const targets = new Set(group.map(node => node.href));
    if (group.length < 2 || targets.has(null) || targets.size < 2)
      continue;
    push({
      check: 'duplicate-accessible-name',
      wcag: '2.4.4 Link Purpose (In Context)',
      ref: group[0].ref,
      role: group[0].role,
      name: group[0].name,
      selector: group[0].selector,
      problem: `${group.length} sibling ${group[0].role}s share the browser accessible name "${group[0].name}" but lead to different targets (${[...targets].slice(0, 4).join(', ')}).`,
      fix: 'Give each one a distinct accessible name, or append visually hidden text that names its target.',
    });
  }
}

function checkReadingOrder(nodes: ScreenReaderNode[], push: (finding: ScreenReaderFinding) => void) {
  for (const [parentIndex, siblings] of Map.groupBy(nodes.filter(isLayoutRelevant), node => node.parent ?? null)) {
    if (parentIndex === null || siblings.length < 2)
      continue;
    const rects = siblings.map(node => node.rect);
    const singleRow = formsOneBand(rects, 'y');
    if (singleRow === formsOneBand(rects, 'x'))
      continue;
    const parent = nodes[parentIndex];
    const rtl = (parent?.rect && parent.tagName !== 'iframe' ? parent.direction : siblings[0].direction) === 'rtl';
    let isInverted: (a: Rect, b: Rect) => boolean = (a, b) => a.x >= b.x + b.width - 1;
    let sortKey: (rect: Rect) => number = rect => rect.x;
    if (!singleRow) {
      isInverted = (a, b) => a.y >= b.y + b.height - 1;
      sortKey = rect => rect.y;
    } else if (rtl) {
      isInverted = (a, b) => a.x + a.width <= b.x + 1;
      sortKey = rect => -(rect.x + rect.width);
    }

    let furthest = rects[0];
    let inverted = false;
    for (let i = 1; i < rects.length; i++) {
      if (isInverted(furthest, rects[i])) {
        inverted = true;
        break;
      }
      if (sortKey(rects[i]) > sortKey(furthest))
        furthest = rects[i];
    }
    if (!inverted)
      continue;

    const visualOrder = [...siblings].sort((a, b) => sortKey(a.rect) - sortKey(b.rect));
    const label = (list: ScreenReaderNode[]) => list.slice(0, 6).map(describe).join(' -> ') + (list.length > 6 ? ` -> ... (+${list.length - 6})` : '');
    push({
      check: 'reading-order-mismatch',
      wcag: '1.3.2 Meaningful Sequence',
      ref: parent?.ref ?? siblings[0].ref,
      role: parent?.role ?? 'generic',
      name: parent?.name ?? null,
      selector: parent?.selector ?? null,
      problem: `Inside ${parent ? describe(parent) : 'the page'}, the Playwright ARIA snapshot order is [${label(siblings)}] while the ${rtl ? 'right-to-left ' : ''}visual order is [${label(visualOrder)}].`,
      fix: 'Verify the intended sequence with assistive technology. If it is confusing, align the source and visual order.',
    });
  }
}

/** @public */
export function analyzeScreenReader(rawNodes: ScreenReaderNode[], options: ScreenReaderAuditOptions) {
  const hidden = rawNodes.map(node => node.ariaHidden);
  const nodes = rawNodes.map((node, index) => {
    if (node.parent !== null && hidden[node.parent])
      hidden[index] = true;
    const ariaHidden = hidden[index];
    const name = node.name === null && node.accessibleName ? node.accessibleName : node.name;
    return ariaHidden === node.ariaHidden && name === node.name ? node : { ...node, ariaHidden, name };
  });
  const findings: ScreenReaderFinding[] = [];
  const countByCheck = {
    'missing-accessible-name': 0, 'uninformative-accessible-name': 0, 'filename-as-accessible-name': 0,
    'label-in-name-mismatch': 0, 'duplicate-accessible-name': 0, 'reading-order-mismatch': 0,
  } satisfies Record<ScreenReaderCheck, number>;
  const push = (finding: ScreenReaderFinding) => {
    if (++countByCheck[finding.check] <= options.maxFindingsPerCheck)
      findings.push(finding);
  };
  const inconclusiveNames: { count: number; elements: InconclusiveName[] } = { count: 0, elements: [] };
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
  const truncatedChecks = (Object.keys(countByCheck) as ScreenReaderCheck[]).filter(check => countByCheck[check] > options.maxFindingsPerCheck);
  return { findings, countByCheck, truncatedChecks, inconclusiveNames };
}

const emptyFacts: ElementFacts = {
  tagName: null, selector: null, visibleText: null, href: null, accessibleName: null,
  nameMeasured: false, rect: null, direction: 'ltr', positionFixed: false, floating: false, ariaHidden: false,
};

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
    const ariaNodes = parseAriaSnapshot(await measure('screenReader.inspect', () => tab.page.ariaSnapshot({ mode: 'ai' }), true));
    const measurement = await measureScreenReaderElements(tab.page, ariaNodes, {
      maxElements: params.maxElements,
      checkNames: params.checkNames,
      needsName: index => ariaNodes[index].name === null && (params.checkReadingOrder || namedRoles.has(ariaNodes[index].role)),
      reportProgress: progress => response.reportProgress(progress),
    });
    const { factsByIndex, totalElements, analyzedElements, limitations } = measurement;
    const { unresolvedElements, unmeasuredNames, truncatedElements, stoppedAtFrameWorkLimit, stoppedAtRefWorkLimit } = limitations;
    const childCounts = new Map<number, number>();
    for (const node of ariaNodes) {
      if (node.parent !== null)
        childCounts.set(node.parent, (childCounts.get(node.parent) ?? 0) + 1);
    }
    const result = analyzeScreenReader(ariaNodes.map((node, index) => ({
      ...node,
      ...(factsByIndex.get(index) ?? emptyFacts),
      ref: factsByIndex.has(index) ? node.ref : null,
      childCount: childCounts.get(index) ?? 0,
    })), params);
    const totalFindings = Object.values(result.countByCheck).reduce((sum, count) => sum + count, 0);

    const report = {
      version: 'v1',
      metadata: { url: tab.page.url(), options: params, generatedAt: new Date().toISOString() },
      elements: {
        total: totalElements,
        analyzed: analyzedElements,
        unresolved: unresolvedElements,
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

    let suffix = '';
    if (stoppedAtRefWorkLimit !== null)
      suffix = ` (stopped after ${analyzedElements} of ${totalElements}: timed-out ref lookups reached the ${stoppedAtRefWorkLimit}-operation limit; re-run once the page is stable)`;
    else if (stoppedAtFrameWorkLimit !== null)
      suffix = ` (stopped after ${analyzedElements} of ${totalElements}: timed-out frame work reached the ${stoppedAtFrameWorkLimit}-operation limit; re-run once the page is stable)`;
    else if (truncatedElements > 0)
      suffix = ` (truncated: analyzed the first ${analyzedElements} of ${totalElements}; raise maxElements to see the rest)`;

    const partial = truncatedElements || unresolvedElements || unmeasuredNames || result.inconclusiveNames.count || stoppedAtFrameWorkLimit !== null || stoppedAtRefWorkLimit !== null;
    let emptyLine = partial
      ? '- No heuristic issues flagged, but coverage was partial (see warnings above); unevaluated or inconclusive elements were not tested.'
      : '- No heuristic issues flagged in the analyzed elements.';
    if (!params.checkNames && !params.checkReadingOrder)
      emptyLine = '- No checks were enabled; nothing was evaluated.';
    else if (analyzedElements === 0)
      emptyLine = '- No accessibility-tree elements were analyzed; nothing was evaluated.';

    const inc = result.inconclusiveNames;
    const findingLines = result.findings.map(finding => `- [${finding.check}] WCAG ${finding.wcag} — ${finding.problem}\n  Fix: ${finding.fix}${finding.ref ? `\n  Ref: ${finding.ref}` : ''}`);
    const markdown = [
      `Elements analyzed: ${analyzedElements}${suffix}`,
      ...(unresolvedElements > 0 ? [`WARNING: ${unresolvedElements} of these went stale before measurement (the page re-rendered mid-audit, or their frame stopped answering) and were not evaluated; findings may be incomplete. Re-run once the page is stable.`] : []),
      ...(unmeasuredNames > 0 ? [`WARNING: accessible names could not be measured for ${unmeasuredNames} of these (axe-core could not be installed or run in their frame); name findings there rely on the snapshot alone.`] : []),
      ...(inc.count > 0 ? [
        `Missing name inconclusive (no snapshot name, accessible name not measured; not counted as missing-accessible-name): ${inc.count}${inc.count > inc.elements.length ? ` (showing ${inc.elements.length})` : ''}`,
        ...inc.elements.map(element => `- ${element.role} ${element.selector ?? ''} Ref: ${element.ref}`.replace(/\s+/g, ' ')),
      ] : []),
      ...renderCheckSummaryTable(totalFindings, result.countByCheck, result.truncatedChecks, params.maxFindingsPerCheck),
      '',
      ...(findingLines.length ? findingLines : [emptyLine]),
      '',
      'Browser evidence only: this heuristic audit inspects browser accessibility-tree names and element geometry; it does not test actual screen-reader speech, announcements, or full-page assistive-technology behavior (manual verification required).',
      `JSON report: ${reportResource.path}`,
    ].join('\n');

    response.addCode('// Read the accessibility tree with page.ariaSnapshot() and compared names and geometry against reading order.');
    response.addResult(markdown, {
      kind: 'audit_screen_reader',
      report: reportResource,
      page: { url: tab.page.url() },
      summary: {
        elementsTotal: totalElements,
        elementsAnalyzed: analyzedElements,
        elementsUnresolved: unresolvedElements,
        elementsWithoutMeasuredName: unmeasuredNames,
        elementsTruncated: truncatedElements,
        totalFindings,
        countByCheck: result.countByCheck,
        truncatedChecks: result.truncatedChecks,
      },
      findings: result.findings,
      inconclusiveNames: inc,
      reportUri: reportResource.uri,
    });
  },
});

export default [auditScreenReader];
