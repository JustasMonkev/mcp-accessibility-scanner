/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

export const textSpacingOverrides = { lineHeight: 1.5, letterSpacingEm: 0.12, wordSpacingEm: 0.16, paragraphSpacingEm: 2 } as const;
export const textSpacingLayerPrefix = 'mcp-text-spacing-';

type TextSpacingRect = { x: number; y: number; width: number; height: number };
export type TextSpacingClipper = {
  selector: string; overflowX: string; overflowY: string; width: string; height: string;
  maxWidth: string; maxHeight: string; whiteSpace: string; textOverflow: string; lineClamp: string;
};
export type TextSpacingClip = {
  selector: string; text: string; fontSizePx: number; hiddenPercentBefore: number; hiddenPercentAfter: number;
  textBoxBefore: TextSpacingRect; textBoxAfter: TextSpacingRect; clippedBy: TextSpacingClipper | null;
};
export type TextSpacingOverlap = { selector: string; text: string; otherSelector: string; otherText: string; overlap: TextSpacingRect };
type TextSpacingBlocked = { selector: string; text: string; properties: string[]; inlineImportant: string[] };
export type TextSpacingFrameMeasurement = {
  candidates: number; measured: number; truncated: number; stoppedEarly: 'node-limit' | 'time-limit' | null;
  paragraphsTruncated: number; stale: number; overlapLinesTruncated: number;
  clipped: TextSpacingClip[]; overlaps: TextSpacingOverlap[]; blocked: TextSpacingBlocked[];
};
export type TextSpacingMeasureArgs = {
  layerName: string; maxElements: number; maxOverlapLines: number; maxNodes: number; timeBudgetMs: number; overrides: typeof textSpacingOverrides;
};

export async function measureTextSpacing({ layerName, maxElements, maxOverlapLines, maxNodes, timeBudgetMs, overrides }: TextSpacingMeasureArgs): Promise<TextSpacingFrameMeasurement> {
  const deadline = performance.now() + timeBudgetMs;
  let stoppedEarly: TextSpacingFrameMeasurement['stoppedEarly'] = null;
  let visitedNodes = 0;
  let candidateCount = 0;
  let paragraphsTruncated = 0;
  const skippedTags = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST',
    'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'CANVAS', 'VIDEO', 'AUDIO', 'HEAD', 'TITLE',
  ]);
  type Box = { left: number; top: number; right: number; bottom: number };
  type Region = { element: Element; box: Box; lossX: boolean; lossY: boolean; paintX: boolean; paintY: boolean };
  type Phase = { lines: Box[]; visibleLines: Box[]; area: number; hidden: number; regions: Region[] };

  const roots: (Document | ShadowRoot)[] = [document];
  const candidates: HTMLElement[] = [];
  const paragraphs: HTMLElement[] = [];

  const composedParent = (el: Element): Element | null =>
    el.assignedSlot ?? el.parentElement ?? (el.parentNode instanceof ShadowRoot ? el.parentNode.host : null);
  const hasOwnText = (el: Element) => [...el.childNodes].some(child => child.nodeType === Node.TEXT_NODE && /\S/.test(child.nodeValue ?? ''));
  const isVisible = (el: Element, checkVis = true): boolean => {
    const style = getComputedStyle(el);
    if (style.display === 'contents') {
      if (checkVis && style.visibility !== 'visible')
        return false;
      const parent = composedParent(el);
      return !parent || isVisible(parent, false);
    }
    return typeof el.checkVisibility === 'function'
      ? el.checkVisibility({ opacityProperty: true, visibilityProperty: checkVis, contentVisibilityAuto: true })
      : (!checkVis || style.visibility !== 'hidden') && style.display !== 'none';
  };

  const collect = (root: Document | ShadowRoot) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: node => {
        if (!stoppedEarly) {
          if (++visitedNodes > maxNodes)
            stoppedEarly = 'node-limit';
          else if (performance.now() > deadline)
            stoppedEarly = 'time-limit';
        }
        if (stoppedEarly)
          return NodeFilter.FILTER_ACCEPT;
        const el = node as Element;
        return el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || skippedTags.has(el.tagName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (stoppedEarly)
        return;
      const el = node as HTMLElement;
      if (el.localName === 'p' && isVisible(el)) {
        if (paragraphs.length < maxElements)
          paragraphs.push(el);
        else
          paragraphsTruncated++;
      }
      if (hasOwnText(el) && isVisible(el)) {
        candidateCount++;
        if (candidates.length < maxElements)
          candidates.push(el);
      }
      if (el.shadowRoot) {
        roots.push(el.shadowRoot);
        collect(el.shadowRoot);
      }
    }
  };
  collect(document);

  const clips = (value: string) => value === 'hidden' || value === 'clip';
  const scrolls = (value: string) => value === 'auto' || value === 'scroll';
  const paintContains = (style: CSSStyleDeclaration) => /\b(paint|strict|content)\b/.test(style.contain) || (style.contentVisibility ?? 'visible') !== 'visible';
  const unclippable = new Set(['contents', 'inline', 'table-row', 'table-row-group', 'table-header-group', 'table-footer-group', 'table-column', 'table-column-group']);
  let regionCache = new Map<Element, Region | null>();
  let bodyPropagates = false;

  const regionOf = (cur: Element): Region | null => {
    const cached = regionCache.get(cur);
    if (cached !== undefined)
      return cached;
    let region: Region | null = null;
    if (cur !== document.documentElement && !(cur === document.body && bodyPropagates)) {
      const style = getComputedStyle(cur);
      const pc = paintContains(style);
      const lossX = clips(style.overflowX) || (pc && !scrolls(style.overflowX));
      const lossY = clips(style.overflowY) || (pc && !scrolls(style.overflowY));
      const paintX = pc || lossX || scrolls(style.overflowX);
      const paintY = pc || lossY || scrolls(style.overflowY);
      if ((paintX || paintY) && !unclippable.has(style.display)) {
        const rect = cur.getBoundingClientRect();
        const html = cur as HTMLElement;
        const sx = html.offsetWidth ? rect.width / html.offsetWidth : 1;
        const sy = html.offsetHeight ? rect.height / html.offsetHeight : 1;
        const left = rect.left + cur.clientLeft * sx;
        const top = rect.top + cur.clientTop * sy;
        region = { element: cur, box: { left, top, right: left + cur.clientWidth * sx, bottom: top + cur.clientHeight * sy }, lossX, lossY, paintX, paintY };
      }
    }
    regionCache.set(cur, region);
    return region;
  };

  const containsFixed = (style: CSSStyleDeclaration) => style.display !== 'contents' && (
    style.transform !== 'none' || style.translate !== 'none' || style.rotate !== 'none' || style.scale !== 'none'
    || style.perspective !== 'none' || style.filter !== 'none' || (style.backdropFilter ?? 'none') !== 'none'
    || /\b(layout|paint|strict|content)\b/.test(style.contain) || (style.contentVisibility ?? 'visible') !== 'visible'
    || /\b(transform|translate|rotate|scale|perspective|filter)\b/.test(style.willChange));
  const containsAbsolute = (style: CSSStyleDeclaration) => (style.display !== 'contents' && style.position !== 'static') || containsFixed(style);

  const clippingRegions = (element: HTMLElement): Region[] => {
    const regions: Region[] = [];
    for (let cur: Element | null = element; cur;) {
      const region = regionOf(cur);
      if (region)
        regions.push(region);
      const style = getComputedStyle(cur);
      const pos = style.display === 'contents' ? 'static' : style.position;
      let next = composedParent(cur);
      if (pos === 'absolute' || pos === 'fixed') {
        const contains = pos === 'absolute' ? containsAbsolute : containsFixed;
        while (next && !contains(getComputedStyle(next)))
          next = composedParent(next);
      }
      cur = next;
    }
    return regions;
  };

  const startPhase = () => {
    regionCache = new Map();
    const style = getComputedStyle(document.documentElement);
    bodyPropagates = style.overflowX === 'visible' && style.overflowY === 'visible';
  };
  const area = (b: Box) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
  const clipTo = (box: Box, regions: Region[], mode: 'loss' | 'paint' = 'loss'): Box => {
    let { left, top, right, bottom } = box;
    for (const region of regions) {
      if (mode === 'loss' ? region.lossX : region.paintX) {
        left = Math.max(left, region.box.left);
        right = Math.min(right, region.box.right);
      }
      if (mode === 'loss' ? region.lossY : region.paintY) {
        top = Math.max(top, region.box.top);
        bottom = Math.min(bottom, region.box.bottom);
      }
    }
    return { left, top, right: Math.max(left, right), bottom: Math.max(top, bottom) };
  };
  const measurePhase = (element: HTMLElement): Phase => {
    const lines: Box[] = [];
    const range = document.createRange();
    for (const child of element.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE || !/\S/.test(child.nodeValue ?? ''))
        continue;
      range.selectNodeContents(child);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0.5 && rect.height > 0.5)
          lines.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
      }
    }
    const regions = clippingRegions(element);
    let total = 0;
    let visible = 0;
    const visibleLines: Box[] = [];
    for (const line of lines) {
      total += area(line);
      visible += area(clipTo(line, regions, 'loss'));
      const painted = clipTo(line, regions, 'paint');
      if (area(painted) > 0)
        visibleLines.push(painted);
    }
    return { lines, visibleLines, area: total, hidden: Math.max(0, total - visible), regions };
  };
  const round1 = (value: number) => Math.round(value * 10) / 10;
  const union = (boxes: Box[]): TextSpacingRect => {
    if (!boxes.length)
      return { x: 0, y: 0, width: 0, height: 0 };
    const left = Math.min(...boxes.map(b => b.left));
    const top = Math.min(...boxes.map(b => b.top));
    return { x: round1(left), y: round1(top), width: round1(Math.max(...boxes.map(b => b.right)) - left), height: round1(Math.max(...boxes.map(b => b.bottom)) - top) };
  };

  const selectorCache = new Map<Element, string>();
  const siblingPositions = new Map<Element, number>();
  const selectorFor = (element: Element): string => {
    const cached = selectorCache.get(element);
    if (cached !== undefined)
      return cached;
    const root = element.getRootNode() as Document | ShadowRoot;
    const parts: string[] = [];
    for (let cur: Element | null = element; cur; cur = cur.parentElement) {
      if (cur.id && root.querySelectorAll(`#${CSS.escape(cur.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      const parent = cur.parentElement;
      if (parent && !siblingPositions.has(cur)) {
        for (const siblings of Map.groupBy(Array.from(parent.children), child => child.localName).values())
          siblings.forEach((sibling, i) => siblingPositions.set(sibling, siblings.length > 1 ? i + 1 : 0));
      }
      const pos = siblingPositions.get(cur);
      parts.unshift(pos ? `${cur.localName}:nth-of-type(${pos})` : cur.localName);
      if (!parent || cur === document.body)
        break;
    }
    const own = parts.join(' > ');
    const selector = root instanceof ShadowRoot ? `${selectorFor(root.host)} >>> ${own}` : own;
    selectorCache.set(element, selector);
    return selector;
  };
  const textSample = (el: Element) => {
    const own = [...el.childNodes].flatMap(child => child.nodeType === Node.TEXT_NODE ? [child.nodeValue ?? ''] : []).join('');
    const text = own.replace(/\s+/g, ' ').trim() || (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  };
  const findOverlap = (left: Box[], right: Box[], match: 'first' | 'largest'): Box | null => {
    let best: Box | null = null;
    for (let i = 0, lc = Math.min(left.length, maxOverlapLines); i < lc; i++) {
      const a = left[i];
      for (let j = 0, rc = Math.min(right.length, maxOverlapLines); j < rc; j++) {
        const b = right[j];
        const box = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
        if (box.right - box.left >= 2 && box.bottom - box.top >= Math.max(1, Math.min(a.bottom - a.top, b.bottom - b.top) * 0.3)) {
          if (match === 'first')
            return box;
          if (!best || area(box) > area(best))
            best = box;
        }
      }
    }
    return best;
  };
  const verticalSpan = (lines: Box[]) => {
    let [top, bottom] = [Infinity, -Infinity];
    for (let i = 0, count = Math.min(lines.length, maxOverlapLines); i < count; i++) {
      top = Math.min(top, lines[i].top);
      bottom = Math.max(bottom, lines[i].bottom);
    }
    return { top, bottom };
  };

  startPhase();
  const before: Phase[] = [];
  for (const el of candidates) {
    if (performance.now() > deadline) {
      stoppedEarly = 'time-limit';
      candidates.length = before.length;
      break;
    }
    before.push(measurePhase(el));
  }

  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`@layer ${layerName} { * { line-height: ${overrides.lineHeight} !important; letter-spacing: ${overrides.letterSpacingEm}em !important; word-spacing: ${overrides.wordSpacingEm}em !important; } p { margin-bottom: ${overrides.paragraphSpacingEm}em !important; } }`);
  try {
    for (const root of roots)
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    await new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      setTimeout(resolve, 150);
    });
    startPhase();

    const after = candidates.map(el => el.isConnected ? measurePhase(el) : null);
    const stale = after.filter(phase => !phase).length;

    const blockedByEl = new Map<HTMLElement, TextSpacingBlocked>();
    const recordBlocked = (el: HTMLElement, prop: string) => {
      let entry = blockedByEl.get(el);
      if (!entry)
        blockedByEl.set(el, entry = { selector: selectorFor(el), text: textSample(el), properties: [], inlineImportant: [] });
      entry.properties.push(prop);
      if (el.style.getPropertyPriority(prop) === 'important')
        entry.inlineImportant.push(prop);
    };
    const px = (value: string) => value === 'normal' ? 0 : parseFloat(value);
    candidates.forEach((el, i) => {
      if (!after[i])
        return;
      const style = getComputedStyle(el);
      const fs = parseFloat(style.fontSize);
      if (!(fs > 0))
        return;
      if (!(px(style.letterSpacing) >= fs * overrides.letterSpacingEm - 0.1))
        recordBlocked(el, 'letter-spacing');
      if (!(px(style.wordSpacing) >= fs * overrides.wordSpacingEm - 0.1))
        recordBlocked(el, 'word-spacing');
      if (style.lineHeight === 'normal' || !(parseFloat(style.lineHeight) >= fs * overrides.lineHeight - 0.5))
        recordBlocked(el, 'line-height');
    });
    for (const paragraph of paragraphs) {
      if (!paragraph.isConnected)
        continue;
      const style = getComputedStyle(paragraph);
      const fs = parseFloat(style.fontSize);
      if (fs > 0 && !(parseFloat(style.marginBottom) >= fs * overrides.paragraphSpacingEm - 0.5))
        recordBlocked(paragraph, 'margin-bottom');
    }

    const clipped: TextSpacingClip[] = [];
    candidates.forEach((el, i) => {
      const base = before[i];
      const next = after[i];
      if (!next || !base.area || !next.area)
        return;
      const fracBefore = base.hidden / base.area;
      const fracAfter = next.hidden / next.area;
      const fs = parseFloat(getComputedStyle(el).fontSize) || 16;
      if (fracAfter - fracBefore < 0.02 || next.hidden - base.hidden < fs * fs * 0.25)
        return;
      let worst: Region | null = null;
      let worstHidden = 0;
      for (const region of next.regions) {
        const hidden = next.lines.reduce((sum, line) => sum + area(line) - area(clipTo(line, [region])), 0);
        if (hidden > worstHidden) {
          worstHidden = hidden;
          worst = region;
        }
      }
      let clippedBy: TextSpacingClipper | null = null;
      if (worst) {
        const style = getComputedStyle(worst.element);
        const typedSize = (prop: 'width' | 'height') => {
          try { return (worst.element as HTMLElement).computedStyleMap?.().get(prop)?.toString() || style[prop]; } catch { return style[prop]; }
        };
        clippedBy = {
          selector: selectorFor(worst.element), overflowX: style.overflowX, overflowY: style.overflowY,
          width: typedSize('width'), height: typedSize('height'), maxWidth: style.maxWidth, maxHeight: style.maxHeight,
          whiteSpace: style.whiteSpace, textOverflow: style.textOverflow, lineClamp: style.getPropertyValue('-webkit-line-clamp') || 'none',
        };
      }
      clipped.push({
        selector: selectorFor(el), text: textSample(el), fontSizePx: round1(fs),
        hiddenPercentBefore: round1(fracBefore * 100), hiddenPercentAfter: round1(fracAfter * 100),
        textBoxBefore: union(base.lines), textBoxAfter: union(next.lines), clippedBy,
      });
    });

    const entries = after.flatMap((phase, index) => phase?.visibleLines.length
      ? [{ index, lines: phase.visibleLines, ...verticalSpan(phase.visibleLines), baseline: verticalSpan(before[index].visibleLines) }]
      : []).sort((a, b) => a.top - b.top);
    const overlaps: TextSpacingOverlap[] = [];
    for (let i = 0; i < entries.length; i++) {
      const a = entries[i];
      for (let j = i + 1; j < entries.length && entries[j].top < a.bottom; j++) {
        const b = entries[j];
        const box = findOverlap(a.lines, b.lines, 'largest');
        if (!box || (a.baseline.top < b.baseline.bottom && b.baseline.top < a.baseline.bottom && findOverlap(before[a.index].visibleLines, before[b.index].visibleLines, 'first')))
          continue;
        const first = candidates[Math.min(a.index, b.index)];
        const second = candidates[Math.max(a.index, b.index)];
        overlaps.push({ selector: selectorFor(first), text: textSample(first), otherSelector: selectorFor(second), otherText: textSample(second), overlap: union([box]) });
      }
    }

    return {
      candidates: candidateCount,
      measured: candidates.length - stale,
      truncated: candidateCount - candidates.length,
      stoppedEarly,
      paragraphsTruncated,
      stale,
      overlapLinesTruncated: candidates.filter((_, i) => before[i].visibleLines.length > maxOverlapLines || (after[i]?.visibleLines.length ?? 0) > maxOverlapLines).length,
      clipped,
      overlaps,
      blocked: [...blockedByEl.values()],
    };
  } finally {
    for (const root of roots)
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter(entry => entry !== sheet);
  }
}

export function applyTextSpacing({ layerName, overrides }: { layerName: string; overrides: typeof textSpacingOverrides }): number {
  const roots: (Document | ShadowRoot)[] = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot)
        roots.push(el.shadowRoot);
    }
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`@layer ${layerName} { * { line-height: ${overrides.lineHeight} !important; letter-spacing: ${overrides.letterSpacingEm}em !important; word-spacing: ${overrides.wordSpacingEm}em !important; } p { margin-bottom: ${overrides.paragraphSpacingEm}em !important; } }`);
  for (const root of roots)
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  return roots.length;
}

export function removeTextSpacing(layerPrefix: string): number {
  let removed = 0;
  const isOurs = (sheet: CSSStyleSheet) => {
    try {
      const first = sheet.cssRules[0];
      return typeof CSSLayerBlockRule !== 'undefined' && first instanceof CSSLayerBlockRule && first.name.startsWith(layerPrefix);
    } catch {
      return false;
    }
  };
  const roots: (Document | ShadowRoot)[] = [document];
  for (const root of roots) {
    const kept = root.adoptedStyleSheets.filter(sheet => !isOurs(sheet));
    if (kept.length !== root.adoptedStyleSheets.length) {
      removed += root.adoptedStyleSheets.length - kept.length;
      root.adoptedStyleSheets = kept;
    }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot)
        roots.push(el.shadowRoot);
    }
  }
  return removed;
}
