import { z } from 'zod';
import type { JSHandle, Page } from 'playwright-core';
import { measure } from '@/utils/telemetry';
import { safeIsoTimestampForFileName, sanitizeForFilePath } from '@/utils/fileUtils';
import { defineTabTool } from '@/tools/tool';
import { fileResource, orNone, reserveReportPath, writeJsonReport } from '@/tools/audits/report';

import type { Response } from '@/response';
import type { Tab } from '@/browser/tab';

type PressableKey = 'Tab' | 'Shift+Tab' | 'Enter';
type TargetRect = { x: number; y: number; width: number; height: number };
type TargetSpacing = 'clear' | 'crowded' | 'inconclusive';

/** @public */
export type FocusPoint = {
  focusIdentity?: string;
  role: string | null;
  name: string | null;
  tagName: string | null;
  id: string | null;
  href: string | null;
  text: string | null;
  boundingBox: TargetRect | null;
  targetBox?: TargetRect | null;
  inViewport: boolean;
  hasVisibleIndicator: boolean;
  isPointerTarget: boolean;
  inlineTarget: boolean;
  neighborTargets: TargetRect[];
  targetSpacing: TargetSpacing | null;
  obstruction: { sampled: number; blocked: number; blockedBy: string | null } | null;
  scrollX: number;
  scrollY: number;
};

type FocusObservation = FocusPoint & { documentFallback?: boolean };
type FocusStop = FocusPoint & { step: number; key: 'Tab' | 'Shift+Tab'; fingerprint: string; scrollDeltaX: number; scrollDeltaY: number; issues: string[] };

/** @public */
export type KeyboardAuditOptions = Omit<z.output<typeof auditKeyboardSchema>, 'reportFile' | 'settleAfterKeyMs'>;

type KeyboardAuditCallbacks = {
  pressKey: (key: PressableKey) => Promise<void>;
  getActiveElementInfo: () => Promise<FocusObservation>;
  onStep: (stop: FocusStop) => Promise<void>;
  getCurrentUrl: () => Promise<string>;
  activateSkipLink: () => Promise<boolean>;
  restorePage: (urlBefore: string) => Promise<void>;
  captureScreenshot: (label: string) => Promise<string>;
};

const MIN_TARGET_SIZE_PX = 24;
const maxTargetCandidates = 2000;
const maxSpacingVisits = 50_000;

const buildFingerprint = (point: FocusPoint) => point.focusIdentity ?? [point.role, point.name, point.href, point.tagName, point.id].join('|');

function isLikelySkipLink(point: FocusPoint): boolean {
  const role = (point.role ?? '').toLowerCase();
  if (role !== 'link' && role !== 'a' && point.tagName?.toUpperCase() !== 'A')
    return false;
  if (/\bskip\b/.test(`${point.name ?? ''} ${point.text ?? ''} ${point.id ?? ''}`.toLowerCase()))
    return true;
  const hash = point.href && URL.parse(point.href)?.hash.toLowerCase();
  return !!hash && /(main|content)/.test(hash);
}

function targetSizeVerdict(point: FocusPoint): 'pass' | 'fail' | 'inconclusive' {
  if (!point.isPointerTarget)
    return 'pass';
  if (point.targetBox === null)
    return 'inconclusive';
  const rect = point.targetBox ?? point.boundingBox;
  if (!rect || (rect.width >= MIN_TARGET_SIZE_PX && rect.height >= MIN_TARGET_SIZE_PX) || point.inlineTarget || point.targetSpacing === 'clear')
    return 'pass';
  return point.targetSpacing === 'crowded' ? 'fail' : 'inconclusive';
}

function detectFocusTrap(stops: FocusStop[], before: FocusPoint, stop: FocusStop, cycleWindow: number, lastDocumentIndex: number): string[] | undefined {
  const start = Math.max(stops.findLastIndex(prev => prev.key !== stop.key) + 1, stops.length - cycleWindow + 1);
  // A document stop can indicate wraparound; one iframe can represent many inner focus stops.
  if (lastDocumentIndex >= start || stop.tagName?.toUpperCase() === 'IFRAME')
    return undefined;
  const recent = stops.slice(start);
  const repeated = buildFingerprint(before) === stop.fingerprint || recent.some(prev => prev.fingerprint === stop.fingerprint);
  return repeated ? [...recent.map(prev => prev.fingerprint), stop.fingerprint] : undefined;
}

async function activateSkipLink(stop: FocusStop, callbacks: KeyboardAuditCallbacks) {
  const urlBefore = await callbacks.getCurrentUrl();
  const navigationOccurred = await callbacks.activateSkipLink();
  const after = await callbacks.getActiveElementInfo();
  const urlAfter = await callbacks.getCurrentUrl();
  const beforeParsed = URL.parse(urlBefore);
  const afterParsed = URL.parse(urlAfter);
  const activation = {
    attempted: true,
    hashChanged: !!beforeParsed && !!afterParsed && beforeParsed.hash !== afterParsed.hash,
    focusChanged: stop.fingerprint !== buildFingerprint(after),
    scrollChanged: stop.scrollY !== after.scrollY || stop.scrollX !== after.scrollX,
    navigationOccurred,
    urlBefore,
    urlAfter,
  };
  if (navigationOccurred && urlBefore !== urlAfter) {
    await callbacks.restorePage(urlBefore);
    return { activation, focusAfter: null };
  }
  return { activation, focusAfter: after };
}

/** @public */
export async function runKeyboardFocusAudit(options: KeyboardAuditOptions, callbacks: KeyboardAuditCallbacks) {
  const stops: FocusStop[] = [];
  const uniqueFingerprints = new Set<string>();
  const screenshots: string[] = [];
  const skipLink = { found: false, step: null as number | null, activated: false, activation: null as Awaited<ReturnType<typeof activateSkipLink>>['activation'] | null };
  const focusTrap = { detected: false, step: null as number | null, cycleFingerprint: null as string | null, recentFingerprints: [] as string[] };
  let lastKnownPoint: FocusObservation | null = null;
  let lastDocumentIndex = -1;
  let rootRepeats = 0;

  const recordIssue = async (stop: FocusStop, name: string, label: string) => {
    stop.issues.push(name);
    if (options.screenshotOnIssue && screenshots.length < options.maxIssueScreenshots)
      screenshots.push(await callbacks.captureScreenshot(`${label}-${stop.step}`));
  };

  for (let step = 1; step <= options.maxTabs; step++) {
    const key: FocusStop['key'] = options.includeShiftTab && step % 2 === 0 ? 'Shift+Tab' : 'Tab';
    const before = lastKnownPoint ?? await callbacks.getActiveElementInfo();
    await callbacks.pressKey(key);
    lastKnownPoint = await callbacks.getActiveElementInfo();
    const { documentFallback = false, ...after } = lastKnownPoint;

    const stop: FocusStop = { ...after, step, key, fingerprint: buildFingerprint(after), scrollDeltaX: after.scrollX - before.scrollX, scrollDeltaY: after.scrollY - before.scrollY, issues: [] };
    uniqueFingerprints.add(stop.fingerprint);

    if (options.checkFocusVisibility && !documentFallback && !stop.hasVisibleIndicator)
      await recordIssue(stop, 'no-visible-focus-indicator', 'focus-visibility');
    if (options.checkFocusJumps && (Math.abs(stop.scrollDeltaY) > options.jumpScrollThresholdPx || stop.boundingBox === null || !stop.inViewport))
      await recordIssue(stop, 'focus-jump-or-not-visible', 'focus-jump');
    if (options.checkTargetSize && targetSizeVerdict(stop) === 'fail')
      await recordIssue(stop, 'target-size-below-minimum', 'target-size');
    if (options.checkFocusObscured && stop.obstruction !== null && stop.obstruction.sampled > 0 && stop.obstruction.blocked === stop.obstruction.sampled)
      await recordIssue(stop, 'focus-entirely-obscured', 'focus-obscured');

    if (options.checkSkipLink && !skipLink.found && step <= options.skipLinkMaxTabs && isLikelySkipLink(stop)) {
      skipLink.found = true;
      skipLink.step = step;
      if (options.activateSkipLink) {
        const { activation, focusAfter } = await activateSkipLink(stop, callbacks);
        skipLink.activation = activation;
        skipLink.activated = true;
        lastKnownPoint = focusAfter;
      }
    }

    const isRoot = documentFallback || /^(?:html|body)$/i.test(stop.tagName ?? '');
    if (isRoot)
      lastDocumentIndex = stops.length;
    // Browsers that wrap around can focus the root twice in a row, but then move on. A third time means it is stuck.
    rootRepeats = isRoot && !documentFallback && !before.documentFallback && stop.fingerprint === buildFingerprint(before) ? rootRepeats + 1 : 0;
    const trapCycle = options.checkFocusTrap ? detectFocusTrap(stops, before, stop, options.cycleWindow, rootRepeats > 1 ? -1 : lastDocumentIndex) : undefined;
    if (trapCycle) {
      Object.assign(focusTrap, { detected: true, step, cycleFingerprint: stop.fingerprint, recentFingerprints: trapCycle });
      await recordIssue(stop, 'possible-focus-trap', 'focus-trap');
    }

    stops.push(stop);
    await callbacks.onStep(stop);
    if (trapCycle && options.stopOnCycle)
      break;
  }

  const stopsWithIssue = (issue: string) => stops.filter(stop => stop.issues.includes(issue));
  return {
    stops,
    uniqueFingerprints: uniqueFingerprints.size,
    skipLink,
    focusVisibilityIssues: stopsWithIssue('no-visible-focus-indicator'),
    focusJumpIssues: stopsWithIssue('focus-jump-or-not-visible'),
    targetSizeIssues: stopsWithIssue('target-size-below-minimum'),
    targetSizeInconclusive: options.checkTargetSize ? stops.filter(stop => targetSizeVerdict(stop) === 'inconclusive') : [],
    focusObscuredIssues: stopsWithIssue('focus-entirely-obscured'),
    focusTrap,
    screenshots,
  };
}

type FocusIdentityState = { identities: WeakMap<Element, number>; nextId: number };

type CollectFocusPointArgs = {
  checkTargetSize: boolean;
  checkFocusObscured: boolean;
  minTargetSize: number;
  maxTargetCandidates: number;
  maxSpacingVisits: number;
  maxTextLength: number;
  focusState: FocusIdentityState;
  documentId: number;
};

/**
 * Runs inside the page through `page.evaluate`, so it must stay self-contained.
 * @public
 */
export function collectFocusPoint({ checkTargetSize, checkFocusObscured, minTargetSize, maxTargetCandidates, maxSpacingVisits, maxTextLength, focusState, documentId }: CollectFocusPointArgs): FocusObservation {
  const pointerTargetSelector = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex^="-"]), [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"]';
  type Edges = { left: number; top: number; right: number; bottom: number };
  type Clip = Edges | 'unmeasurable';
  type Clips = { flow: Clip; absolute: Clip; fixed: Clip };
  type ChildReader = () => Node | null | 'inconclusive';

  const toRect = ({ x, y, width, height }: DOMRect): TargetRect => ({ x, y, width, height });
  const takesHits = (style: CSSStyleDeclaration) => style.visibility === 'visible' && style.pointerEvents !== 'none';
  const composedParent = (el: Element): Element | null => {
    const root = el.getRootNode();
    return el.assignedSlot ?? el.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  };
  const hasComposedAncestor = (el: Element, test: (node: Element) => boolean): boolean => {
    for (let node: Element | null = el; node; node = composedParent(node)) {
      if (test(node))
        return true;
    }
    return false;
  };
  const composedContains = (ancestor: Element, el: Element) => hasComposedAncestor(el, node => node === ancestor);

  let visited = 0;

  const readSiblings = (first: Node | null, step: (node: Node) => Node | null, accept: (node: Node) => boolean): ChildReader => {
    let node = first;
    return () => {
      for (; node; node = step(node)) {
        if (++visited > maxSpacingVisits)
          return 'inconclusive';
        if (accept(node)) {
          const found = node;
          node = step(node);
          return found;
        }
      }
      return null;
    };
  };

  const flatChildren = (el: Element): ChildReader => {
    const nextEl = (node: Node) => (node as Element).nextElementSibling;
    const root = el.getRootNode();
    if (el.shadowRoot || !(el instanceof HTMLSlotElement) || !(root instanceof ShadowRoot))
      return readSiblings((el.shadowRoot ?? el).firstElementChild, nextEl, () => true);
    const assigned = readSiblings(root.host.firstChild, node => node.nextSibling, node => (node as Element | Text).assignedSlot === el);
    let pending: ReturnType<ChildReader> | undefined = assigned();
    if (pending === null)
      return readSiblings(el.firstElementChild, nextEl, () => true);
    return () => {
      const node = pending ?? assigned();
      pending = undefined;
      return node;
    };
  };

  const clipOf = (style: CSSStyleDeclaration, clips: Clips): Clip => {
    if (style.position === 'absolute')
      return clips.absolute;
    return style.position === 'fixed' ? clips.fixed : clips.flow;
  };
  const intersect = (clip: Clip, other: Clip | null): Clip => {
    if (!other)
      return clip;
    if (clip === 'unmeasurable' || other === 'unmeasurable')
      return 'unmeasurable';
    return { left: Math.max(clip.left, other.left), top: Math.max(clip.top, other.top), right: Math.min(clip.right, other.right), bottom: Math.min(clip.bottom, other.bottom) };
  };
  const clipsToShape = (style: CSSStyleDeclaration) =>
    style.clipPath !== 'none' || (style.clip !== 'auto' && (style.position === 'absolute' || style.position === 'fixed'));

  const overflowClip = (el: Element, style: CSSStyleDeclaration, box: DOMRect): Clip | null => {
    const html = el instanceof HTMLElement;
    if (html && (style.display === 'inline' || /^table-(row|column|header|footer)/.test(style.display)))
      return null;
    const paint = /paint|strict|content/.test(style.contain);
    const clipX = paint || style.overflowX !== 'visible';
    const clipY = paint || style.overflowY !== 'visible';
    if (!clipX && !clipY)
      return null;
    if (!html && !(el instanceof SVGSVGElement && !el.ownerSVGElement))
      return 'unmeasurable';
    const layoutW = html ? el.offsetWidth : el.clientLeft + el.clientWidth + Number.parseFloat(style.borderRightWidth);
    const layoutH = html ? el.offsetHeight : el.clientTop + el.clientHeight + Number.parseFloat(style.borderBottomWidth);
    if (Math.abs(box.width - layoutW) > 1 || Math.abs(box.height - layoutH) > 1)
      return 'unmeasurable';
    const [pL, pT, pR, pB] = html ? [0, 0, 0, 0] : [style.paddingLeft, style.paddingTop, style.paddingRight, style.paddingBottom].map(Number.parseFloat);
    const left = box.left + el.clientLeft + pL;
    const top = box.top + el.clientTop + pT;
    return {
      left: clipX ? left : -Infinity,
      top: clipY ? top : -Infinity,
      right: clipX ? left + el.clientWidth - pL - pR : Infinity,
      bottom: clipY ? top + el.clientHeight - pT - pB : Infinity,
    };
  };

  const clipsInside = (el: Element, style: CSSStyleDeclaration, box: DOMRect, outer: Clips): Clips => {
    if (style.display === 'contents')
      return outer;
    if (clipsToShape(style))
      return { flow: 'unmeasurable', absolute: 'unmeasurable', fixed: 'unmeasurable' };
    const flow = intersect(clipOf(style, outer), overflowClip(el, style, box));
    const containsFixed = style.transform !== 'none' || style.perspective !== 'none' || style.filter !== 'none'
      || style.backdropFilter !== 'none' || /paint|layout|strict|content/.test(style.contain)
      || /transform|perspective|filter/.test(style.willChange) || style.containerType !== 'normal';
    return { flow, absolute: containsFixed || style.position !== 'static' ? flow : outer.absolute, fixed: containsFixed ? flow : outer.fixed };
  };

  const descendantRegion = (el: Element, style: CSSStyleDeclaration, box: DOMRect): DOMRect | null | 'inconclusive' => {
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    const unclipped: Edges = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
    const stack = [{ children: flatChildren(el), clips: clipsInside(el, style, box, { flow: unclipped, absolute: unclipped, fixed: unclipped }) }];
    while (stack.length) {
      const level = stack[stack.length - 1];
      const node = level.children();
      if (node === 'inconclusive')
        return 'inconclusive';
      if (!node) {
        stack.pop();
        continue;
      }
      if (!(node instanceof Element) || node.hasAttribute('inert'))
        continue;
      const nodeStyle = window.getComputedStyle(node);
      if (nodeStyle.display === 'none')
        continue;
      const nodeBox = node.getBoundingClientRect();
      if (takesHits(nodeStyle) && nodeBox.width > 0 && nodeBox.height > 0) {
        const visible = intersect(clipOf(nodeStyle, level.clips), nodeBox);
        if (visible === 'unmeasurable' || clipsToShape(nodeStyle))
          return 'inconclusive';
        if (visible.right > visible.left && visible.bottom > visible.top) {
          left = Math.min(left, visible.left);
          top = Math.min(top, visible.top);
          right = Math.max(right, visible.right);
          bottom = Math.max(bottom, visible.bottom);
        }
      }
      stack.push({ children: flatChildren(node), clips: clipsInside(node, nodeStyle, nodeBox, level.clips) });
    }
    return right > left ? new DOMRect(left, top, right - left, bottom - top) : null;
  };

  const pointerRegion = (el: Element, box: DOMRect): DOMRect | null | 'inconclusive' => {
    if (!el.matches(pointerTargetSelector) || el.matches(':disabled') || hasComposedAncestor(el, node => node.hasAttribute('inert')))
      return null;
    const style = window.getComputedStyle(el);
    if (!takesHits(style))
      return descendantRegion(el, style, box);
    return box.width > 0 && box.height > 0 ? box : null;
  };

  const sitsInsideSentence = (el: Element): boolean => {
    for (let scope: Element = el; scope.parentElement; scope = scope.parentElement) {
      if (Array.from(scope.parentElement.childNodes).some(node => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0))
        return true;
      if (!window.getComputedStyle(scope.parentElement).display.startsWith('inline'))
        return false;
    }
    return false;
  };

  const crowds = (center: { x: number; y: number }, neighbor: DOMRect): boolean => {
    const nx = Math.min(Math.max(center.x, neighbor.left), neighbor.right);
    const ny = Math.min(Math.max(center.y, neighbor.top), neighbor.bottom);
    if (Math.hypot(center.x - nx, center.y - ny) < minTargetSize / 2)
      return true;
    if (neighbor.width >= minTargetSize && neighbor.height >= minTargetSize)
      return false;
    return Math.hypot(center.x - (neighbor.left + neighbor.width / 2), center.y - (neighbor.top + neighbor.height / 2)) < minTargetSize;
  };

  const measureSpacing = (el: Element, rect: DOMRect): { spacing: TargetSpacing; neighbors: TargetRect[] } => {
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const inconclusive = { spacing: 'inconclusive' as const, neighbors: [] };
    let examined = 0;
    let unknownGeometry = false;
    const roots: (Document | ShadowRoot)[] = [document];
    for (let root = roots.pop(); root; root = roots.pop()) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const candidate = node as Element;
        if (++visited > maxSpacingVisits)
          return inconclusive;
        if (candidate.shadowRoot) {
          if (++examined > maxTargetCandidates)
            return inconclusive;
          roots.push(candidate.shadowRoot);
        }
        if (candidate === el || !candidate.matches(pointerTargetSelector))
          continue;
        if (++examined > maxTargetCandidates)
          return inconclusive;
        const box = candidate.getBoundingClientRect();
        if (!crowds(center, box) && !candidate.firstElementChild && !candidate.shadowRoot)
          continue;
        const other = pointerRegion(candidate, box);
        if (other === 'inconclusive') {
          if (visited > maxSpacingVisits)
            return inconclusive;
          unknownGeometry = true;
          continue;
        }
        if (other && crowds(center, other))
          return { spacing: 'crowded', neighbors: [toRect(other)] };
      }
    }
    return unknownGeometry ? inconclusive : { spacing: 'clear', neighbors: [] };
  };

  const paintsOver = (el: Element, focused: Element): boolean => {
    let paints = false;
    for (let node: Element | null = el; node && !composedContains(node, focused); node = composedParent(node)) {
      const style = window.getComputedStyle(node);
      if (style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0)
        return false;
      if (paints)
        continue;
      const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(style.backgroundColor);
      paints = style.backgroundImage !== 'none' || (alpha ? Number.parseFloat(alpha[1]) > 0 : style.backgroundColor !== 'transparent');
    }
    return paints;
  };

  const labelsOf = (el: Element) =>
    el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || el instanceof HTMLButtonElement ? Array.from(el.labels ?? []) : [];

  const measureObstruction = (focused: Element, clip: Edges): FocusPoint['obstruction'] => {
    const insetX = Math.min(1, (clip.right - clip.left) / 2);
    const insetY = Math.min(1, (clip.bottom - clip.top) / 2);
    const left = clip.left + insetX;
    const right = clip.right - insetX;
    const top = clip.top + insetY;
    const bottom = clip.bottom - insetY;
    const samples: [number, number][] = [[left, top], [right, top], [left, bottom], [right, bottom], [(left + right) / 2, (top + bottom) / 2]];
    const labels = focused instanceof HTMLButtonElement ? [] : labelsOf(focused);
    let blocked = 0;
    let blockedBy: string | null = null;
    for (const [x, y] of samples) {
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const nested = hit.shadowRoot.elementFromPoint(x, y);
        if (!nested || nested === hit)
          break;
        hit = nested;
      }
      if (!hit || composedContains(focused, hit) || composedContains(hit, focused) || labels.some(label => composedContains(label, hit)) || !paintsOver(hit, focused))
        continue;
      blocked++;
      if (!blockedBy) {
        const cls = typeof hit.className === 'string' ? hit.className.trim().split(/\s+/)[0] : '';
        blockedBy = `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ''}${cls ? `.${cls}` : ''}`;
      }
    }
    return { sampled: samples.length, blocked, blockedBy };
  };

  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement)
    focused = focused.shadowRoot.activeElement;
  const { scrollX, scrollY } = window;
  if (!focused) {
    return {
      documentFallback: true, role: null, name: null, tagName: null, id: null, href: null, text: null,
      boundingBox: null, inViewport: false, hasVisibleIndicator: false, isPointerTarget: false,
      inlineTarget: false, neighborTargets: [], targetSpacing: null, obstruction: null, scrollX, scrollY,
    };
  }

  let identity = focusState.identities.get(focused);
  if (identity === undefined)
    focusState.identities.set(focused, identity = focusState.nextId++);
  const rect = focused.getBoundingClientRect();
  const clip = {
    left: Math.max(rect.left, 0), top: Math.max(rect.top, 0),
    right: Math.min(rect.right, window.innerWidth), bottom: Math.min(rect.bottom, window.innerHeight),
  };
  const inViewport = clip.right > clip.left && clip.bottom > clip.top;
  const style = window.getComputedStyle(focused);
  const text = focused.textContent?.trim().slice(0, maxTextLength) || null;
  const idRoot = focused.getRootNode() as Document | ShadowRoot;
  const labelledBy = (focused.getAttribute('aria-labelledby') || '').split(/[ \t\n\f\r]+/)
      .flatMap(id => { const labelText = id && idRoot.getElementById(id)?.textContent?.trim(); return labelText ? [labelText] : []; }).join(' ');
  const label = labelsOf(focused)[0];
  let labelText = label?.textContent;
  if (label?.contains(focused)) {
    const [before, after] = [document.createRange(), document.createRange()];
    before.setStart(label, 0);
    before.setEndBefore(focused);
    after.setStartAfter(focused);
    after.setEnd(label, label.childNodes.length);
    labelText = `${before}${after}`;
  }
  const name = focused.getAttribute('aria-label') || labelledBy || focused.getAttribute('title')
    || labelText?.trim() || text;
  const region = pointerRegion(focused, rect);
  const pointerTarget = region !== null;
  const measured = region === 'inconclusive' ? null : region;
  let spacing: ReturnType<typeof measureSpacing> | null = null;
  if (checkTargetSize && region === 'inconclusive')
    spacing = { spacing: 'inconclusive', neighbors: [] };
  else if (checkTargetSize && measured && (measured.width < minTargetSize || measured.height < minTargetSize))
    spacing = measureSpacing(focused, measured);
  const fallbackElement = document.body ?? document.documentElement;
  const point: FocusObservation = {
    focusIdentity: `${documentId}:${identity}`,
    role: focused.getAttribute('role') || focused.tagName.toLowerCase(),
    name: name ? name.slice(0, maxTextLength) : null,
    tagName: focused.tagName,
    id: focused.id || null,
    href: focused instanceof HTMLAnchorElement ? focused.href : null,
    text,
    boundingBox: rect.width > 0 || rect.height > 0 ? toRect(rect) : null,
    inViewport,
    hasVisibleIndicator: (Number.parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none') || style.boxShadow !== 'none',
    documentFallback: focused === fallbackElement && !focused.matches(':focus'),
    isPointerTarget: pointerTarget,
    inlineTarget: pointerTarget && style.display.startsWith('inline') && sitsInsideSentence(focused),
    neighborTargets: spacing?.neighbors ?? [],
    targetSpacing: spacing?.spacing ?? null,
    obstruction: checkFocusObscured && inViewport ? measureObstruction(focused, clip) : null,
    scrollX,
    scrollY,
  };
  if (pointerTarget && region !== rect)
    point.targetBox = measured && toRect(measured);
  return point;
}

const executionContextGone = /Execution context was destroyed|Cannot find context/;
const documentReplaced = /JSHandles can be evaluated only in the context they were created|Execution context was destroyed/;

function createFocusReader(page: Page, options: Pick<KeyboardAuditOptions, 'checkTargetSize' | 'checkFocusObscured'>) {
  let focusState: JSHandle<FocusIdentityState> | undefined;
  let documentId = 0;
  const ensureFocusState = async () => {
    if (!focusState) {
      focusState = await page.evaluateHandle(() => ({ identities: new WeakMap<Element, number>(), nextId: 0 }));
      documentId++;
    }
    return focusState;
  };
  const evalFocus = (state: JSHandle<FocusIdentityState>) => page.evaluate(collectFocusPoint, {
    checkTargetSize: options.checkTargetSize, checkFocusObscured: options.checkFocusObscured,
    minTargetSize: MIN_TARGET_SIZE_PX, maxTargetCandidates, maxSpacingVisits, maxTextLength: 200, focusState: state, documentId,
  });
  return {
    read: async (): Promise<FocusObservation> => {
      const reused = !!focusState;
      const state = await ensureFocusState();
      try {
        return await evalFocus(state);
      } catch (error) {
        if (!reused || !(error instanceof Error) || (!executionContextGone.test(error.message) && !documentReplaced.test(error.message)))
          throw error;
        await focusState?.dispose().catch(() => undefined);
        focusState = undefined;
        return await evalFocus(await ensureFocusState());
      }
    },
    dispose: async () => { await focusState?.dispose(); },
  };
}

function createSkipLinkNavigation(tab: Tab, pressKey: (key: PressableKey) => Promise<void>) {
  const page = tab.page;
  let historyLengthBefore = 0;
  return {
    activateSkipLink: async (): Promise<boolean> => {
      const docState = await page.evaluateHandle(() => ({ document, historyLength: history.length }));
      try {
        historyLengthBefore = await docState.evaluate(state => state.historyLength);
        await pressKey('Enter');
        try {
          return !await page.evaluate(state => state.document === document, docState);
        } catch (error) {
          if (error instanceof Error && documentReplaced.test(error.message))
            return true;
          throw error;
        }
      } finally {
        await docState.dispose();
      }
    },
    restorePage: async (urlBefore: string): Promise<void> => {
      if (await page.evaluate(() => history.length) === historyLengthBefore + 1)
        await tab.goBack({ waitUntil: 'domcontentloaded' });
      if (tab.url() === urlBefore)
        return;
      await tab.waitForCompletion(async () => {
        await page.evaluate(url => window.location.replace(url), urlBefore);
        await page.waitForURL(url => url.href === urlBefore, { waitUntil: 'domcontentloaded' });
      });
    },
  };
}

const auditKeyboardSchema = z.object({
  settleAfterKeyMs: z.number().int().min(0).max(5000).optional().describe('Delay after each audit keypress. Defaults to the server settle timeout. Set to 0 for synchronous focus changes; delayed UI updates can be missed.'),
  maxTabs: z.number().int().min(1).max(200).default(50).describe('Maximum number of Tab keypresses.'),
  includeShiftTab: z.boolean().default(false).describe('Alternate with Shift+Tab during the sequence.'),
  stopOnCycle: z.boolean().default(true).describe('Stop once a possible focus cycle/trap is detected.'),
  cycleWindow: z.number().int().min(2).max(50).default(10).describe('Recent-window size used for cycle detection.'),
  checkSkipLink: z.boolean().default(true).describe('Check early focus stops for a skip link.'),
  skipLinkMaxTabs: z.number().int().min(1).max(20).default(3).describe('Maximum early steps to look for a skip link.'),
  activateSkipLink: z.boolean().default(false).describe('Press Enter when skip link is found.'),
  checkFocusTrap: z.boolean().default(true).describe('Flag repeated focus cycles as possible focus traps.'),
  checkFocusVisibility: z.boolean().default(true).describe('Check focus ring visibility heuristic.'),
  checkFocusJumps: z.boolean().default(true).describe('Detect large vertical scroll jumps and invisible focus.'),
  checkTargetSize: z.boolean().default(true).describe('Check target size against WCAG 2.2 SC 2.5.8 (24x24 CSS px, spacing/inline exceptions applied).'),
  checkFocusObscured: z.boolean().default(true).describe('Check that the focused element is not entirely hidden behind other content (WCAG 2.2 SC 2.4.11).'),
  jumpScrollThresholdPx: z.number().int().min(1).default(800).describe('Vertical scroll distance in pixels above which a focus change is flagged.'),
  screenshotOnIssue: z.boolean().default(false).describe('Capture screenshots for detected issues.'),
  maxIssueScreenshots: z.number().int().min(1).max(20).default(3).describe('Maximum screenshots saved when screenshotOnIssue=true.'),
  reportFile: z.string().optional().describe('Output JSON report file name.'),
});

function renderKeyboardSummary(result: Awaited<ReturnType<typeof runKeyboardFocusAudit>>, options: KeyboardAuditOptions, response: Response, reportPath: string): string {
  const describeEl = (stop: FocusStop) => `${stop.role ?? 'unknown-role'} ${stop.name ?? ''}`;
  const issues = (label: string, enabled: boolean, stops: FocusStop[], format: (stop: FocusStop) => string) => {
    if (!enabled)
      return [`${label}: not checked`];
    const preview = stops.slice(0, 10).map(stop => format(stop).replace(/\s+/g, ' ').trim());
    return [`${label}: ${stops.length}`, ...orNone(preview)];
  };
  let skipStatus = 'not found';
  if (!options.checkSkipLink)
    skipStatus = 'not checked';
  else if (result.skipLink.found)
    skipStatus = `found at step ${result.skipLink.step}${result.skipLink.activated ? ', activated' : ''}`;
  let trapStatus = 'no (within tested stops)';
  if (!options.checkFocusTrap)
    trapStatus = 'not checked';
  else if (result.focusTrap.detected)
    trapStatus = `yes (step ${result.focusTrap.step}; verify keyboard escape manually)`;
  return [
    `Unique focus stops: ${result.uniqueFingerprints}`,
    `Skip link: ${skipStatus}`,
    ...issues('No visible focus indicator', options.checkFocusVisibility, result.focusVisibilityIssues, stop => `- Step ${stop.step} (${stop.key}): ${describeEl(stop)}`),
    '',
    `Possible focus trap (heuristic focus cycle): ${trapStatus}`,
    ...issues('Focus jumps', options.checkFocusJumps, result.focusJumpIssues, stop => `- Step ${stop.step}: deltaY=${stop.scrollDeltaY}, inViewport=${stop.inViewport}`),
    '',
    ...issues('Target size below 24x24 CSS px (WCAG 2.2 SC 2.5.8, spacing and inline exceptions applied)', options.checkTargetSize, result.targetSizeIssues,
        stop => `- Step ${stop.step}: ${describeEl(stop)} is ${Math.round((stop.targetBox ?? stop.boundingBox)?.width ?? 0)}x${Math.round((stop.targetBox ?? stop.boundingBox)?.height ?? 0)} CSS px`),
    ...(result.targetSizeInconclusive.length ? issues(
        `Target size inconclusive (unmeasurable geometry or spacing search limit of ${maxTargetCandidates} candidates or ${maxSpacingVisits} elements)`,
        options.checkTargetSize, result.targetSizeInconclusive, stop => `- Step ${stop.step}: ${describeEl(stop)}`) : []),
    '',
    ...issues('Focus entirely obscured (WCAG 2.2 SC 2.4.11)', options.checkFocusObscured, result.focusObscuredIssues,
        stop => `- Step ${stop.step}: ${describeEl(stop)} hidden behind ${stop.obstruction?.blockedBy ?? 'other content'}`),
    ...(result.screenshots.length ? ['', 'Issue screenshots:', ...result.screenshots.map(filePath => `- ${response.formatFilePath(filePath)}`)] : []),
    '',
    'Browser evidence only: heuristic Tab-order checks cover only the reached focus stops; keyboard operability, escape paths, and assistive-technology behavior require manual verification.',
    `JSON report: ${reportPath}`,
  ].join('\n');
}

const auditKeyboard = defineTabTool({
  capability: 'core',
  schema: {
    name: 'audit_keyboard',
    title: 'Audit keyboard focus flow',
    description: 'Heuristic audit of keyboard tab order, focus visibility, jumps, skip links, and possible focus traps across tested focus stops; manual keyboard and assistive-technology verification is still required.',
    inputSchema: auditKeyboardSchema,
    type: 'destructive',
  },
  handle: async (tab, params, response) => {
    const { reportFile, settleAfterKeyMs, ...auditOptions } = params;
    const reportPath = await reserveReportPath(tab.context, response, reportFile, 'audit-keyboard');
    const focusReader = createFocusReader(tab.page, auditOptions);
    const pressKey = async (key: PressableKey) => {
      await tab.waitForCompletion(() => measure('keyboard.press', () => tab.page.keyboard.press(key), true), settleAfterKeyMs);
    };
    let result: Awaited<ReturnType<typeof runKeyboardFocusAudit>>;
    try {
      result = await runKeyboardFocusAudit(auditOptions, {
        pressKey,
        ...createSkipLinkNavigation(tab, pressKey),
        getActiveElementInfo: () => measure('focus.read', focusReader.read, true),
        onStep: async stop => { await response.reportProgress({ progress: stop.step, total: params.maxTabs, message: `Processed keyboard step ${stop.step}/${params.maxTabs}: ${stop.key}` }); },
        getCurrentUrl: async () => tab.url(),
        captureScreenshot: async label => {
          const file = await tab.saveFullPageScreenshot(`${sanitizeForFilePath(label)}-${safeIsoTimestampForFileName()}.png`);
          response.deleteFileOnError(file);
          return file;
        },
      });
    } finally {
      await focusReader.dispose();
    }

    const report = { version: 'v1', metadata: { url: tab.url(), options: params, generatedAt: new Date().toISOString() }, ...result };
    const reportResource = await writeJsonReport(response, reportPath, report, {
      name: 'audit-keyboard-report',
      title: 'Audit keyboard JSON report',
      description: 'JSON report for keyboard navigation, focus, and skip-link findings.',
    });
    const screenshots = result.screenshots.map((filePath, i) => fileResource(response, filePath, {
      name: `audit-keyboard-screenshot-${i + 1}`,
      title: `Audit keyboard issue screenshot ${i + 1}`,
      description: `Screenshot captured for keyboard audit issue ${i + 1}.`,
      mimeType: 'image/png',
    }));
    response.addCode('// Pressed Tab/Shift+Tab and audited focus behavior heuristics.');
    response.addResult(renderKeyboardSummary(result, auditOptions, response, reportResource.path), {
      kind: 'audit_keyboard',
      report: reportResource,
      page: { url: tab.url() },
      summary: {
        uniqueFocusStops: result.uniqueFingerprints,
        skipLinkFound: result.skipLink.found,
        skipLinkStep: result.skipLink.step,
        skipLinkActivated: result.skipLink.activated,
        focusVisibilityIssueCount: result.focusVisibilityIssues.length,
        focusJumpIssueCount: result.focusJumpIssues.length,
        targetSizeIssueCount: result.targetSizeIssues.length,
        targetSizeInconclusiveCount: result.targetSizeInconclusive.length,
        focusObscuredIssueCount: result.focusObscuredIssues.length,
        focusTrapDetected: result.focusTrap.detected,
        focusTrapStep: result.focusTrap.step,
        screenshotCount: result.screenshots.length,
      },
      screenshots,
      reportUri: reportResource.uri,
    });
  },
});

export default [auditKeyboard];
