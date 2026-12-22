/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import type { ElementHandle, Page } from 'playwright-core';
import axe from '../../../../vendor/axe-core/axe.min.cjs';
import type { Bounded, ScenarioGuard } from '@/tools/audits/interaction/scenarioGuard';

export type FieldEvidence = { selector: string; ariaInvalid: string | null; nativeInvalid: boolean; invalid: boolean; focused: boolean; nativeValidationPossible: boolean; associatedErrors: string[] };
export type FeedbackEvidence = { selector: string; kind: 'error' | 'status'; present: boolean; textPresent: boolean; exposed: boolean; focused: boolean; live: string | null; baselineLive: string | null; changed: boolean; textTruncated: boolean };

export async function uniqueElement(page: Page, selector: string, guard: ScenarioGuard) {
  const locator = page.locator(`css=${selector}`);
  if (await guard.bounded(() => locator.count()) !== 1)
    return null;
  return guard.bounded(timeout => locator.elementHandle({ timeout, signal: guard.signal }));
}

const concreteAriaRoles = Object.entries(axe.utils.getStandards().ariaRoles).flatMap(([name, role]) => role.type !== 'abstract' ? [name] : []);

export function createFeedbackReader(page: Page) {
  return page.evaluateHandle(concreteAriaRoles => {
    const parentAcrossShadow = (node: Element) => {
      const root = node.getRootNode();
      return node.assignedSlot ?? node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    };
    const hiddenFromA11y = (node: Element) => node.getAttribute('aria-hidden')?.toLowerCase() === 'true' || node.hasAttribute('inert');
    const hidesContent = (node: Element, child: Element | null) =>
      getComputedStyle(node).contentVisibility === 'hidden'
      || (node instanceof HTMLDetailsElement && !node.open && (!child || node.querySelector(':scope > summary') !== child));
    const isRendered = (node: Element, checkVis: boolean): boolean => {
      const style = getComputedStyle(node);
      if (style.display !== 'contents')
        return node.checkVisibility({ visibilityProperty: checkVis, checkVisibilityCSS: checkVis });
      if ((checkVis && style.visibility !== 'visible') || (!node.assignedSlot && node.parentElement?.shadowRoot)
        || (node.parentElement instanceof HTMLSlotElement && node.parentElement.assignedNodes().length))
        return false;
      const parent = parentAcrossShadow(node);
      return !parent || (!hidesContent(parent, node) && isRendered(parent, false));
    };
    const isAccessible = (el: Element) => {
      for (let node: Element | null = el; node; node = parentAcrossShadow(node)) {
        if (hiddenFromA11y(node))
          return false;
      }
      return true;
    };
    const isExposed = (node: Element, accessible: boolean) => accessible && isRendered(node, true) && getComputedStyle(node).contentVisibility !== 'hidden';
    const liveByRole = new Map([['alert', 'assertive'], ['status', 'polite'], ['log', 'polite'], ['timer', 'off'], ['marquee', 'off']]);
    const liveValue = (node: Element) => {
      const explicit = node.getAttribute('aria-live')?.trim().toLowerCase() ?? '';
      if (['off', 'polite', 'assertive'].includes(explicit))
        return explicit;
      const role = node.getAttribute('role')?.toLowerCase().split(/[\t\n\f\r ]+/).find(token => concreteAriaRoles.includes(token));
      return liveByRole.get(role ?? '');
    };
    const initialOwners: ({ owner: Element | null; live: string | null } | undefined)[] = [];
    const candidateOwners = new WeakMap<Element, string>();
    const rememberCandidates = (elements: Element[]) => {
      for (const el of elements) {
        const live = liveValue(el);
        if (live !== undefined && isExposed(el, isAccessible(el)))
          candidateOwners.set(el, live);
      }
    };
    const read = (elements: Element[], index: number, stage: 'baseline' | 'current') => {
      if (elements.length > 1)
        return null;
      const el = elements[0];
      if (!el)
        return { present: false, text: '', exposed: false, focused: false, live: null, baselineLive: null, textTruncated: false };
      const accessible = isAccessible(el);
      const exposed = isExposed(el, accessible);
      const renderedChildren = (node: Element): ArrayLike<Node> => {
        if (node.shadowRoot)
          return node.shadowRoot.childNodes;
        const assigned = node instanceof HTMLSlotElement ? node.assignedNodes() : undefined;
        return assigned?.length ? assigned : node.childNodes;
      };
      const sampleLimit = 10_000;
      let text = '';
      let visitedNodes = 0;
      const frameFor = (node: Element, acc: boolean) => ({
        accessible: acc,
        children: renderedChildren(node),
        textExposed: acc && isRendered(node, true) && !hidesContent(node, null),
        index: 0,
      });
      const stack = [frameFor(el, accessible)];
      while (stack.length) {
        const frame = stack[stack.length - 1];
        if (frame.index >= frame.children.length) {
          stack.pop();
          continue;
        }
        const node = frame.children[frame.index++];
        if (++visitedNodes > sampleLimit)
          break;
        if (node instanceof Element)
          stack.push(frameFor(node, frame.accessible && !hiddenFromA11y(node)));
        if (node.nodeType === Node.TEXT_NODE && frame.textExposed) {
          text += (node.nodeValue ?? '').slice(0, sampleLimit + 1 - text.length);
          if (text.length > sampleLimit)
            break;
        }
      }
      let live: string | undefined;
      let owner: Element | null = null;
      for (let node: Element | null = el; node; node = parentAcrossShadow(node)) {
        live = liveValue(node);
        if (live !== undefined) {
          owner = isExposed(node, isAccessible(node)) ? node : null;
          break;
        }
      }
      if (stage === 'baseline')
        initialOwners[index] = { owner, live: live ?? null };
      const initial = initialOwners[index];
      let baselineLive: string | null = null;
      if (owner && initial?.owner === owner)
        baselineLive = initial.live;
      else if (owner && !initial)
        baselineLive = candidateOwners.get(owner) ?? null;
      const root = el.getRootNode();
      const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      return {
        present: true,
        text: text.slice(0, sampleLimit),
        textTruncated: visitedNodes > sampleLimit || text.length > sampleLimit,
        exposed,
        focused: !!active && el.contains(active),
        live: live ?? null,
        baselineLive,
      };
    };
    return { read, rememberCandidates };
  }, concreteAriaRoles);
}

export async function readFeedback(
  page: Page,
  targets: { selector: string }[],
  bounded: Bounded,
  reader: Awaited<ReturnType<typeof createFeedbackReader>>,
  stage: 'baseline' | 'current',
) {
  const result = [];
  for (const [index, target] of targets.entries()) {
    const point = await bounded(() => page.locator(`css=${target.selector}`).evaluateAll(
        (elements, args) => args.reader.read(elements, args.index, args.stage), { reader, index, stage }));
    if (!point)
      throw new Error('Feedback selector became ambiguous.');
    result.push(point);
  }
  if (stage === 'baseline' && result.some(point => !point.present))
    await bounded(() => page.locator('[role], [aria-live]').evaluateAll((elements, feedbackReader) => feedbackReader.rememberCandidates(elements), reader));
  return result;
}

export async function readFields(page: Page, scenario: { fields: { selector: string }[]; submitSelector: string }, feedback: FeedbackEvidence[], guard: ScenarioGuard) {
  const selectorsWithText = new Set(feedback.values().filter(point => point.textPresent).map(point => point.selector));
  const errorSelectors = feedback.values()
      .filter(point => point.kind === 'error' && selectorsWithText.has(point.selector))
      .map(point => point.selector).toArray();
  const handles: (ElementHandle<Element> | null)[] = [];
  try {
    for (const selector of [scenario.submitSelector, ...errorSelectors])
      handles.push(await uniqueElement(page, selector, guard));
    const [submitTarget, ...expectedTargets] = handles;
    const fields: FieldEvidence[] = [];
    for (const field of scenario.fields) {
      const { associated, ...evidence } = await guard.bounded(timeout => page.locator(`css=${field.selector}`).evaluate((el, { expectedTargets, submitTarget }) => {
        const root = el.getRootNode();
        const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
        const rawAriaInvalid = el.getAttribute('aria-invalid')?.trim().toLowerCase() ?? null;
        const ariaInvalid = rawAriaInvalid === null || ['', 'false', 'true', 'grammar', 'spelling'].includes(rawAriaInvalid) ? rawAriaInvalid : 'other';
        const ariaIdentified = ariaInvalid !== null && ariaInvalid !== 'false' && ariaInvalid !== '';
        const ids = [el.getAttribute('aria-describedby') ?? '', ...(ariaIdentified ? [el.getAttribute('aria-errormessage') ?? ''] : [])].join(' ').split(/\s+/);
        const associated = expectedTargets.map(target => !!target?.id && ids.includes(target.id) && (root instanceof Document || root instanceof ShadowRoot) && root.getElementById(target.id) === target);
        const nativeField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
        const nativeInvalid = !!nativeField?.willValidate && !nativeField.validity.valid;
        const nativeSubmit = submitTarget instanceof HTMLButtonElement || submitTarget instanceof HTMLInputElement ? submitTarget : null;
        const form = nativeField?.form;
        const submitsForm = nativeSubmit?.type === 'submit' || nativeSubmit?.type === 'image';
        const nativeValidationPossible = nativeInvalid && !!form && !form.noValidate && submitsForm && !nativeSubmit.formNoValidate && nativeSubmit.form === form;
        return { ariaInvalid, nativeInvalid, invalid: nativeInvalid || ariaIdentified, focused: active === el, associated, nativeValidationPossible };
      }, { expectedTargets, submitTarget }, { timeout }));
      fields.push({ selector: field.selector, ...evidence, associatedErrors: errorSelectors.filter((_, index) => associated[index]) });
    }
    return fields;
  } finally {
    await guard.release(...handles);
  }
}
