/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { frameConcurrency, frameReadTimeoutMs, injectAxeForNames, withFrameTimeout } from './axe.js';
import { withConcurrency } from '../../utils/timeout.js';

import type * as playwright from 'playwright-core';

/** @public */
export type Rect = { x: number; y: number; width: number; height: number };

/** @public */
export type ElementFacts = {
  tagName: string | null;
  selector: string | null;
  visibleText: string | null;
  href: string | null;
  accessibleName: string | null;
  nameMeasured: boolean;
  rect: Rect | null;
  direction: 'ltr' | 'rtl';
  positionFixed: boolean;
  floating: boolean;
  ariaHidden: boolean;
};

type ScreenReaderMeasurementOptions = {
  maxElements: number;
  checkNames: boolean;
  needsName?: (nodeIndex: number) => boolean;
  reportProgress?: (progress: { progress: number; total: number; message: string }) => Promise<void>;
};

type ElementFactsInput<T> = T[] | { elements: T[]; measureNames: boolean; measureNameMask?: boolean[] };

const measureChunkSize = 200;
const refResolutionTimeoutMs = 1000;

function collectElementFacts(input: ElementFactsInput<SVGElement | HTMLElement>): ElementFacts[] {
  const { elements, measureNames, measureNameMask } = Array.isArray(input)
    ? { elements: input, measureNames: true, measureNameMask: undefined }
    : input;
  const memo = <V>(fn: (el: Element) => V) => {
    const cache = new Map<Element, V>();
    return (el: Element): V => {
      if (!cache.has(el))
        cache.set(el, fn(el));
      return cache.get(el) as V;
    };
  };
  const getStyle = memo(el => window.getComputedStyle(el));
  const getRect = memo(el => el.getBoundingClientRect());
  const textCache = new Map<Element, string>();
  const ariaHiddenCache = new Map<Element, boolean>();
  const ancestorHiddenCache = { none: new Map<Element, boolean>(), absolute: new Map<Element, boolean>(), fixed: new Map<Element, boolean>() };

  const parentInComposedTree = (el: Element): Element | null => {
    const root = el.getRootNode();
    return el.assignedSlot ?? el.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  };
  const referenceBoxSize = (el: Element, s: CSSStyleDeclaration, box: string): { width: number; height: number } => {
    if (!(el instanceof HTMLElement))
      return getRect(el);
    const px = (v: string) => parseFloat(v) || 0;
    if (box === 'border-box')
      return { width: el.offsetWidth, height: el.offsetHeight };
    if (box === 'margin-box')
      return { width: el.offsetWidth + px(s.marginLeft) + px(s.marginRight), height: el.offsetHeight + px(s.marginTop) + px(s.marginBottom) };
    if (box === 'padding-box')
      return { width: el.clientWidth, height: el.clientHeight };
    if (box === 'content-box')
      return { width: el.clientWidth - px(s.paddingLeft) - px(s.paddingRight), height: el.clientHeight - px(s.paddingTop) - px(s.paddingBottom) };
    return getRect(el);
  };
  const insetClipsEverything = (clipPath: string, el: Element, s: CSSStyleDeclaration): boolean => {
    const match = /^inset\(([^)]*)\)(?:\s+([a-z-]+))?/.exec(clipPath);
    if (!match)
      return false;
    const args = match[1].split(' round ')[0].trim().split(/\s+/);
    const { width, height } = referenceBoxSize(el, s, match[2] ?? 'border-box');
    const toPx = (v: string, size: number) => v.endsWith('%') ? (parseFloat(v) / 100) * size : parseFloat(v);
    return height - toPx(args[0], height) - toPx(args[2] ?? args[0], height) <= 0
      || width - toPx(args[3] ?? args[1] ?? args[0], width) - toPx(args[1] ?? args[0], width) <= 0;
  };
  const transformCollapses = (el: Element, transform: string): boolean => {
    if (transform === 'none')
      return false;
    const singular = (a: number, b: number, c: number, d: number) => {
      const m = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
      return Math.abs(a * d - b * c) <= 1e-12 * m * m;
    };
    const m2 = /^matrix\(([^)]*)\)/.exec(transform);
    if (m2) {
      const v = m2[1].split(',').map(parseFloat);
      return singular(v[0], v[1], v[2], v[3]);
    }
    const m3 = /^matrix3d\(([^)]*)\)/.exec(transform);
    if (!m3)
      return false;
    const v = m3[1].split(',').map(parseFloat);
    if (v[3] !== 0 || v[7] !== 0 || v[11] !== 0 || v[15] !== 1 || !singular(v[0], v[1], v[4], v[5]))
      return false;
    for (let node = parentInComposedTree(el); node; node = parentInComposedTree(node)) {
      const s = getStyle(node);
      if (s.perspective !== 'none' || s.transformStyle === 'preserve-3d')
        return false;
    }
    return true;
  };
  const nonGeometricHidden = (el: Element, s: CSSStyleDeclaration): boolean | null => {
    if (s.display === 'none' || s.opacity === '0')
      return true;
    if (s.display === 'contents')
      return false;
    return (s.transformStyle !== 'preserve-3d' && transformCollapses(el, s.transform))
      || ((s.position === 'absolute' || s.position === 'fixed') && s.clip === 'rect(0px, 0px, 0px, 0px)')
      || insetClipsEverything(s.clipPath, el, s) ? true : null;
  };
  const outOfFlow = (s: CSSStyleDeclaration): 'absolute' | 'fixed' | null =>
    s.position === 'absolute' || s.position === 'fixed' ? s.position : null;
  const isContainingBlock = (s: CSSStyleDeclaration) => s.position !== 'static' || s.transform !== 'none';
  const collapsedClippingBox = (s: CSSStyleDeclaration, el: Element) => s.overflow !== 'visible' && (getRect(el).width <= 1 || getRect(el).height <= 1);
  const visibilityHidden = (el: Element) => { const v = getStyle(el).visibility; return v === 'hidden' || v === 'collapse'; };

  const ancestorSubtreeHidden = (el: Element): boolean => {
    let escaping = outOfFlow(getStyle(el));
    const trail: [Map<Element, boolean>, Element][] = [];
    let hidden = false;
    for (let node = parentInComposedTree(el); node; node = parentInComposedTree(node)) {
      const stateMap = ancestorHiddenCache[escaping ?? 'none'];
      const cached = stateMap.get(node);
      if (cached !== undefined) {
        hidden = cached;
        break;
      }
      trail.push([stateMap, node]);
      const s = getStyle(node);
      const decided = nonGeometricHidden(node, s);
      if (decided) {
        hidden = true;
        break;
      }
      if (decided === null) {
        const binds = escaping === 'fixed' ? (s.transform !== 'none' || s.perspective !== 'none' || s.filter !== 'none') : isContainingBlock(s);
        if (collapsedClippingBox(s, node) && (!escaping || binds)) {
          hidden = true;
          break;
        }
        const nodeOOF = outOfFlow(s);
        if (nodeOOF)
          escaping = nodeOOF;
        else if (binds)
          escaping = null;
      }
    }
    for (const [stateMap, visited] of trail)
      stateMap.set(visited, hidden);
    return hidden;
  };

  const sightedText = (el: Element, clipState: 'none' | 'escapable' = 'none'): string => {
    const cached = clipState === 'none' ? textCache.get(el) : undefined;
    if (cached !== undefined)
      return cached;
    let text = '';
    const ownTextVisible = clipState === 'none' && !visibilityHidden(el);
    let children: ArrayLike<Node> & Iterable<Node> = el.childNodes;
    if (el.shadowRoot)
      children = el.shadowRoot.childNodes;
    else if (el instanceof HTMLSlotElement)
      children = el.assignedNodes({ flatten: true });
    for (const child of children) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (ownTextVisible)
          text += child.nodeValue ?? '';
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE)
        continue;
      const childEl = child as Element;
      const s = getStyle(childEl);
      const decided = nonGeometricHidden(childEl, s);
      if (decided)
        continue;
      let childState = clipState;
      if (decided === null) {
        const containingBlock = isContainingBlock(s);
        if (clipState === 'escapable') {
          if (outOfFlow(s))
            childState = 'none';
          else if (containingBlock)
            continue;
        }
        if (childState === 'none' && collapsedClippingBox(s, childEl)) {
          if (containingBlock)
            continue;
          childState = 'escapable';
        }
      }
      const childText = sightedText(childEl, childState);
      if (childText)
        text += ` ${childText}`;
    }
    const value = text.replace(/\s+/g, ' ').trim();
    if (clipState === 'none')
      textCache.set(el, value);
    return value;
  };

  const isAriaHidden = (el: Element): boolean => {
    const trail: Element[] = [];
    let hidden = false;
    for (let node: Element | null = el; node; node = parentInComposedTree(node)) {
      const cached = ariaHiddenCache.get(node);
      if (cached !== undefined) {
        hidden = cached;
        break;
      }
      trail.push(node);
      if (node.getAttribute('aria-hidden')?.toLowerCase() === 'true') {
        hidden = true;
        break;
      }
    }
    for (const visited of trail)
      ariaHiddenCache.set(visited, hidden);
    return hidden;
  };

  const visibleTextOf = (el: SVGElement | HTMLElement): string => {
    const s = getStyle(el);
    if ((nonGeometricHidden(el, s) ?? collapsedClippingBox(s, el)) || ancestorSubtreeHidden(el))
      return '';
    if (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type))
      return visibilityHidden(el) ? '' : el.value.trim();
    return sightedText(el);
  };

  const axe = measureNames && (!measureNameMask || measureNameMask.some(Boolean)) ? window.__mcpAccessibilityScannerAxe : undefined;
  let measureName = (_el: Element) => ({ accessibleName: null as string | null, nameMeasured: false });
  let ownsAxeTree = false;
  if (typeof axe?.setup === 'function' && typeof axe?.commons?.text?.accessibleText === 'function') {
    try {
      axe.setup(document);
      ownsAxeTree = true;
      measureName = el => {
        try { return { accessibleName: axe.commons.text.accessibleText(el).replace(/\s+/g, ' ').trim() || null, nameMeasured: true }; } catch { return { accessibleName: null, nameMeasured: false }; }
      };
    } catch {}
  }

  try {
    return elements.map((el, index): ElementFacts => {
      const rect = getRect(el);
      const style = getStyle(el);
      const text = visibleTextOf(el);
      const nameResult = measureNames && (!measureNameMask || measureNameMask[index]) ? measureName(el) : { accessibleName: null, nameMeasured: false };
      return {
        tagName: el.tagName.toLowerCase(),
        selector: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.classList[0] ? `.${el.classList[0]}` : ''}`,
        visibleText: text ? text.slice(0, 200) : null,
        href: el instanceof HTMLAnchorElement && el.hasAttribute('href') ? el.href : null,
        ...nameResult,
        rect: { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width, height: rect.height },
        direction: style.direction === 'rtl' ? 'rtl' : 'ltr',
        positionFixed: style.position === 'fixed',
        floating: style.float !== 'none',
        ariaHidden: isAriaHidden(el),
      };
    });
  } finally {
    if (ownsAxeTree)
      axe?.teardown();
  }
}

/** @public */
export async function readElementFacts(
  target: Pick<playwright.Frame, 'evaluate'>,
  input: ElementFactsInput<playwright.ElementHandle<SVGElement | HTMLElement>>,
): Promise<ElementFacts[]> {
  return target.evaluate(collectElementFacts, input);
}

type WorkPool = { limit: number; inFlight: number; timedOut: number; waiters: Set<() => void> };
type WorkResult<T> = { state: 'complete'; value: T } | { state: 'timedOut'; pending: Promise<T> } | { state: 'saturated' };

const workPoolsByPage = new WeakMap<playwright.Page, { frames: WorkPool; refs: WorkPool }>();
const workDeadline = Symbol('screen-reader work deadline');
const createWorkPool = (limit: number): WorkPool => ({ limit, inFlight: 0, timedOut: 0, waiters: new Set() });

async function runBoundedWork<T>(pool: WorkPool, start: () => Promise<T>, fallback: T, timeoutMs: number): Promise<WorkResult<T>> {
  const wake = () => {
    for (const fn of pool.waiters)
      fn();
    pool.waiters.clear();
  };
  while (pool.inFlight >= pool.limit) {
    if (pool.timedOut >= pool.limit)
      return { state: 'saturated' };
    await new Promise<void>(resolve => pool.waiters.add(resolve));
  }
  pool.inFlight++;
  let settled = false;
  let timedOut = false;
  const pending = Promise.resolve().then(start).catch(() => fallback).then(value => {
    settled = true;
    pool.inFlight--;
    if (timedOut)
      pool.timedOut--;
    wake();
    return value;
  });
  const result = await withFrameTimeout<T | typeof workDeadline>(pending, workDeadline, timeoutMs);
  if (result !== workDeadline)
    return { state: 'complete', value: result };
  if (!settled) {
    timedOut = true;
    if (++pool.timedOut === pool.limit)
      wake();
  }
  return { state: 'timedOut', pending };
}

export async function measureScreenReaderElements(
  page: playwright.Page,
  ariaNodes: readonly { ref: string | null }[],
  options: ScreenReaderMeasurementOptions,
) {
  const refIndexes = ariaNodes.flatMap((node, index) => node.ref ? [index] : []);
  type Measured = { index: number; handle: playwright.ElementHandle<SVGElement | HTMLElement>; frame?: playwright.Frame; pendingCheck?: Promise<unknown> };
  const factsByIndex = new Map<number, ElementFacts>();
  const axeByFrame = new Map<playwright.Frame, boolean>();
  const unavailableFrames = new Set<playwright.Frame>();
  let unmeasuredNames = 0;
  let analyzedElements = 0;
  let reachable = 0;
  let frameWorkSaturated = false;
  let refWorkSaturated = false;
  const pools = workPoolsByPage.get(page) ?? { frames: createWorkPool(frameConcurrency), refs: createWorkPool(measureChunkSize) };
  workPoolsByPage.set(page, pools);

  const runFrameWork = async <T>(start: () => Promise<T>, fallback: T, frame: playwright.Frame) => {
    const result = await runBoundedWork(pools.frames, start, fallback, frameReadTimeoutMs(frame));
    frameWorkSaturated ||= result.state === 'saturated';
    return result;
  };
  const holdUnavailable = <T>(frame: playwright.Frame, pending: Promise<T>, onSettle?: (v: T) => void) => {
    unavailableFrames.add(frame);
    void pending.then(v => {
      if (onSettle)
        onSettle(v);
      else
        unavailableFrames.delete(frame);
    });
  };
  const dispose = ({ handle, pendingCheck }: Measured) => {
    const release = () => handle.dispose().catch(() => undefined);
    void (pendingCheck ? pendingCheck.then(release) : release());
  };
  const resolveRefHandle = async (index: number): Promise<Measured | null> => {
    const lookup = await runBoundedWork(pools.refs, () => { analyzedElements++; return page.$(`aria-ref=${ariaNodes[index].ref}`); }, null, refResolutionTimeoutMs);
    if (lookup.state === 'complete')
      return lookup.value && { index, handle: lookup.value };
    if (lookup.state === 'timedOut')
      void lookup.pending.then(handle => handle && dispose({ index, handle }));
    else
      refWorkSaturated = true;
    return null;
  };

  const groupByFrame = async (chunk: number[]) => {
    const entries = (await Promise.all(chunk.map(resolveRefHandle))).filter(e => e !== null);
    const mainFrame = page.mainFrame();
    if (page.frames().length === 1)
      return Map.groupBy(entries, () => mainFrame);

    const resolveOwner = async (entry: Measured) => {
      const lookup = await runFrameWork(() => entry.handle.ownerFrame(), null, mainFrame);
      if (lookup.state === 'complete' && lookup.value)
        return (entry.frame = lookup.value);
      if (lookup.state === 'timedOut')
        void lookup.pending.then(() => dispose(entry));
      else
        dispose(entry);
      return null;
    };

    const groups = Map.groupBy(entries, e => ariaNodes[e.index].ref?.replace(/e\d+$/, ''));
    const remaining = await withConcurrency([...groups.values()], async ([first, ...rest]) => {
      const frame = await resolveOwner(first);
      if (!frame || !rest.length || unavailableFrames.has(frame))
        return rest;
      const check = await runFrameWork(() => frame.evaluate(els => els.map(el => el.ownerDocument === document), rest.map(e => e.handle)), null, frame);
      if (check.state === 'timedOut') {
        holdUnavailable(frame, check.pending);
        for (const entry of rest)
          entry.pendingCheck = check.pending;
        return rest;
      }
      if (check.state === 'complete') {
        check.value?.forEach((sameDoc, pos) => {
          if (sameDoc)
            rest[pos].frame = frame;
        });
      }
      return rest.filter(e => !e.frame);
    });
    await withConcurrency(remaining.flat(), resolveOwner);
    return Map.groupBy(entries.filter((e): e is Measured & { frame: playwright.Frame } => !!e.frame), e => e.frame);
  };

  const ensureAxeForNames = async (frame: playwright.Frame): Promise<boolean | undefined> => {
    const known = axeByFrame.get(frame);
    if (known !== undefined)
      return known;
    const installation = await runFrameWork(() => injectAxeForNames(frame), false, frame);
    if (installation.state === 'timedOut') {
      holdUnavailable(frame, installation.pending, installed => {
        axeByFrame.set(frame, installed);
        unavailableFrames.delete(frame);
      });
    }
    if (installation.state !== 'complete')
      return undefined;
    axeByFrame.set(frame, installation.value);
    return installation.value;
  };

  const measureFrameBatch = async ([frame, batch]: [playwright.Frame, Measured[]]) => {
    if (frameWorkSaturated || unavailableFrames.has(frame)) {
      batch.forEach(dispose);
      return;
    }
    const nameMask = options.checkNames ? batch.map(e => options.needsName ? options.needsName(e.index) : true) : undefined;
    const batchNeedsNames = !!nameMask?.some(Boolean);
    const measureNames = batchNeedsNames ? await ensureAxeForNames(frame) : false;
    if (measureNames === undefined) {
      batch.forEach(dispose);
      return;
    }
    const elements = batch.map(e => e.handle);
    const input = measureNames && nameMask ? { elements, measureNames, measureNameMask: nameMask } : { elements, measureNames };
    const collected = await runFrameWork(() => readElementFacts(frame, input), null, frame);
    if (collected.state === 'timedOut') {
      holdUnavailable(frame, collected.pending, facts => {
        if (facts)
          unavailableFrames.delete(frame);
        batch.forEach(dispose);
      });
      return;
    }
    batch.forEach(dispose);
    const facts = collected.state === 'complete' ? collected.value : null;
    if (!facts)
      return;
    if (batchNeedsNames && nameMask)
      unmeasuredNames += facts.filter((fact, pos) => nameMask[pos] && !fact.nameMeasured).length;
    batch.forEach((entry, pos) => factsByIndex.set(entry.index, facts[pos]));
    reachable += facts.filter(fact => !fact.ariaHidden).length;
  };

  const measureCeiling = Math.min(refIndexes.length, options.maxElements * 2);
  for (let start = 0; start < measureCeiling && reachable < options.maxElements;) {
    const size = Math.min(measureChunkSize, options.maxElements - reachable, measureCeiling - start);
    const chunk = refIndexes.slice(start, start + size);
    start += size;
    await withConcurrency([...await groupByFrame(chunk)], measureFrameBatch);
    await options.reportProgress?.({
      progress: analyzedElements,
      total: measureCeiling,
      message: `Measured ${analyzedElements} accessibility tree elements (${Math.min(reachable, options.maxElements)}/${options.maxElements} screen-reader-reachable)`,
    });
    if (frameWorkSaturated || refWorkSaturated)
      break;
  }

  const resolvedCount = factsByIndex.size;
  if (!analyzedElements && refWorkSaturated)
    throw new Error(`Timed-out ref lookups reached the ${pools.refs.limit}-operation limit. No new lookups could start, so nothing was evaluated. Re-run audit_screen_reader once the page is responding.`);
  if (analyzedElements && !resolvedCount) {
    const refLimit = refWorkSaturated ? ` Timed-out ref lookups reached the ${pools.refs.limit}-operation limit.` : '';
    throw new Error(`None of the ${analyzedElements} accessibility tree elements could be resolved to DOM nodes — the page re-rendered between the snapshot and measurement, or stopped answering, so nothing was evaluated.${refLimit} Wait for the page to settle (or trigger the rerender first) and run audit_screen_reader again.`);
  }
  return {
    factsByIndex,
    totalElements: refIndexes.length,
    analyzedElements,
    limitations: {
      unresolvedElements: analyzedElements - resolvedCount,
      unmeasuredNames,
      truncatedElements: refIndexes.length - analyzedElements,
      stoppedAtFrameWorkLimit: frameWorkSaturated ? pools.frames.limit : null,
      stoppedAtRefWorkLimit: refWorkSaturated ? pools.refs.limit : null,
    },
  };
}
