/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import RE2 from 'fast-re2';
import { z } from 'zod';
import { observations, measure } from '@/utils/telemetry';
import { defineTabTool, defineTool, elementSchema, generateLocator, mouseButtonSchema, resolveLocator } from '@/tools/tool';
import * as javascript from '@/utils/codegen';
import { prepareUploadFiles } from '@/tools/page/files';
import { axeFilters, axeScanOptions, axeScanSchema, prepareAxeResults, runAxeScan, summarizeAxeViolations, unscannedFrameLines } from '@/tools/audits/axe';
import { stageScanFindings } from '@/tools/audits/scanFindings';
import { truncateDataUrls } from '@/utils/dataUrl';
import { safeIsoTimestampForFileName } from '@/utils/fileUtils';
import type { AxeViolation } from '@/tools/audits/axe';
import type { Response } from '@/response';
import type { Tab } from '@/browser/tab';
import type { Locator, Page } from 'playwright-core';

const maxAnnotatedElements = 50;
const findContextLines = 3;

function renderAxeRules(rules: ReturnType<typeof prepareAxeResults>, kind: string, nodesLabel: string, showTags: boolean, retainFindings?: boolean): string[] {
  return rules.trimmed.map((rule, index) => {
    const total = rules.deduped[index].nodes.length;
    const suffix = rule.nodes.length < total ? ` (showing ${rule.nodes.length} of ${total} nodes${retainFindings ? '' : ', raise maxNodesPerViolation for the rest'})` : '';
    return [
      '',
      `${kind} rule: ${rule.id} (${rule.impact ?? 'unknown'}) — ${rule.help}`,
      `Help: ${rule.helpUrl}`,
      ...(showTags ? [`Tags : ${rule.tags}`] : []),
      `${nodesLabel}${suffix}: ${JSON.stringify(rule.nodes, null, 2)}`,
    ].join('\n');
  });
}

type AnnotationMark = { path: string[]; labels: string[] };

async function annotateAndScreenshot(tab: Tab, violations: AxeViolation[], response: Response): Promise<string[]> {
  const marksByElement = new Map<string, AnnotationMark>();
  let totalNodes = 0;
  let unreachableNodes = 0;
  let queuedNodes = 0;
  for (const violation of violations) {
    for (const node of violation.nodes) {
      totalNodes++;
      const target = node.target ?? [];
      const path: unknown[] | undefined = target.length === 1 ? [target[0]].flat(Infinity) : undefined;
      if (!path?.length || !path.every(step => typeof step === 'string')) {
        unreachableNodes++;
        continue;
      }
      const key = JSON.stringify(path);
      const existing = marksByElement.get(key);
      if (existing)
        existing.labels.push(violation.id);
      else if (marksByElement.size < maxAnnotatedElements)
        marksByElement.set(key, { path, labels: [violation.id] });
      else
        continue;
      queuedNodes++;
    }
  }
  const marks = [...marksByElement.values()];
  const fileName = await tab.context.outputFile(`scan-page-annotated-${safeIsoTimestampForFileName()}.png`);
  response.deleteFileOnError(fileName);
  const layerId = `mcp-a11y-annotation-layer-${crypto.randomUUID()}`;
  let markedNodes = 0;
  try {
    markedNodes = await drawAnnotations(tab.page, layerId, marks);
    await tab.page.screenshot({ path: fileName, fullPage: true });
  } finally {
    await tab.page.evaluate(id => {
      const layer: (HTMLElement & { mcpPausedAnimations?: Animation[] }) | null = document.getElementById(id);
      layer?.mcpPausedAnimations?.forEach(a => a.play());
      layer?.remove();
    }, layerId);
  }
  response.addFileResourceLink(fileName, { name: 'scan-page-annotated-screenshot', title: 'Annotated violation screenshot', description: 'Full-page screenshot with violating elements outlined and labelled with their rule id.', mimeType: 'image/png' });
  return [
    '',
    `Annotated screenshot: ${response.formatFilePath(fileName)}`,
    `Marked ${markedNodes} of ${totalNodes} violating nodes.`,
    ...(markedNodes < totalNodes ? [`Not marked: ${totalNodes - unreachableNodes - queuedNodes} over the ${maxAnnotatedElements}-element annotation limit, ${queuedNodes - markedNodes} hidden, zero-size or off-canvas, ${unreachableNodes} inside an iframe.`] : []),
  ];
}

async function drawAnnotations(page: Page, layerId: string, marks: AnnotationMark[]): Promise<number> {
  return await page.evaluate(({ marks, layerId }) => {
    const probeSizePx = 100;
    const markerColor = '#e11d48';
    const running = document.getAnimations().filter(a => a.playState === 'running');
    for (const a of running) {
      a.pause();
      a.currentTime = a.currentTime;
    }
    const layer = Object.assign(document.createElement('div'), { id: layerId, mcpPausedAnimations: running });
    layer.style.cssText = `display:block;position:absolute;left:0;top:0;right:auto;bottom:auto;margin:0;border:0;padding:0;background:none;overflow:visible;width:${probeSizePx}px;height:${probeSizePx}px;z-index:2147483647;pointer-events:none;visibility:visible;opacity:1;transform:none;filter:none;clip-path:none;animation:none;transition:none;`.replace(/;/g, '!important;');
    const markerRoot = layer.attachShadow({ mode: 'open' });
    document.body.appendChild(layer);
    try { layer.popover = 'manual'; layer.showPopover(); } catch { layer.removeAttribute('popover'); }
    const origin = layer.getBoundingClientRect();
    const scaleX = origin.width / probeSizePx || 1;
    const scaleY = origin.height / probeSizePx || 1;
    layer.style.setProperty('width', '0px', 'important');
    layer.style.setProperty('height', '0px', 'important');
    const pageWidth = document.documentElement.scrollWidth * scaleX;
    const pageHeight = document.documentElement.scrollHeight * scaleY;
    let marked = 0;
    for (const mark of marks) {
      let rect: DOMRect | undefined;
      try {
        let scope: Document | ShadowRoot | Element = document;
        let el: Element | null = null;
        for (const selector of mark.path) {
          el = scope.querySelector(selector);
          if (!el)
            break;
          scope = el.shadowRoot ?? el;
        }
        rect = el?.getBoundingClientRect();
      } catch {}
      if (!rect?.width || !rect.height
          || rect.right + window.scrollX <= 0 || rect.bottom + window.scrollY <= 0
          || rect.left + window.scrollX >= pageWidth || rect.top + window.scrollY >= pageHeight)
        continue;
      const left = (rect.left - origin.left) / scaleX;
      const top = (rect.top - origin.top) / scaleY;
      const ring = document.createElement('div');
      ring.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${rect.width / scaleX}px;height:${rect.height / scaleY}px;overflow:hidden;box-shadow:inset 0 0 0 3px ${markerColor};`;
      const label = document.createElement('span');
      label.style.cssText = `position:absolute;left:${left}px;top:${top}px;background:${markerColor};color:#fff;padding:0 4px;font:11px/1.4 sans-serif;white-space:nowrap;`;
      label.textContent = mark.labels.join(', ');
      markerRoot.append(ring, label);
      marked += mark.labels.length;
    }
    return marked;
  }, { marks, layerId });
}

function compileRegex(source: string): { regex: RE2; display: string } {
  // RE2 ignores flags it does not know, so check them here: in a path such as /api/users the last segment is not flags.
  const literal = /^\/(.*)\/([dgimsuy]*)$/.exec(source);
  const isLiteral = literal && new Set(literal[2]).size === literal[2].length;
  const pattern = isLiteral ? literal[1] : source;
  const flags = isLiteral ? literal[2].replace('g', '') : '';
  return { regex: new RE2(pattern, flags), display: `/${pattern}/${flags}` };
}

function renderFindSnippets(lines: string[], shownMatches: number[]): string[] {
  const lastMatch = shownMatches[shownMatches.length - 1];
  const parents = new Int32Array(lastMatch + 1);
  const indents = new Uint32Array(lastMatch + 1);
  const stack: number[] = [];
  for (let i = 0; i <= lastMatch; i++) {
    indents[i] = lines[i].length - lines[i].trimStart().length;
    while (stack.length && indents[stack[stack.length - 1]] >= indents[i])
      stack.pop();
    parents[i] = stack[stack.length - 1] ?? -1;
    if (indents[i] !== lines[i].length)
      stack.push(i);
  }
  const pathToMatches = new Uint8Array(parents.length);
  for (const match of shownMatches) {
    for (let current = match; current !== -1 && !pathToMatches[current]; current = parents[current])
      pathToMatches[current] = 1;
  }
  const windows: { start: number; end: number }[] = [];
  for (const line of shownMatches) {
    const start = Math.max(0, line - findContextLines);
    const end = Math.min(lines.length - 1, line + findContextLines);
    const last = windows[windows.length - 1];
    if (last && start <= last.end + 1)
      last.end = Math.max(last.end, end);
    else
      windows.push({ start, end });
  }
  return windows.map(window => {
    const indices: number[] = [];
    for (let current = window.start; current !== -1; current = parents[current])
      indices.push(current);
    indices.reverse();
    const out: string[] = [];
    indices.forEach((index, pos) => {
      if (pos > 0 && index > indices[pos - 1] + 1 && !pathToMatches[index] && !pathToMatches[indices[pos - 1]])
        out.push(' '.repeat(indents[index]) + '...');
      out.push(lines[index]);
    });
    for (let i = window.start + 1; i <= window.end; i++)
      out.push(lines[i]);
    return truncateDataUrls(out.join('\n'));
  });
}

async function writeFindResult(context: Tab['context'], filename: string | undefined, response: Response, result: string) {
  if (filename === undefined) {
    response.addResult(result);
    return;
  }
  const file = await context.outputFile(filename, true);
  response.deleteFileOnError(file);
  await fs.promises.writeFile(file, result, 'utf-8');
  response.addFileResourceLink(file, { title: 'Find results', mimeType: 'text/plain' });
  response.addResult(`Saved find results as ${response.formatFilePath(file)}`);
}

async function runLocatorAction(tab: Tab, target: { element: string; ref: string }, response: Response, formatCall: (code: string) => string, action: (locator: Locator) => Promise<unknown>) {
  response.setIncludeSnapshot();
  const { locator, code } = await resolveLocator(tab, target);
  response.addCode(`await ${formatCall(code)};`);
  await tab.waitForCompletion(() => action(locator));
}

export default [
  defineTool({
    capability: 'core',
    schema: {
      name: 'browser_snapshot', title: 'Page snapshot', type: 'readOnly',
      description: 'Capture accessibility snapshot of the current page, this is better than screenshot. A text line without a ref can be ::before or ::after content of a hidden element, which no user meets. Check that it is not from a hidden element before you report it.',
      inputSchema: z.object({
        compress: z.boolean().optional().describe('Collapse repeated non-interactive ARIA nodes in large snapshots when a repeated structural pattern appears more than 100 times. Keeps the first 10 examples of each collapsed pattern. Use browser_evaluate() to retrieve the full list if needed.'),
        boxes: z.boolean().optional().describe('Include each element\'s bounding box as [box=x,y,width,height]. Coordinates are viewport-relative, in CSS pixels (Element.getBoundingClientRect). Overrides snapshot.boxes for this call.'),
      }),
    },
    handle: async (context, params, response) => {
      await context.ensureTab();
      response.setIncludeSnapshot(params.compress, params.boxes);
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_find', title: 'Find in page snapshot', type: 'readOnly',
      description: 'Search the accessibility snapshot of the current page for text or a regular expression. Returns matching snapshot nodes with a few lines of surrounding context, each shown under its path from the root of the tree.',
      inputSchema: z.object({
        text: z.string().optional().describe('Plain text to search for in the page snapshot (case-insensitive substring match). Provide either text or regex, not both.'),
        regex: z.string().optional().refine(value => {
          if (!value)
            return true;
          try { compileRegex(value); return true; } catch { return false; }
        }, { message: 'Invalid regular expression' }).describe('Regular expression to search for in the page snapshot. Matching is case-sensitive by default; wrap the pattern in slashes to add flags, e.g. "/error/i" for case-insensitive. Provide either text or regex, not both.'),
        maxResults: z.number().int().min(1).optional().describe('Maximum number of matching lines to return inline or save to a file. Must be a positive integer. Defaults to returning all matches.'),
        filename: z.string().optional().describe('Save results to this filename in the configured output directory instead of returning them inline. Existing files are never overwritten. The same maxResults limit applies.'),
      }).superRefine((params, ctx) => {
        if (!params.text && !params.regex)
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide either "text" or "regex" to search for.' });
        if (params.text && params.regex)
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide only one of "text" or "regex", not both.' });
      }),
    },
    handle: async (tab, params, response) => {
      const compiled = params.regex ? compileRegex(params.regex) : undefined;
      const needle = params.text?.toLowerCase() ?? '';
      const query = compiled ? compiled.display : `"${params.text}"`;
      const matches = compiled ? (line: string) => {
        compiled.regex.lastIndex = 0; // Sticky patterns start at the beginning of each line.
        return compiled.regex.test(line);
      } : (line: string) => line.toLowerCase().includes(needle);
      const lines = (await tab.page.ariaSnapshot({ mode: 'ai' })).split('\n');
      const shownMatches: number[] = [];
      let matchCount = 0;
      for (let i = 0; i < lines.length; i++) {
        if (!matches(lines[i]))
          continue;
        if (params.maxResults === undefined || matchCount < params.maxResults)
          shownMatches.push(i);
        matchCount++;
      }
      if (!matchCount) {
        await writeFindResult(tab.context, params.filename, response, `No matches found for ${query}.`);
        return;
      }
      const matchWord = matchCount === 1 ? 'match' : 'matches';
      const header = shownMatches.length < matchCount
        ? `Found ${matchCount} ${matchWord} for ${query} (showing first ${shownMatches.length}):`
        : `Found ${matchCount} ${matchWord} for ${query}:`;
      await writeFindResult(tab.context, params.filename, response, `${header}\n\n${renderFindSnippets(lines, shownMatches).join('\n\n----\n\n')}`);
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_click', title: 'Click', description: 'Perform click on a web page. Clicks the centre of the element, or the point given by position, for example on a map or canvas.', type: 'destructive',
      inputSchema: elementSchema.extend({
        doubleClick: z.boolean().optional().describe('Whether to perform a double click instead of a single click'),
        button: mouseButtonSchema,
        position: z.object({ x: z.number().min(0), y: z.number().min(0) }).optional().describe('Point to click, in CSS pixels from the top-left corner of the element inside its border. Defaults to the centre. browser_snapshot with boxes gives the outer corner, so subtract the border width too.'),
      }),
    },
    handle: (tab, params, response) => {
      const { button, position } = params;
      const method = params.doubleClick ? 'dblclick' : 'click';
      const options = javascript.formatObject({ button, position });
      return runLocatorAction(tab, params, response, code => `${code}.${method}(${options === '{}' ? '' : options})`, locator => locator[method]({ button, position }));
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_drag', title: 'Drag mouse', description: 'Perform drag and drop between two elements', type: 'destructive',
      inputSchema: z.object({
        startElement: z.string().describe('Human-readable source element description used to obtain the permission to interact with the element'),
        startRef: z.string().describe('Exact source element reference from the page snapshot'),
        endElement: z.string().describe('Human-readable target element description used to obtain the permission to interact with the element'),
        endRef: z.string().describe('Exact target element reference from the page snapshot'),
      }),
    },
    handle: async (tab, params, response) => {
      response.setIncludeSnapshot();
      const [startLocator, endLocator] = await tab.refLocators([
        { ref: params.startRef, element: params.startElement },
        { ref: params.endRef, element: params.endElement },
      ]);
      response.addCode(`await page.${await generateLocator(startLocator, params.startRef)}.dragTo(page.${await generateLocator(endLocator, params.endRef)});`);
      await tab.waitForCompletion(() => startLocator.dragTo(endLocator));
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_drop', title: 'Drop onto element', type: 'destructive',
      description: 'Simulate an external drag and drop of files or clipboard-like data onto an element',
      inputSchema: elementSchema.extend({
        paths: z.array(z.string()).optional().describe('The absolute paths of the files to drop onto the element. Can be a single file or multiple files.'),
        data: z.record(z.string(), z.string()).optional().describe('Clipboard-like payload to drop onto the element, as a map of mime type to value, for example { "text/plain": "hello", "text/uri-list": "https://example.com" }'),
      }).superRefine((params, ctx) => {
        if (!params.paths?.length && !Object.keys(params.data ?? {}).length)
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide "paths", "data" or both to describe what to drop onto the element.' });
      }),
    },
    handle: async (tab, params, response) => {
      const payload: { files?: string[]; data?: Record<string, string> } = {};
      if (params.paths?.length)
        payload.files = params.paths;
      if (Object.keys(params.data ?? {}).length)
        payload.data = params.data;
      const files = payload.files ? await prepareUploadFiles(tab.context.config, payload.files) : undefined;
      await runLocatorAction(tab, params, response, code => `${code}.drop(${JSON.stringify(payload)})`, locator => locator.drop(files ? { ...payload, files } : payload));
    },
  }),
  defineTabTool({
    capability: 'core',
    schema: { name: 'browser_hover', title: 'Hover mouse', description: 'Hover over element on page', inputSchema: elementSchema, type: 'readOnly' },
    handle: (tab, params, response) => runLocatorAction(tab, params, response, code => `${code}.hover()`, locator => locator.hover()),
  }),
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_select_option', title: 'Select option', description: 'Select an option in a dropdown', type: 'destructive',
      inputSchema: elementSchema.extend({ values: z.array(z.string()).describe('Array of values to select in the dropdown. This can be a single value or multiple values.') }),
    },
    handle: (tab, params, response) => runLocatorAction(tab, params, response, code => `${code}.selectOption(${javascript.formatObject(params.values)})`, locator => locator.selectOption(params.values)),
  }),
  defineTool({
    capability: 'core',
    needsTab: true,
    schema: {
      name: 'scan_page', title: 'Scan page for accessibility violations', description: 'Scan the current page for accessibility violations using Axe', type: 'destructive',
      inputSchema: z.object({
        violationsTag: axeScanSchema.shape.violationsTag.describe('Axe tags to scan for. Defaults to the WCAG and Section 508 conformance tags, so a default report means "this fails a conformance criterion". The category tags ("cat.*") and "best-practice" also select rules that are not conformance failures, so they must be requested explicitly.'),
        includeIncomplete: z.boolean().default(true).describe('Include Axe "incomplete" results — checks Axe could not decide automatically (e.g. contrast over an image). Inspect the page yourself to resolve them.'),
        maxNodesPerViolation: axeScanSchema.shape.maxNodesPerViolation.describe('Maximum inline examples per rule. Set retainFindings to page through all observed findings without rescanning.'),
        retainFindings: z.boolean().optional().describe('Keep the original deduplicated violation and reported incomplete nodes in this session. Off by default. Later retrieval requires the findings lookup tool to be enabled.'),
        annotateScreenshot: z.boolean().default(false).describe(`Capture a full-page PNG with every violating element outlined and labelled with its rule ids, then remove the markers. Off by default because screenshots are expensive. At most ${maxAnnotatedElements} elements are marked; nodes that are hidden, zero-size, off-canvas, or inside an iframe cannot be marked and are reported as skipped.`),
        ...axeFilters,
      }),
    },
    handle: async (context, params, response) => {
      const tab = context.currentTabOrDie();
      const viewport = tab.page.viewportSize() ?? await tab.page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const results = await measure('page.scan', () => runAxeScan(tab.page, axeScanOptions(params)));
      // Another call can resize the page while this one is running. Without a fixed viewport, only a resize sets one.
      const [size, sizeAfter] = [viewport, tab.page.viewportSize() ?? viewport].map(({ width, height }) => `${width}x${height}`);
      const violations = prepareAxeResults(results.violations, params.maxNodesPerViolation);
      await observations.getStore()?.page(tab.page, false, summarizeAxeViolations(violations.deduped));
      const incomplete = params.includeIncomplete ? prepareAxeResults(results.incomplete, params.maxNodesPerViolation) : undefined;
      const annotationLines = params.annotateScreenshot ? await annotateAndScreenshot(tab, violations.deduped, response) : [];
      response.addResult([
        `URL: ${results.url}`, `Viewport: ${size === sizeAfter ? size : `changed from ${size} to ${sizeAfter} during the scan. Scan again to cover one size.`}`, '',
        ...(results.ruleWarning ? [results.ruleWarning] : []),
        `Violations: ${results.violations.length}, Incomplete: ${results.incomplete.length}${params.includeIncomplete || !results.incomplete.length ? '' : ' (undecided, not listed because includeIncomplete is false)'}, Passes: ${results.passes}, Inapplicable: ${results.inapplicable}`,
        ...unscannedFrameLines(results.unscannedFrames),
        ...annotationLines,
      ].join('\n'));
      for (const line of renderAxeRules(violations, 'Violation', 'Violations', true, params.retainFindings))
        response.addResult(line);
      if (incomplete?.trimmed.length) {
        response.addResult(`\nIncomplete (needs review — Axe could not decide, verify these on the page): ${incomplete.trimmed.length} rule(s)`);
        for (const line of renderAxeRules(incomplete, 'Incomplete', 'Nodes', false, params.retainFindings))
          response.addResult(line);
      }
      if (params.retainFindings)
        stageScanFindings(context, response, violations.deduped, incomplete?.deduped ?? []);
    },
  }),
];
