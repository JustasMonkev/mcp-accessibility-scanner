/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { frameConcurrency, frameReadTimeoutMs, injectAxeForNames, withFrameTimeout } from '@/tools/audits/axe';
import { withConcurrency } from '@/utils/timeout';

import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';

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

type NameOptions = { measureNames: boolean; measureNameMask?: boolean[] };
type ElementFactsInput<T> = NameOptions & { elements: T[] };

type SnapshotEngine = {
  parseSelector: (selector: string) => unknown;
  querySelector: (selector: unknown, root: Document, strict: boolean) => SVGElement | HTMLElement | undefined;
};
type SnapshotWorld = Pick<Frame, 'evaluate'> & { injectedScript: () => Promise<JSHandle<SnapshotEngine>> };
type SnapshotInput = NameOptions & { injected: SnapshotEngine; refs: string[] };
type SnapshotFact = ElementFacts | null | 'adopted';

// Playwright keeps the live aria-ref selector engine in its isolated world. The
// public single-element API moves every match into the main world and back.
// Only the in-process driver exposes this context; remote drivers use handles.
function snapshotWorlds(page: Page) {
  type LocalFrame = { seq: number; existingContext: (world: 'utility' | 'main') => SnapshotWorld | null };
  const connection = (page as Page & { _connection?: { toImpl?: (frame: Frame) => LocalFrame } })._connection;
  const worlds = new Map<string, { frame: Frame; world: SnapshotWorld }>();
  if (!connection?.toImpl)
    return worlds;
  for (const frame of page.frames()) {
    // A detached frame can already have lost its driver-side dispatcher.
    try {
      const local = connection.toImpl(frame);
      const world = local.existingContext('utility');
      if (world?.injectedScript && world !== local.existingContext('main') && Number.isInteger(local.seq))
        worlds.set(local.seq ? `f${local.seq}` : '', { frame, world });
    } catch {}
  }
  return worlds;
}

const measureChunkSize = 200;
const refResolutionTimeoutMs = 1000;

function collectElementFacts(input: ElementFactsInput<SVGElement | HTMLElement> | SnapshotInput) {
  const { measureNames, measureNameMask } = input;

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
  const referenceBoxSize = (el: Element, style: CSSStyleDeclaration, box: string): { width: number; height: number } => {
    if (!(el instanceof HTMLElement))
      return getRect(el);
    const px = (value: string) => parseFloat(value) || 0;
    if (box === 'border-box')
      return { width: el.offsetWidth, height: el.offsetHeight };
    if (box === 'margin-box')
      return { width: el.offsetWidth + px(style.marginLeft) + px(style.marginRight), height: el.offsetHeight + px(style.marginTop) + px(style.marginBottom) };
    if (box === 'padding-box')
      return { width: el.clientWidth, height: el.clientHeight };
    if (box === 'content-box')
      return { width: el.clientWidth - px(style.paddingLeft) - px(style.paddingRight), height: el.clientHeight - px(style.paddingTop) - px(style.paddingBottom) };
    return getRect(el);
  };
  const insetClipsEverything = (clipPath: string, el: Element, style: CSSStyleDeclaration): boolean => {
    const match = /^inset\(([^)]*)\)(?:\s+([a-z-]+))?/.exec(clipPath);
    if (!match)
      return false;
    const args = match[1].split(' round ')[0].trim().split(/\s+/);
    const { width, height } = referenceBoxSize(el, style, match[2] ?? 'border-box');
    const toPx = (value: string, size: number) => value.endsWith('%') ? (parseFloat(value) / 100) * size : parseFloat(value);
    return height - toPx(args[0], height) - toPx(args[2] ?? args[0], height) <= 0
      || width - toPx(args[3] ?? args[1] ?? args[0], width) - toPx(args[1] ?? args[0], width) <= 0;
  };
  const transformCollapses = (el: Element, transform: string): boolean => {
    if (transform === 'none')
      return false;
    const singular = (m00: number, m01: number, m10: number, m11: number) => {
      const maxAbs = Math.max(Math.abs(m00), Math.abs(m01), Math.abs(m10), Math.abs(m11));
      return Math.abs(m00 * m11 - m01 * m10) <= 1e-12 * maxAbs * maxAbs;
    };
    const m2 = /^matrix\(([^)]*)\)/.exec(transform);
    if (m2) {
      const values = m2[1].split(',').map(parseFloat);
      return singular(values[0], values[1], values[2], values[3]);
    }
    const m3 = /^matrix3d\(([^)]*)\)/.exec(transform);
    if (!m3)
      return false;
    const values = m3[1].split(',').map(parseFloat);
    if (values[3] !== 0 || values[7] !== 0 || values[11] !== 0 || values[15] !== 1 || !singular(values[0], values[1], values[4], values[5]))
      return false;
    for (let node = parentInComposedTree(el); node; node = parentInComposedTree(node)) {
      const style = getStyle(node);
      if (style.perspective !== 'none' || style.transformStyle === 'preserve-3d')
        return false;
    }
    return true;
  };
  const nonGeometricHidden = (el: Element, style: CSSStyleDeclaration): boolean | null => {
    if (style.display === 'none' || style.opacity === '0')
      return true;
    if (style.display === 'contents')
      return false;
    return (style.transformStyle !== 'preserve-3d' && transformCollapses(el, style.transform))
      || ((style.position === 'absolute' || style.position === 'fixed') && style.clip === 'rect(0px, 0px, 0px, 0px)')
      || insetClipsEverything(style.clipPath, el, style) ? true : null;
  };
  const outOfFlow = (style: CSSStyleDeclaration): 'absolute' | 'fixed' | null =>
    style.position === 'absolute' || style.position === 'fixed' ? style.position : null;
  const isContainingBlock = (style: CSSStyleDeclaration) => style.position !== 'static' || style.transform !== 'none';
  const collapsedClippingBox = (style: CSSStyleDeclaration, el: Element) => style.overflow !== 'visible' && (getRect(el).width <= 1 || getRect(el).height <= 1);
  const visibilityHidden = (el: Element) => { const visibility = getStyle(el).visibility; return visibility === 'hidden' || visibility === 'collapse'; };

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
      const style = getStyle(node);
      const decided = nonGeometricHidden(node, style);
      if (decided) {
        hidden = true;
        break;
      }
      if (decided === null) {
        const binds = escaping === 'fixed' ? (style.transform !== 'none' || style.perspective !== 'none' || style.filter !== 'none') : isContainingBlock(style);
        if (collapsedClippingBox(style, node) && (!escaping || binds)) {
          hidden = true;
          break;
        }
        const nodeOOF = outOfFlow(style);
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
      const style = getStyle(childEl);
      const decided = nonGeometricHidden(childEl, style);
      if (decided)
        continue;
      let childState = clipState;
      if (decided === null) {
        const containingBlock = isContainingBlock(style);
        if (clipState === 'escapable') {
          if (outOfFlow(style))
            childState = 'none';
          else if (containingBlock)
            continue;
        }
        if (childState === 'none' && collapsedClippingBox(style, childEl)) {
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
    const style = getStyle(el);
    if ((nonGeometricHidden(el, style) ?? collapsedClippingBox(style, el)) || ancestorSubtreeHidden(el))
      return '';
    if (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type))
      return visibilityHidden(el) ? '' : el.value.trim();
    return sightedText(el);
  };

  const axe = measureNames && (!measureNameMask || measureNameMask.some(Boolean)) ? window.__mcpAccessibilityScannerAxe : undefined;
  let measureName = (_el: Element) => ({ accessibleName: null as string | null, nameMeasured: false });
  let ownsAxeTree = false;
  if (axe) {
    try {
      axe.setup(document);
      ownsAxeTree = true;
      measureName = el => {
        try { return { accessibleName: axe.commons.text.accessibleText(el).replace(/\s+/g, ' ').trim() || null, nameMeasured: true }; } catch { return { accessibleName: null, nameMeasured: false }; }
      };
    } catch {}
  }

  try {
    const measureElement = (el: SVGElement | HTMLElement, index: number): ElementFacts => {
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
    };
    if ('elements' in input)
      return input.elements.map(measureElement);
    // Keep the positions of stale and adopted refs. JSON in the isolated world
    // avoids Playwright's per-property protocol wrappers on the way back.
    return JSON.stringify(input.refs.map((ref, index): SnapshotFact => {
      const el = input.injected.querySelector(input.injected.parseSelector(`aria-ref=${ref}`), document, false);
      if (!el)
        return null;
      return el.ownerDocument === document ? measureElement(el, index) : 'adopted';
    }));
  } finally {
    if (ownsAxeTree)
      axe?.teardown();
  }
}

/** @public */
export async function readElementFacts(
  target: Pick<Frame, 'evaluate'>,
  input: ElementFactsInput<ElementHandle<SVGElement | HTMLElement>>,
): Promise<ElementFacts[]> {
  return target.evaluate(collectElementFacts, input) as Promise<ElementFacts[]>;
}

type WorkPool = { limit: number; inFlight: number; timedOut: number; waiters: Set<() => void> };
type WorkResult<T> = { state: 'complete'; value: T } | { state: 'timedOut'; pending: Promise<T> } | { state: 'saturated' };

const workPoolsByPage = new WeakMap<Page, { frames: WorkPool; refs: WorkPool }>();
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
  page: Page,
  ariaNodes: readonly { ref: string | null; parent: number | null }[],
  options: ScreenReaderMeasurementOptions,
) {
  const refIndexes = ariaNodes.flatMap((node, index) => node.ref ? [index] : []);
  type Measured = { index: number; handle: ElementHandle<SVGElement | HTMLElement>; frame?: Frame; pendingCheck?: Promise<unknown> };
  const factsByIndex = new Map<number, ElementFacts>();
  const worlds = snapshotWorlds(page);
  const axeByTarget = new Map<Pick<Frame, 'evaluate'>, boolean>();
  const unavailableFrames = new Set<Frame>();
  let unmeasuredNames = 0;
  let analyzedElements = 0;
  let frameWorkSaturated = false;
  let refWorkSaturated = false;
  const pools = workPoolsByPage.get(page) ?? { frames: createWorkPool(frameConcurrency), refs: createWorkPool(measureChunkSize) };
  workPoolsByPage.set(page, pools);

  const runFrameWork = async <T>(start: () => Promise<T>, fallback: T, frame: Frame) => {
    const result = await runBoundedWork(pools.frames, start, fallback, frameReadTimeoutMs(frame));
    frameWorkSaturated ||= result.state === 'saturated';
    return result;
  };
  const holdUnavailable = <T>(frame: Frame, pending: Promise<T>, onSettle?: (value: T) => void) => {
    unavailableFrames.add(frame);
    void pending.then(value => {
      unavailableFrames.delete(frame);
      onSettle?.(value);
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
    const entries = (await Promise.all(chunk.map(resolveRefHandle))).filter(entry => entry !== null);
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

    const groups = Map.groupBy(entries, entry => ariaNodes[entry.index].ref?.replace(/e\d+$/, ''));
    const remaining = await withConcurrency([...groups.values()], async ([first, ...rest]) => {
      const frame = await resolveOwner(first);
      if (!frame || !rest.length || unavailableFrames.has(frame))
        return rest;
      const check = await runFrameWork(() => frame.evaluate(els => els.map(el => el.ownerDocument === document), rest.map(entry => entry.handle)), null, frame);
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
      return rest.filter(entry => !entry.frame);
    });
    await withConcurrency(remaining.flat(), resolveOwner);
    return Map.groupBy(entries.filter((entry): entry is Measured & { frame: Frame } => !!entry.frame), entry => entry.frame);
  };

  const ensureAxeForNames = async (frame: Frame, target: Pick<Frame, 'evaluate'>): Promise<boolean | undefined> => {
    const known = axeByTarget.get(target);
    if (known !== undefined)
      return known;
    const installation = await runFrameWork(() => injectAxeForNames(target), false, frame);
    if (installation.state === 'timedOut')
      holdUnavailable(frame, installation.pending, installed => axeByTarget.set(target, installed));
    if (installation.state !== 'complete')
      return undefined;
    axeByTarget.set(target, installation.value);
    return installation.value;
  };

  type Batch = { world: SnapshotWorld; indexes: number[] } | { handles: Measured[] };
  const measureFrameBatch = async (frame: Frame, batch: Batch) => {
    const release = 'handles' in batch ? () => batch.handles.forEach(dispose) : undefined;
    if (frameWorkSaturated || unavailableFrames.has(frame)) {
      release?.();
      return [];
    }
    const indexes = 'world' in batch ? batch.indexes : batch.handles.map(entry => entry.index);
    const nameMask = options.checkNames ? indexes.map(index => options.needsName?.(index) ?? true) : undefined;
    const measureNames = nameMask?.some(Boolean) ? await ensureAxeForNames(frame, 'world' in batch ? batch.world : frame) : false;
    if (measureNames === undefined) {
      release?.();
      return [];
    }
    const settings = measureNames ? { measureNames, measureNameMask: nameMask } : { measureNames };
    const collected = await runFrameWork(async (): Promise<SnapshotFact[]> => {
      if ('handles' in batch)
        return readElementFacts(frame, { elements: batch.handles.map(entry => entry.handle), ...settings });
      const injected = await batch.world.injectedScript();
      const refs = indexes.map(index => ariaNodes[index].ref ?? '');
      const json = await batch.world.evaluate(collectElementFacts, { injected, refs, ...settings });
      return JSON.parse(json as string);
    }, null, frame);
    if (collected.state === 'timedOut')
      holdUnavailable(frame, collected.pending, release);
    else
      release?.();
    if (collected.state !== 'complete')
      return [];
    if (!collected.value)
      return 'world' in batch ? indexes : [];
    const adopted: number[] = [];
    collected.value.forEach((fact, pos) => {
      if (fact === 'adopted') {
        adopted.push(indexes[pos]);
      } else if (fact) {
        if (nameMask?.[pos] && !fact.nameMeasured)
          unmeasuredNames++;
        factsByIndex.set(indexes[pos], fact);
      }
    });
    return adopted;
  };

  const measureChunk = async (chunk: number[]) => {
    const groups = Map.groupBy(chunk, index => {
      const match = /^(f\d+)?e\d+$/.exec(ariaNodes[index].ref ?? '');
      return match ? worlds.get(match[1] ?? '') : undefined;
    });
    const remaining = await withConcurrency([...groups], async ([local, indexes]) => {
      if (!local)
        return indexes;
      const fallback = await measureFrameBatch(local.frame, { indexes, world: local.world });
      analyzedElements += indexes.length - fallback.length;
      return fallback;
    });
    // Adoption can move a snapshot ref to another document. Resolve its current
    // owner just as for drivers without direct access to the snapshot world.
    const fallback = remaining.flat();
    for (let start = 0; start < fallback.length; start += measureChunkSize) {
      const byFrame = await groupByFrame(fallback.slice(start, start + measureChunkSize));
      await withConcurrency([...byFrame], ([frame, handles]) => measureFrameBatch(frame, { handles }));
      if (frameWorkSaturated || refWorkSaturated)
        break;
    }
  };

  const measureCeiling = Math.min(refIndexes.length, options.maxElements * 2);
  // One Axe tree per document, not one rebuild per 200 individual handles.
  const batchSize = worlds.size ? options.maxElements : measureChunkSize;
  const hidden: boolean[] = [];
  let reachable = 0;
  for (let start = 0; start < measureCeiling && reachable < options.maxElements;) {
    const size = Math.min(batchSize, options.maxElements - reachable, measureCeiling - start);
    const chunk = refIndexes.slice(start, start + size);
    start += size;
    await measureChunk(chunk);
    // Frame-local DOM reads cannot see a hidden iframe ancestor. Follow snapshot
    // parents in order, including nodes without refs, once all frame reads settle.
    for (let index = hidden.length; index <= chunk[chunk.length - 1]; index++) {
      const { parent } = ariaNodes[index];
      const facts = factsByIndex.get(index);
      hidden[index] = !!facts?.ariaHidden || (parent !== null && hidden[parent]);
      if (facts && !hidden[index])
        reachable++;
    }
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
