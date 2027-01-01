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

import fc from 'fast-check';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { chromium } from 'playwright-core';
import type { JSONSchema7 } from 'json-schema';
import { makeTempDir, useChromiumBrowser } from '@tests/helpers/fixtures';
import { toolByName } from '@tests/helpers/tool';
import { getScanFindings } from '@/tools/audits/scanFindings';
import snapshotTools from '@/tools/page/snapshot';
import { toMcpTool } from '@/mcp/tool';
import * as axe from '@/tools/audits/axe';
import { createAxeResult, createViolation } from '@tests/tools/audits/axeFixtures';
import { Tab } from '@/browser/tab';
import { Response } from '@/response';
import { outputFile, resolveConfig } from '@/config';
import type { CallToolRequestContext } from '@/mcp/server';
import type { Context } from '@/browser/context';

const snapshotTool = toolByName(snapshotTools, 'browser_snapshot');
const findTool = toolByName(snapshotTools, 'browser_find');
const scanPageTool = toolByName(snapshotTools, 'scan_page');
const dropTool = toolByName(snapshotTools, 'browser_drop');
const hasChromium = fs.existsSync(chromium.executablePath());

function findContext(snapshot: string) {
  const tab = { modalStates: vi.fn().mockReturnValue([]), page: { ariaSnapshot: vi.fn().mockResolvedValue(snapshot) } };
  return { currentTabOrDie: vi.fn().mockReturnValue(tab) };
}

async function runFind(snapshot: string, params: Record<string, unknown>) {
  const response = { addResult: vi.fn(), addError: vi.fn() };
  await findTool.handle(findContext(snapshot) as any, params, response as any);
  return response;
}

function scanParams() {
  return scanPageTool.schema.inputSchema.parse({ violationsTag: ['wcag2a'], annotateScreenshot: true });
}

function makeViolation(id: string, nodes: Array<{ target: any; html: string; failureSummary?: string }>) {
  return { ...createViolation(id, ''), tags: ['wcag2a'], nodes };
}

function scanHarness(options: { violations?: any[]; markedNodes?: number; screenshotError?: Error } = {}) {
  const violations = options.violations ?? [makeViolation('image-alt', [
    { target: ['#one'], html: '<img id="one">' },
    { target: ['#two'], html: '<img id="two">' },
  ])];
  const order: string[] = [];
  vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', violations));
  type Draw = { layerId: string; marks: { path: string[]; labels: string[] }[] };
  const evaluate = vi.fn(async (_script: unknown, input: Draw | string) => {
    const isDraw = typeof input !== 'string';
    order.push(isDraw ? 'draw' : 'cleanup');
    return isDraw ? options.markedNodes ?? 0 : undefined;
  });
  const screenshot = vi.fn(async () => {
    order.push('screenshot');
    if (options.screenshotError)
      throw options.screenshotError;
  });
  const response = { addResult: vi.fn(), addError: vi.fn(), formatFilePath: (file: string) => file, addFileResourceLink: vi.fn(), deleteFileOnError: vi.fn() };
  const tab = {
    page: { evaluate, screenshot, viewportSize: () => ({ width: 800, height: 600 }) },
    context: { outputFile: vi.fn(async () => '/out/annotated.png') },
    saveFullPageScreenshot: Tab.prototype.saveFullPageScreenshot,
  };
  return {
    context: { currentTabOrDie: vi.fn().mockReturnValue(tab) },
    response,
    evaluate,
    draw: () => {
      const input = evaluate.mock.calls[0][1];
      assert(typeof input !== 'string');
      return input;
    },
    screenshot,
    order,
    results: () => response.addResult.mock.calls.map(call => call[0]).join('\n'),
  };
}

function dropResponse() {
  return { setIncludeSnapshot: vi.fn(), addCode: vi.fn(), addResult: vi.fn(), addError: vi.fn() };
}

describe('Snapshot Tools', () => {
  it.each([
    { label: 'default options', params: {}, expected: [undefined, undefined] },
    { label: 'compression enabled', params: { compress: true }, expected: [true, undefined] },
    { label: 'explicit compression opt-out', params: { compress: false }, expected: [false, undefined] },
    { label: 'boxes enabled', params: { boxes: true }, expected: [undefined, true] },
  ])('should forward $label to the snapshot response', async ({ params, expected }) => {
    const context = { ensureTab: vi.fn().mockResolvedValue(undefined) };
    const response = { setIncludeSnapshot: vi.fn() };
    await snapshotTool.handle(context as any, params, response as any);
    expect(context.ensureTab).toHaveBeenCalled();
    expect(response.setIncludeSnapshot).toHaveBeenCalledWith(...expected);
  });

  it('validates browser_find schema, regex, argument pairing, and maxResults bounds', () => {
    const jsonSchema = toMcpTool(findTool.schema).inputSchema as JSONSchema7;
    expect(findTool.schema.type).toBe('readOnly');
    expect(jsonSchema.properties?.text).toBeDefined();
    expect(jsonSchema.properties?.regex).toBeDefined();

    for (const bad of [{ regex: '(' }, { regex: '(?=a)a' }, ...['1', null, true, 0, -1, 1.5].map(maxResults => ({ text: 'Target', maxResults }))])
      expect(() => findTool.schema.inputSchema.parse(bad)).toThrow();

    const missing = findTool.schema.inputSchema.safeParse({});
    const both = findTool.schema.inputSchema.safeParse({ text: 'Submit', regex: 'Submit' });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues.map(i => i.message)).toContain('Provide either "text" or "regex" to search for.');
    expect(both.success).toBe(false);
    expect(both.error?.issues.map(i => i.message)).toContain('Provide only one of "text" or "regex", not both.');
  });

  it('returns the ordered union of match context windows, repeating ancestors only across separated snippets', async () => {
    const matches = fc.array(fc.boolean(), { minLength: 1, maxLength: 60 });
    await fc.assert(fc.asyncProperty(matches, fc.integer({ min: 1, max: 8 }), fc.boolean(), async (mask, maxResults, regex) => {
      const rows = mask.map((hit, i) => `  - text "${hit ? (i % 2 ? 'Beta' : 'Alpha') : 'Other'} ${i}"`);
      const root = '- main:';
      const indices = mask.flatMap((hit, i) => hit ? [i] : []);
      const params = regex ? { regex: '/alpha|beta/i', maxResults } : { text: 'alpha', maxResults };
      const expectedIndices = regex ? indices : indices.filter(i => i % 2 === 0);
      const response = await runFind([root, ...rows].join('\n'), params);
      const rendered = response.addResult.mock.calls[0][0] as string;
      if (!expectedIndices.length) {
        expect(rendered).toMatch(/^No matches found/);
        return;
      }
      expect(rendered).toMatch(new RegExp('^Found ' + expectedIndices.length + ' match'));
      const windows = new Set(expectedIndices.slice(0, maxResults).flatMap(i =>
        rows.map((_, k) => k).filter(k => Math.abs(k - i) <= 3)));
      const snippets = rendered.split('\n\n').slice(1).filter(chunk => chunk !== '----');
      expect(snippets.map(chunk => chunk.split('\n')[0])).toEqual(snippets.map(() => root));
      expect(snippets.flatMap(chunk => chunk.split('\n').slice(1))).toEqual(rows.filter((_, i) => windows.has(i)));
      expect(snippets).toHaveLength([...windows].filter(i => !windows.has(i - 1)).length);
    }), { examples: [
      [[true, false, false, false, false, false, false, false, true, true], 2, false],
      [[true, false, false, false, false, true], 4, true],
    ] });
  });

  describe('browser_find matching, maxResults and context', () => {
    const navLines = [
      '- main:',
      '  - region "First":',
      '    - navigation:',
      '      - link "Home"',
      '      - link "About"',
      '      - link "Contact"',
      '      - link "Help"',
      '      - link "Target One"',
      '      - link "Target Two"',
      '      - link "News"',
      '      - link "Careers"',
      '      - link "Products"',
      '      - link "Services"',
      '      - link "Support"',
      '  - region "Last":',
      '    - link "Target Three"',
    ];
    const separatedLines = Array.from({ length: 17 }, (_, i) => `- button "${i % 8 === 0 ? 'Target' : 'Other'} ${i}"`);

    it.each([
      {
        name: 'caps text matches and preserves ancestors',
        snapshot: navLines, params: { text: 'target', maxResults: 1 },
        expected: ['Found 3 matches for "target" (showing first 1):', '', ...navLines.slice(0, 3), ...navLines.slice(4, 11)].join('\n'),
      },
      {
        name: 'caps regex matches and preserves ancestors',
        snapshot: navLines, params: { regex: '/target/i', maxResults: 1 },
        expected: ['Found 3 matches for /target/i (showing first 1):', '', ...navLines.slice(0, 3), ...navLines.slice(4, 11)].join('\n'),
      },
      {
        name: 'retains separated windows only for selected matches',
        snapshot: separatedLines, params: { text: 'Target', maxResults: 2 },
        expected: ['Found 3 matches for "Target" (showing first 2):', '', ...separatedLines.slice(0, 4), '', '----', '', ...separatedLines.slice(5, 12)].join('\n'),
      },
      {
        name: 'preserves all matches when maxResults equals match count',
        snapshot: navLines, params: { text: 'Target', maxResults: 3 },
        expected: ['Found 3 matches for "Target":', '', ...navLines.slice(0, 3), ...navLines.slice(4)].join('\n'),
      },
      {
        name: 'restarts sticky matches at each line without matching indented lines',
        snapshot: ['- main:', '  - link', '- button', '- link'], params: { regex: '/-/y' },
        expected: 'Found 3 matches for /-/y:\n\n- main:\n  - link\n- button\n- link',
      },
      {
        name: 'searches for a whole path whose last segment is not a set of flags',
        snapshot: ['- link "/api/users"', '- link "/api/orders"'], params: { regex: '/api/users' },
        expected: 'Found 1 match for //api/users/:\n\n- link "/api/users"\n- link "/api/orders"',
      },
      {
        name: 'does not read repeated flag letters as flags',
        snapshot: ['- link "/api/miss"', '- link "/api/orders"'], params: { regex: '/api/miss' },
        expected: 'Found 1 match for //api/miss/:\n\n- link "/api/miss"\n- link "/api/orders"',
      },
      {
        name: 'shows matches under their path from root',
        snapshot: [
          '- main [ref=e1]:', '  - region "Sidebar" [ref=e2]:', '    - navigation "Primary" [ref=e3]:', '      - list [ref=e4]:',
          ...['Home', 'Products', 'About', 'Contact', 'Careers', 'Deep Target Link'].flatMap((name, i) => [
            `        - listitem [ref=e${5 + i * 2}]:`, `          - link "${name}" [ref=e${6 + i * 2}]`,
          ]),
        ],
        params: { text: 'Deep Target Link' },
        expected: [
          'Found 1 match for "Deep Target Link":', '', '- main [ref=e1]:', '  - region "Sidebar" [ref=e2]:',
          '    - navigation "Primary" [ref=e3]:', '      - list [ref=e4]:',
          '        - listitem [ref=e13]:', '          - link "Careers" [ref=e14]',
          '        - listitem [ref=e15]:', '          - link "Deep Target Link" [ref=e16]',
        ].join('\n'),
      },
      {
        name: 'marks gaps inside off-path context',
        snapshot: [
          '- main [ref=e1]:', '  - group "Toolbar" [ref=e2]:', '    - button "One" [ref=e3]', '    - button "Two" [ref=e4]',
          '    - button "Three" [ref=e5]', '    - button "Four" [ref=e6]', '  - group "Content" [ref=e7]:', '    - button "Target Button" [ref=e8]',
        ],
        params: { text: 'Target Button' },
        expected: [
          'Found 1 match for "Target Button":', '', '- main [ref=e1]:', '  - group "Toolbar" [ref=e2]:',
          '    ...', '    - button "Three" [ref=e5]', '    - button "Four" [ref=e6]',
          '  - group "Content" [ref=e7]:', '    - button "Target Button" [ref=e8]',
        ].join('\n'),
      },
    ])('$name', async ({ snapshot, params, expected }) => {
      const response = await runFind(snapshot.join('\n'), params);
      expect(response.addResult).toHaveBeenCalledExactlyOnceWith(expected);
      expect(response.addError).not.toHaveBeenCalled();
    });

    it('keeps broad deep browser_find queries near-linear', async () => {
      const lines = Array.from({ length: 3000 }, (_, i) => `${'  '.repeat(i)}- group "Target ${i}":`);
      const response = await runFind(lines.join('\n'), { text: 'Target' });
      expect(response.addResult).toHaveBeenCalledWith(expect.stringContaining('Found 3000 matches for "Target":'));
    }, 1500);
  });

  describe('browser_find saved artifacts', () => {
    const snapshot = Array.from({ length: 17 }, (_, i) => `- button "${i % 8 === 0 ? 'Target' : 'Other'} ${i}" [ref=e${i}]`).join('\n');
    let outputDir: string;
    let context: Context;
    let response: Response;

    beforeEach(async () => {
      outputDir = await makeTempDir('find-artifact-');
      const config = await resolveConfig({ outputDir });
      const tab = {
        modalStates: () => [],
        page: { ariaSnapshot: async () => snapshot },
        context: { outputFile: (name: string, exclusive: boolean) => outputFile(config, name, exclusive) },
      };
      context = { config, currentTabOrDie: vi.fn().mockReturnValue(tab), takeDownloadErrors: () => [] } as unknown as Context;
      response = new Response(context, 'browser_find', {});
    });

    afterEach(() => vi.restoreAllMocks());

    it.each([
      { text: 'target' },
      { regex: '/target/i', maxResults: 2 },
      { text: 'Target', maxResults: 2 },
      { text: 'Missing', maxResults: 1 },
    ])('saves the inline result without returning its contents for %j', async params => {
      const inline = new Response(context, 'browser_find', params);
      await findTool.handle(context, findTool.schema.inputSchema.parse(params), inline);
      await findTool.handle(context, findTool.schema.inputSchema.parse({ ...params, filename: 'find.txt' }), response);

      const file = path.join(outputDir, 'find.txt');
      const saved = await fs.promises.readFile(file, 'utf8');
      expect(saved).toBe(inline.result());
      if (params.maxResults === 2) {
        expect(saved).toContain('Found 3 matches');
        expect(saved).toContain('(showing first 2)');
        expect(saved).toContain('Target 8');
        expect(saved).not.toContain('Target 16');
      }
      if (params.text === 'Missing')
        expect(saved).toBe('No matches found for "Missing".');
      expect(response.result()).toBe(`Saved find results as ${file}`);
      expect(response.serialize().content).toEqual([
        { type: 'text', text: `### Result\nSaved find results as ${file}\n` },
        expect.objectContaining({ type: 'resource_link', uri: pathToFileURL(file).href, name: 'find.txt', mimeType: 'text/plain' }),
      ]);
    });

    it('keeps data URL payloads truncated in saved snippets', async () => {
      const payload = 'A'.repeat(1000);
      vi.spyOn(context.currentTabOrDie().page, 'ariaSnapshot').mockResolvedValue(`- link "Logo" [ref=e1]:\n  - /url: data:image/png;base64,${payload}`);
      await findTool.handle(context, { text: 'Logo', filename: 'find.txt' }, response);
      const saved = await fs.promises.readFile(path.join(outputDir, 'find.txt'), 'utf8');
      expect(saved).toContain('[ref=e1]');
      expect(saved).toContain('data:image/png;base64,');
      expect(saved).not.toContain(payload);
    });

    it('formats the saved path as relative while keeping the resource URI absolute', async () => {
      context.config.filePaths = 'relative';
      await findTool.handle(context, { text: 'Target', filename: 'find.txt' }, response);
      const file = path.join(outputDir, 'find.txt');
      expect(response.result()).toBe(`Saved find results as ${path.relative(process.cwd(), file)}`);
      expect(response.resourceLinks()[0].uri).toBe(pathToFileURL(file).href);
      expect(await fs.promises.readFile(file, 'utf8')).toContain('Found 3 matches');
    });

    it('does not reserve a file or add a link without filename', async () => {
      const reserve = vi.spyOn(context.currentTabOrDie().context, 'outputFile');
      await findTool.handle(context, { text: 'Target' }, response);
      expect(response.result()).toContain('Found 3 matches');
      expect(reserve).not.toHaveBeenCalled();
      expect(response.resourceLinks()).toEqual([]);
      expect(await fs.promises.readdir(outputDir)).toEqual([]);
    });

    it('contains sanitized paths in the output directory and rejects collisions', async () => {
      await findTool.handle(context, { text: 'Target', filename: '../find.txt' }, response);
      expect(response.resourceLinks()[0].uri).toBe(pathToFileURL(path.join(outputDir, '-find.txt')).href);
      await expect(findTool.handle(context, { text: 'Target', filename: '-find.txt' }, new Response(context, 'browser_find', {})))
          .rejects.toThrow('Output file already exists');
      expect(await fs.promises.readdir(outputDir)).toEqual(['-find.txt']);
    });

    it('never overwrites an existing file', async () => {
      const file = path.join(outputDir, 'find.txt');
      await fs.promises.writeFile(file, 'keep me');
      await expect(findTool.handle(context, { text: 'Target', filename: 'find.txt' }, response))
          .rejects.toThrow('Output file already exists');
      await response.cleanupFilesOnError();
      expect(await fs.promises.readFile(file, 'utf8')).toBe('keep me');
      expect(response.result()).toBe('');
      expect(response.resourceLinks()).toEqual([]);
    });

    it.each(['', ' ', 'CON.txt', 'NUL', 'find.', 'find '])('rejects invalid filename %j without reporting success', async filename => {
      await expect(findTool.handle(context, { text: 'Target', filename }, response)).rejects.toThrow('Invalid output filename');
      expect(await fs.promises.readdir(outputDir)).toEqual([]);
      expect(response.result()).toBe('');
      expect(response.resourceLinks()).toEqual([]);
    });

    it('propagates output-directory and partial write failures without linking an artifact', async () => {
      const writeFile = fs.promises.writeFile.bind(fs.promises);
      vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async file => {
        await writeFile(file, 'partial');
        throw new Error('disk full');
      });
      await expect(findTool.handle(context, { text: 'Target', filename: 'find.txt' }, response)).rejects.toThrow('disk full');
      expect(response.result()).toBe('');
      expect(response.resourceLinks()).toEqual([]);
      await response.cleanupFilesOnError();
      expect(await fs.promises.readdir(outputDir)).toEqual([]);
      await findTool.handle(context, { text: 'Target', filename: 'find.txt' }, response);
      expect(await fs.promises.readFile(path.join(outputDir, 'find.txt'), 'utf8')).toContain('Found 3 matches');

      const blockedResp = new Response(context, 'browser_find', {});
      await fs.promises.rm(outputDir, { recursive: true });
      await fs.promises.writeFile(outputDir, 'not a directory');
      await expect(findTool.handle(context, { text: 'Target', filename: 'find.txt' }, blockedResp)).rejects.toThrow();
      expect(await fs.promises.readFile(outputDir, 'utf8')).toBe('not a directory');
      expect(blockedResp.result()).toBe('');
      expect(blockedResp.resourceLinks()).toEqual([]);
    });
  });

  describe('scan_page', () => {
    afterEach(() => vi.restoreAllMocks());

    const scanResult = (violations: axe.AxeViolation[], incomplete: axe.AxeViolation[] = []) =>
      createAxeResult('https://example.com/', violations, incomplete);

    function scanRule(id: string, nodeCount: number) {
      const rule = createViolation(id, '');
      rule.nodes = Array.from({ length: nodeCount }, (_, i) => ({
        target: [`#n${i}`], html: `<img data-i="${i}">`, failureSummary: `${id} failure`,
      }));
      return rule;
    }

    const viewportSize = vi.fn((): { width: number, height: number } | null => ({ width: 390, height: 844 }));
    const scanContext = () => ({ currentTabOrDie: vi.fn().mockReturnValue({ modalStates: vi.fn(() => []), page: { viewportSize, evaluate: async () => ({ width: 1440, height: 700 }) } }) });

    async function scanText(options: Partial<Parameters<typeof scanPageTool.handle>[1]> = {}) {
      const args = scanPageTool.schema.inputSchema.parse({ violationsTag: ['wcag2aa'], ...options });
      const response = { addResult: vi.fn() };
      await scanPageTool.handle(scanContext() as any, args, response as any);
      return response.addResult.mock.calls.map(call => call[0]).join('\n');
    }

    it('passes tags, rule filters and scope selectors through to the axe scan', async () => {
      const runAxeScanSpy = vi.spyOn(axe, 'runAxeScan').mockResolvedValue(scanResult([]));
      await scanText({ includeSelectors: ['#checkout'], excludeSelectors: ['#cookie-banner'], withRules: ['image-alt'], disableRules: ['color-contrast'] });
      expect(runAxeScanSpy.mock.calls[0][1]).toEqual({
        includeIncomplete: true, tags: ['wcag2aa'], rules: ['image-alt'], disableRules: ['color-contrast'], include: ['#checkout'], exclude: ['#cookie-banner'],
      });
    });

    it('warns about unscanned frames only when present', async () => {
      const spy = vi.spyOn(axe, 'runAxeScan').mockResolvedValue({
        ...scanResult([]), unscannedFrames: ['https://widget.example/embed', 'about:blank (name="promo")'],
      });
      const warned = await scanText();
      expect(warned).toContain('WARNING: Axe could not scan 2 frame(s)');
      expect(warned).toContain('- https://widget.example/embed');
      expect(warned).toContain('- about:blank (name="promo")');

      spy.mockResolvedValue(scanResult([]));
      expect(await scanText()).not.toContain('could not scan');
    });

    it('reports rule ids, truncated node notices, and includeIncomplete handling', async () => {
      vi.spyOn(axe, 'runAxeScan').mockResolvedValue(scanResult([scanRule('image-alt', 3), scanRule('label', 1)], [scanRule('color-contrast', 1)]));
      const included = await scanText({ maxNodesPerViolation: 2, includeIncomplete: true });
      expect(included).toContain('Violation rule: image-alt (serious) — image-alt help');
      expect(included).toContain('Violations (showing 2 of 3 nodes');
      expect(included).toContain('Violation rule: label');
      expect(included).not.toContain('showing 1 of 1');
      expect(included).toContain('Incomplete rule: color-contrast');
      expect(included).not.toContain('Violation rule: color-contrast');
      expect(included).toContain('Incomplete: 1');

      const excluded = await scanText({ includeIncomplete: false });
      expect(excluded).not.toContain('Incomplete rule:');
      expect(excluded).toContain('Viewport: 390x844');
      expect(excluded).toContain('Violations: 2, Incomplete: 1 (undecided, not listed because includeIncomplete is false), Passes: 0');
    });

    it.each([
      { before: { width: 390, height: 844 }, from: '390x844' },
      { before: null, from: '1440x700' },
    ])('says the viewport changed from $from when a resize overlaps the scan', async ({ before, from }) => {
      viewportSize.mockReturnValue(before);
      onTestFinished(() => { viewportSize.mockReturnValue({ width: 390, height: 844 }); });
      vi.spyOn(axe, 'runAxeScan').mockImplementation(async () => {
        viewportSize.mockReturnValue({ width: 1280, height: 720 });
        return scanResult([]);
      });
      expect(await scanText()).toContain(`Viewport: changed from ${from} to 1280x720 during the scan. Scan again to cover one size.`);
    });

    it('reports the real window size when the browser has no fixed viewport', async () => {
      vi.spyOn(axe, 'runAxeScan').mockResolvedValue(scanResult([]));
      viewportSize.mockReturnValueOnce(null).mockReturnValueOnce(null);
      expect(await scanText()).toContain('Viewport: 1440x700\n');
    });

    it.each(['cancel', 'finish error', 'serialize error'])('does not publish a staged scan after %s, or roll back a concurrent success', async failure => {
      vi.spyOn(axe, 'runAxeScan').mockResolvedValue(scanResult([scanRule('image-alt', 1)]));
      const errors: string[] = [];
      const context = { ...scanContext(), currentTab: () => undefined, config: {}, takeDownloadErrors: () => errors.splice(0) } as unknown as Context;
      const args = scanPageTool.schema.inputSchema.parse({ retainFindings: true });
      const controller = new AbortController();
      const pending = new Response(context, 'scan_page', args, { signal: controller.signal } as CallToolRequestContext);
      await scanPageTool.handle(context, args, pending, controller.signal);

      const success = new Response(context, 'scan_page', args);
      await scanPageTool.handle(context, args, success);
      await success.finish();
      const retained = success.serialize().structuredContent;
      assert(retained && typeof retained === 'object' && 'scanId' in retained && typeof retained.scanId === 'string');
      if (failure === 'finish error')
        errors.push('Could not save download');
      await pending.finish();
      if (failure === 'serialize error')
        errors.push('Could not save download');
      if (failure === 'cancel') {
        controller.abort();
        expect(() => pending.serialize()).toThrow();
      } else {
        const failed = pending.serialize();
        expect(failed.isError).toBe(true);
        expect(failed.structuredContent).toBeUndefined();
        expect(pending.result()).not.toContain('Retained scan:');
      }
      const page = new Response(context, 'get_scan_findings', {});
      await getScanFindings.handle(context, { scanId: retained.scanId, ruleId: 'image-alt', outcome: 'violation' }, page);
      expect(page.structuredContent()?.nodes).toEqual(scanRule('image-alt', 1).nodes);
    });

    it('retains deduplicated outcomes separately and excludes hidden evidence from the byte budget and lookup', async () => {
      const violation = scanRule('color-contrast', 1);
      const incomplete = scanRule('color-contrast', 1);
      incomplete.nodes[0].failureSummary = 'needs review';
      violation.nodes.push({ ...violation.nodes[0], failureSummary: 'duplicate' });
      vi.spyOn(axe, 'runAxeScan').mockResolvedValue(scanResult([violation], [incomplete]));
      const context = { ...scanContext(), config: {}, takeDownloadErrors: () => [] } as unknown as Context;
      const scan = async (includeIncomplete: boolean) => {
        const args = scanPageTool.schema.inputSchema.parse({ retainFindings: true, includeIncomplete });
        const response = new Response(context, 'scan_page', args);
        await scanPageTool.handle(context, args, response);
        response.serialize();
        return response;
      };
      const lookup = async (scanId: string, outcome: 'violation' | 'incomplete') => {
        const args = getScanFindings.schema.inputSchema.parse({ scanId, ruleId: 'color-contrast', outcome });
        const response = new Response(context, 'get_scan_findings', args);
        await getScanFindings.handle(context, args, response);
        return response.structuredContent();
      };
      const firstId = (await scan(true)).structuredContent()!.scanId as string;
      expect((await lookup(firstId, 'violation'))?.nodes).toEqual([violation.nodes[0]]);
      expect((await lookup(firstId, 'incomplete'))?.nodes).toEqual(incomplete.nodes);

      // Multibyte UTF-8 puts this below one million JS code units but above 1 MiB.
      incomplete.nodes[0].html = '雪'.repeat(350_000);
      const visibleOnly = await scan(false);
      const scanId = visibleOnly.structuredContent()!.scanId as string;
      expect(visibleOnly.structuredContent()).toEqual({ scanId: expect.any(String), rules: [{ outcome: 'violation', ruleId: 'color-contrast', count: 1 }] });
      expect(visibleOnly.result()).not.toContain('needs review');
      await expect(lookup(scanId, 'incomplete')).rejects.toThrow('No retained findings');

      const oversized = await scan(true);
      expect(oversized.structuredContent()).toMatchObject({ scanId: null, reason: expect.stringContaining('1 MiB') });
      expect(oversized.result()).toContain('no nodes from this scan were retained');
      expect((await lookup(scanId, 'violation'))?.nodes).toEqual([violation.nodes[0]]);
    });
  });
});

describe('scan_page annotated screenshots', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defaults annotateScreenshot to off', async () => {
    const parsed = scanPageTool.schema.inputSchema.parse({ violationsTag: ['wcag2a'] });
    const harness = scanHarness();
    await scanPageTool.handle(harness.context as any, parsed, harness.response as any);
    expect(parsed.annotateScreenshot).toBe(false);
    expect(harness.screenshot).not.toHaveBeenCalled();
    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.response.addFileResourceLink).not.toHaveBeenCalled();
  });

  it('annotates, screenshots, cleans up with unique layer ids, and cleans up on screenshot errors', async () => {
    const first = scanHarness({ markedNodes: 2 });
    await scanPageTool.handle(first.context as any, scanParams(), first.response as any);
    expect(first.order).toEqual(['draw', 'screenshot', 'cleanup']);
    expect(first.screenshot).toHaveBeenCalledWith({ path: '/out/annotated.png', fullPage: true });
    expect(first.response.addFileResourceLink).toHaveBeenCalledWith('/out/annotated.png', expect.objectContaining({ mimeType: 'image/png' }));
    expect(first.results()).toContain('Annotated screenshot: /out/annotated.png');
    expect(first.results()).toContain('Marked 2 of 2 violating nodes.');
    expect(first.results()).not.toContain('Not marked:');

    const second = scanHarness({ markedNodes: 2 });
    await scanPageTool.handle(second.context as any, scanParams(), second.response as any);
    const layerId = first.draw().layerId;
    expect(layerId).toMatch(/^mcp-a11y-annotation-layer-[0-9a-f-]{36}$/);
    expect(first.evaluate.mock.calls[1][1]).toBe(layerId);
    expect(second.draw().layerId).not.toBe(layerId);

    const failed = scanHarness({ markedNodes: 2, screenshotError: new Error('screenshot boom') });
    await expect(scanPageTool.handle(failed.context as any, scanParams(), failed.response as any)).rejects.toThrow('screenshot boom');
    expect(failed.order).toEqual(['draw', 'screenshot', 'cleanup']);
    expect(failed.response.deleteFileOnError).toHaveBeenCalledWith('/out/annotated.png');
    expect(failed.response.addFileResourceLink).not.toHaveBeenCalled();
  });

  it('removes the captured image if cleaning up the annotation layer fails', async () => {
    const harness = scanHarness();
    const dir = await makeTempDir();
    const file = path.join(dir, 'annotated.png');
    harness.context.currentTabOrDie().context.outputFile.mockResolvedValue(file);
    harness.screenshot.mockImplementation(async () => { await fs.promises.writeFile(file, 'image'); });
    harness.evaluate.mockResolvedValueOnce(2).mockRejectedValueOnce(new Error('navigation'));
    const context = harness.context as unknown as Context;
    const response = new Response(context, 'scan_page', {});
    await expect(scanPageTool.handle(context, scanParams(), response)).rejects.toThrow('navigation');
    expect(fs.existsSync(file)).toBe(true);
    await response.cleanupFilesOnError();
    expect(fs.existsSync(file)).toBe(false);
    expect(response.resourceLinks()).toEqual([]);
  });

  it('renders annotated screenshot paths with the relative policy', async () => {
    const harness = scanHarness({ markedNodes: 2 });
    const context = { ...harness.context, config: await resolveConfig({ filePaths: 'relative' }) } as unknown as Context;
    const response = new Response(context, 'scan_page', {});
    await scanPageTool.handle(context, scanParams(), response);
    const expected = path.relative(process.cwd(), '/out/annotated.png');
    expect(response.result().split('\n')).toContain(`Annotated screenshot: ${expected}`);
    expect(harness.screenshot).toHaveBeenCalledWith({ path: '/out/annotated.png', fullPage: true });
    expect(response.resourceLinks()[0].uri).toBe('file:///out/annotated.png');
  });

  it.each([
    {
      name: 'reports nodes truncated, hidden, or inside an iframe',
      violations: [makeViolation('image-alt', [
        ...Array.from({ length: 60 }, (_, i) => ({ target: [`#n${i}`], html: `<img id="n${i}">` })),
        { target: ['iframe', '#inner'], html: '<img id="inner">' },
      ])],
      markedNodes: 48,
      markedText: 'Marked 48 of 61 violating nodes.',
      unmarkedText: 'Not marked: 10 over the 50-element annotation limit, 2 hidden, zero-size or off-canvas, 1 inside an iframe.',
    },
    {
      name: 'does not count a hidden shared element as marked for any of its rules',
      violations: [
        makeViolation('image-alt', [{ target: ['#hidden'], html: '<img id="hidden">' }]),
        makeViolation('color-contrast', [{ target: ['#hidden'], html: '<img id="hidden">' }]),
      ],
      markedNodes: 0,
      markedText: 'Marked 0 of 2 violating nodes.',
      unmarkedText: 'Not marked: 0 over the 50-element annotation limit, 2 hidden, zero-size or off-canvas, 0 inside an iframe.',
    },
  ])('$name', async ({ violations, markedNodes, markedText, unmarkedText }) => {
    const harness = scanHarness({ violations, markedNodes });
    await scanPageTool.handle(harness.context as any, scanParams(), harness.response as any);
    expect(harness.results()).toContain(markedText);
    expect(harness.results()).toContain(unmarkedText);
  });

  it('groups all applicable rule labels for the first fifty distinct reachable targets, including shadow descendants', async () => {
    const target = (i: number) => i % 3 ? ['#n' + i] : [['my-card', '#n' + i]];
    const extra = fc.array(fc.integer({ min: 0, max: 67 }), { minLength: 1, maxLength: 12 });
    await fc.assert(fc.asyncProperty(fc.integer({ min: 45, max: 64 }), extra, async (count, again) => {
      const initial = Array.from({ length: count }, (_, i) => i);
      const repeated = [...new Set(again)];
      const plan = [initial, repeated];
      const ids = ['label', 'contrast'];
      const violations = plan.map((indices, rule) => makeViolation(
          ids[rule],
          (rule === 0 ? [indices[0], ...indices] : indices).map(i => ({ target: target(i), html: '<div id="n' + i + '">' })),
      ));
      const retained = [...new Set(plan.flat())].slice(0, 50);
      const marks = retained.map(i => ({
        path: target(i).flat(), labels: ids.filter((_, rule) => plan[rule].includes(i)),
      }));
      const total = count + repeated.length;
      const marked = marks.reduce((n, item) => n + item.labels.length, 0);
      const harness = scanHarness({ violations, markedNodes: marked });
      await scanPageTool.handle(harness.context as any, scanParams(), harness.response as any);
      expect(harness.draw().marks).toEqual(marks);
      expect(harness.results()).toContain('Marked ' + marked + ' of ' + total + ' violating nodes.');
      if (marked < total)
        expect(harness.results()).toContain(`Not marked: ${total - marked} over the 50-element annotation limit, 0 hidden, zero-size or off-canvas, 0 inside an iframe.`);
    }), { numRuns: 24, examples: [[52, [0, 51, 50]]] });
  });
});

describe('browser_drop', () => {
  async function dropHarness(allowedUploadDirs?: string[]) {
    const drop = vi.fn().mockResolvedValue(undefined);
    const locator = { drop, normalize: async () => ({ toString: () => `getByTestId('zone')` }) };
    const tab = {
      context: { config: await resolveConfig({ browser: { allowedUploadDirs } }) },
      modalStates: vi.fn().mockReturnValue([]),
      modalStatesMarkdown: vi.fn().mockReturnValue([]),
      refLocator: vi.fn().mockResolvedValue(locator),
      waitForCompletion: vi.fn(async (callback: () => Promise<void>) => await callback()),
    };
    return { drop, tab, response: dropResponse(), context: { currentTabOrDie: () => tab } };
  }

  it('drops files or clipboard data and settles via waitForCompletion', async () => {
    const filesHarness = await dropHarness();
    await dropTool.handle(filesHarness.context as any, { element: 'Dropzone', ref: 'e1', paths: ['/tmp/a.txt'] }, filesHarness.response as any);
    expect(filesHarness.tab.refLocator).toHaveBeenCalledWith(expect.objectContaining({ ref: 'e1', element: 'Dropzone' }));
    expect(filesHarness.drop).toHaveBeenCalledWith({ files: ['/tmp/a.txt'] });
    expect(filesHarness.response.setIncludeSnapshot).toHaveBeenCalled();
    expect(filesHarness.response.addCode).toHaveBeenCalledWith(`await page.getByTestId('zone').drop({"files":["/tmp/a.txt"]});`);
    expect(filesHarness.tab.waitForCompletion).toHaveBeenCalledTimes(1);

    const dataHarness = await dropHarness([]);
    await dropTool.handle(dataHarness.context as any, { element: 'Dropzone', ref: 'e1', data: { 'text/plain': 'hello' } }, dataHarness.response as any);
    expect(dataHarness.drop).toHaveBeenCalledWith({ data: { 'text/plain': 'hello' } });
  });

  it('enforces upload directories before resolving the drop target', async () => {
    const dir = await makeTempDir('mcp-drop-');
    const outside = path.join(dir, 'outside.txt');
    const allowed = path.join(dir, 'allowed');
    await fs.promises.mkdir(allowed);
    await fs.promises.writeFile(outside, 'private');
    for (const dirs of [[], [allowed]]) {
      const harness = await dropHarness(dirs);
      await expect(dropTool.handle(harness.context as any, {
        element: 'Dropzone', ref: 'e1', paths: [outside], data: { 'text/plain': 'hello' },
      }, harness.response as any)).rejects.toThrow(/outside the allowed upload directories/);
      expect(harness.tab.refLocator).not.toHaveBeenCalled();
      expect(harness.drop).not.toHaveBeenCalled();
    }
  });

  it('drops checked file bytes while keeping paths in the replay code', async () => {
    const dir = await makeTempDir('mcp-drop-');
    const file = path.join(dir, 'note.txt');
    await fs.promises.writeFile(file, 'hello');
    const harness = await dropHarness([dir]);
    await dropTool.handle(harness.context as any, {
      element: 'Dropzone', ref: 'e1', paths: [file], data: { 'text/plain': 'hello' },
    }, harness.response as any);
    expect(harness.drop).toHaveBeenCalledWith({
      files: [{ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') }],
      data: { 'text/plain': 'hello' },
    });
    expect(harness.response.addCode).toHaveBeenCalledWith(
        `await page.getByTestId('zone').drop(${JSON.stringify({ files: [file], data: { 'text/plain': 'hello' } })});`);
  });

  it('rejects empty payloads at the schema and refuses drops during modal states', async () => {
    const schema = dropTool.schema.inputSchema;
    for (const params of [{}, { paths: [] }, { data: {} }, { paths: [], data: {} }]) {
      const parsed = schema.safeParse({ element: 'Dropzone', ref: 'e1', ...params });
      expect(parsed.success).toBe(false);
      expect(parsed.error!.issues.some(i => i.message.includes('Provide "paths", "data" or both'))).toBe(true);
    }
    expect(schema.safeParse({ element: 'Dropzone', ref: 'e1', paths: ['/tmp/a.txt'] }).success).toBe(true);
    expect(schema.safeParse({ element: 'Dropzone', ref: 'e1', data: { 'text/plain': 'x' } }).success).toBe(true);

    const harness = await dropHarness();
    harness.tab.modalStates = vi.fn().mockReturnValue([{ type: 'dialog', description: 'alert' }]);
    harness.tab.modalStatesMarkdown.mockReturnValue(['- alert']);
    await dropTool.handle(harness.context as any, { element: 'Dropzone', ref: 'e1', data: { 'text/plain': 'hi' } }, harness.response as any);
    expect(harness.drop).not.toHaveBeenCalled();
    expect(harness.response.addError).toHaveBeenCalledWith(expect.stringContaining('does not handle the modal state'));
  });
});

describe.skipIf(!hasChromium)('Snapshot Tools in a real browser', () => {
  const browser = useChromiumBrowser();
  afterEach(() => vi.restoreAllMocks());

  it('includes searchbox values in snapshots and browser_find', async () => {
    const page = await browser.newPage();
    const tabContext = { config: { timeouts: {} }, currentTabOrDie: () => tab } as Context;
    const tab = new Tab(tabContext, page, () => {});
    try {
      await page.setContent(`
        <button aria-labelledby="text-label"></button>
        <div id="text-label" hidden><input type="text" value="Query"></div>
        <button aria-labelledby="search-label"></button>
        <div id="search-label" hidden><input type="search" value="Query"></div>
        <label for="flash">Flash the screen <input type="search" value="5"> times.</label>
        <input type="checkbox" id="flash">
      `);
      const snapshot = await tab.captureSnapshot();
      expect(snapshot.ariaSnapshot.match(/button "Query"/g)).toHaveLength(2);
      expect(snapshot.ariaSnapshot).toContain('checkbox "Flash the screen 5 times."');

      const response = new Response(tabContext, 'browser_find', { text: 'Flash the screen 5 times.' });
      await findTool.handle(tabContext, { text: 'Flash the screen 5 times.' }, response);
      expect(response.result()).toContain('Found 1 match for "Flash the screen 5 times.":');
    } finally {
      tab.dispose();
    }
  });

  it('scans the current dialog and validation states without navigating or losing form input', async () => {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html>
      <html lang="en"><title>Dynamic state fixture</title><body><main>
        <h1>Contact form</h1>
        <button onclick="document.querySelector('dialog').showModal()">Open dialog</button>
        <dialog aria-label="Contact options"><button id="dialog-close" onclick="this.closest('dialog').close()"></button></dialog>
        <form novalidate onsubmit="event.preventDefault(); document.querySelector('#validation-error').hidden = this.checkValidity()">
          <input id="email" type="email" required aria-label="Email address">
          <p id="validation-error" role="alert" hidden style="color:#aaa;background:#fff">Enter a valid email address.</p>
          <button>Send</button>
        </form>
      </main></body></html>`);
    const email = page.locator('#email');
    await email.fill('invalid-address');
    let navigations = 0;
    page.on('framenavigated', () => ++navigations);
    const context = { currentTabOrDie: () => ({ page }) } as Context;
    const params = scanPageTool.schema.inputSchema.parse({ withRules: ['button-name', 'color-contrast'] });
    const scan = async () => {
      const response = new Response(context, 'scan_page', params);
      await scanPageTool.handle(context, params, response);
      expect(response.isError()).not.toBe(true);
      return response.result();
    };

    const initial = await scan();
    expect(initial).toContain('Violations: 0, Incomplete: 0');
    expect(initial).toMatch(/Passes: [1-9]\d*/);
    expect(await page.locator('dialog').isVisible()).toBe(false);

    await page.getByRole('button', { name: 'Open dialog' }).click();
    const dialog = await scan();
    expect(dialog).toContain('Violations: 1, Incomplete: 0');
    expect(dialog).toContain('Violation rule: button-name');
    expect(dialog).toContain('"#dialog-close"');
    expect(await page.locator('dialog').isVisible()).toBe(true);
    expect(await email.inputValue()).toBe('invalid-address');

    await page.locator('#dialog-close').click();
    await page.getByRole('button', { name: 'Send' }).click();
    const invalid = await scan();
    expect(invalid).toContain('Violations: 1, Incomplete: 0');
    expect(invalid).toContain('Violation rule: color-contrast');
    expect(invalid).toContain('"#validation-error"');
    expect(await email.inputValue()).toBe('invalid-address');

    await email.fill('person@example.com');
    await page.getByRole('button', { name: 'Send' }).click();
    expect(await scan()).toContain('Violations: 0, Incomplete: 0');
    expect(await page.locator('#validation-error').isVisible()).toBe(false);
    expect(await email.inputValue()).toBe('person@example.com');
    expect(navigations).toBe(0);
  });

  describe('scan_page annotated screenshots', () => {
    const defaultViolations = [makeViolation('image-alt', [{ target: ['#one'], html: '<div id="one">' }])];

    async function annotate(html: string, violations: any[] = defaultViolations, viewport = { width: 800, height: 400 }) {
      const outputDir = await makeTempDir('mcp-a11y-annotate-');
      const context = await browser.get().newContext({ viewport });
      try {
        const page = await context.newPage();
        await page.setContent(html);
        vi.spyOn(axe, 'runAxeScan').mockResolvedValue(createAxeResult('https://example.com/', violations));
        const screenshot = page.screenshot.bind(page);
        let drawn: any;
        vi.spyOn(page, 'screenshot').mockImplementation(async (options: any) => {
          drawn = await page.evaluate(() => {
            const layer = document.querySelector('[id^="mcp-a11y-annotation-layer-"]')!;
            const rect = (el: Element) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; };
            const children = [...layer.shadowRoot!.children];
            const style = getComputedStyle(layer);
            return {
              inTopLayer: layer.matches(':popover-open'),
              visible: style.display !== 'none' && style.visibility === 'visible' && style.opacity === '1',
              animations: document.getAnimations().map(a => a.playState),
              pendingPauseAtMeasurement: document.querySelector('#one')?.hasAttribute('data-pending-pause'),
              target: document.querySelector('#one') && rect(document.querySelector('#one')!),
              boxes: children.flatMap((box, i) => i % 2 === 0 ? [{ label: children[i + 1].textContent, rect: rect(box), labelRect: rect(children[i + 1]) }] : []),
            };
          });
          return screenshot(options);
        });
        const response = { addResult: vi.fn(), addError: vi.fn(), formatFilePath: (file: string) => file, addFileResourceLink: vi.fn(), deleteFileOnError: vi.fn() };
        const tab = { page, context: { outputFile: async (name: string) => path.join(outputDir, name) }, saveFullPageScreenshot: Tab.prototype.saveFullPageScreenshot };
        const bodyBefore = await page.evaluate(() => document.body.innerHTML);
        await scanPageTool.handle({ currentTabOrDie: () => tab } as any, scanParams(), response as any);
        const bodyAfter = await page.evaluate(() => document.body.innerHTML);
        const targetRect = await page.evaluate(() => { const b = document.querySelector('#one')?.getBoundingClientRect(); return b && [b.x, b.y, b.width, b.height]; });
        const animationsAfter = await page.evaluate(() => document.getAnimations().map(a => a.playState));
        return { results: response.addResult.mock.calls.map(c => c[0]).join('\n'), bodyBefore, bodyAfter, drawn, targetRect, animationsAfter };
      } finally {
        await context.close();
      }
    }

    it.each([
      {
        name: 'leaves the page byte-identical even when using the layer id',
        html: '<div id="mcp-a11y-annotation-layer">page owned</div><img id="one" style="width:50px;height:50px">',
        check: ({ bodyBefore, bodyAfter, results }: Awaited<ReturnType<typeof annotate>>) => {
          expect(bodyAfter).toBe(bodyBefore);
          expect(bodyAfter).toContain('page owned');
          expect(results).toContain('Marked 1 of 1 violating nodes.');
        },
      },
      {
        name: 'places the marker on the target under CSS zoom',
        html: '<style>:root{zoom:200%}body{margin:0}#one{position:absolute;left:20px;top:30px;width:100px;height:40px}</style><div id="one"></div>',
        viewport: { width: 800, height: 600 },
        check: ({ drawn, targetRect }: Awaited<ReturnType<typeof annotate>>) => expect(drawn.boxes[0].rect).toEqual(targetRect),
      },
      {
        name: 'draws above an open modal dialog',
        html: '<dialog id="d"><img id="one" style="width:80px;height:80px"></dialog><script>document.getElementById("d").showModal()</script>',
        check: ({ drawn, results }: Awaited<ReturnType<typeof annotate>>) => {
          expect(drawn.inTopLayer).toBe(true);
          expect(results).toContain('Marked 1 of 1 violating nodes.');
        },
      },
      {
        name: 'marks an element inside an open shadow root with all of its rules',
        html: `<my-card></my-card><script>class MyCard extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<img id="shadow-img" style="width:60px;height:60px">'; } } customElements.define('my-card', MyCard);</script>`,
        violations: [
          makeViolation('image-alt', [{ target: [['my-card', '#shadow-img']], html: '<img>' }]),
          makeViolation('color-contrast', [{ target: [['my-card', '#shadow-img']], html: '<img>' }]),
        ],
        check: ({ drawn, results }: Awaited<ReturnType<typeof annotate>>) => {
          expect(drawn.boxes).toHaveLength(1);
          expect(drawn.boxes[0]).toMatchObject({ label: 'image-alt, color-contrast', rect: [8, 8, 60, 60] });
          expect(results).toContain('Marked 2 of 2 violating nodes.');
        },
      },
      {
        name: 'stays visible against page CSS that would hide the overlay',
        html: '<style>body{margin:0}div{display:none!important}[popover]{opacity:0}*{visibility:hidden!important;font-size:40px!important}#one{display:block!important;visibility:visible!important;width:80px;height:80px}</style><div id="one"></div>',
        check: ({ drawn, results }: Awaited<ReturnType<typeof annotate>>) => {
          expect(drawn.visible).toBe(true);
          expect(drawn.boxes[0].rect).toEqual(drawn.target);
          expect(drawn.boxes[0].labelRect[3]).toBeLessThan(20);
          expect(results).toContain('Marked 1 of 1 violating nodes.');
        },
      },
      {
        name: 'does not count an element parked outside the captured page',
        html: '<style>#one{position:absolute;left:-9999px;top:0;width:80px;height:80px}</style><div id="one"></div>',
        check: ({ drawn, results }: Awaited<ReturnType<typeof annotate>>) => {
          expect(drawn.boxes).toEqual([]);
          expect(results).toContain('Marked 0 of 1 violating nodes.');
          expect(results).toContain('1 hidden, zero-size or off-canvas');
        },
      },
      {
        name: 'keeps the whole rule label readable on a tiny element',
        html: '<style>#one{width:12px;height:12px}</style><div id="one"></div>',
        check: ({ drawn }: Awaited<ReturnType<typeof annotate>>) => {
          expect(drawn.boxes[0].rect[2]).toBe(12);
          expect(drawn.boxes[0].labelRect[2]).toBeGreaterThan(40);
        },
      },
      {
        name: 'reports an unresolvable selector as hidden rather than marked',
        html: '<div id="one"></div>',
        violations: [makeViolation('image-alt', [{ target: [['my-card', '#gone']], html: '<img>' }])],
        check: ({ results }: Awaited<ReturnType<typeof annotate>>) => {
          expect(results).toContain('Marked 0 of 1 violating nodes.');
          expect(results).toContain('1 hidden, zero-size or off-canvas');
        },
      },
    ])('$name', async ({ html, violations, viewport, check }) => {
      check(await annotate(html, violations, viewport));
    });

    it('freezes animations before measuring moving targets and resumes them after the annotated capture', async () => {
      const { drawn, animationsAfter, results } = await annotate(
          `<style>body{margin:0}@keyframes slide{from{left:0}to{left:700px}}#one{position:absolute;top:100px;width:80px;height:80px;animation:slide 1s linear infinite}</style><div id="one"></div>
          <script>
            const target = document.getElementById('one');
            const getRect = target.getBoundingClientRect.bind(target);
            target.getBoundingClientRect = () => {
              if (target.getAnimations().some(a => a.playState === 'paused' && a.pending))
                target.setAttribute('data-pending-pause', 'true');
              return getRect();
            };
          </script>`,
      );
      expect(drawn.animations).toEqual(['paused']);
      expect(drawn.pendingPauseAtMeasurement).toBe(false);
      expect(drawn.boxes[0].rect).toEqual(drawn.target);
      expect(animationsAfter).toEqual(['running']);
      expect(results).toContain('Marked 1 of 1 violating nodes.');
    });
  });

  describe('browser_drop', () => {
    const dropzone = `
      <div id="zone" style="width:200px;height:100px">drop here</div>
      <script>
        window.dropped = null;
        const zone = document.getElementById('zone');
        zone.addEventListener('dragover', event => event.preventDefault());
        zone.addEventListener('drop', event => {
          event.preventDefault();
          window.dropped = {
            text: event.dataTransfer.getData('text/plain'),
            uri: event.dataTransfer.getData('text/uri-list'),
            files: [...event.dataTransfer.files].map(f => ({ name: f.name, type: f.type })),
          };
        });
      </script>`;

    async function runDrop(html: string, params: Record<string, unknown>, allowedUploadDirs?: string[]) {
      const page = await browser.newPage();
      await page.setContent(html);
      const tab = {
        context: { config: await resolveConfig({ browser: { allowedUploadDirs } }) },
        modalStates: () => [],
        refLocator: async () => page.locator('#zone'),
        waitForCompletion: async (callback: () => Promise<void>) => await callback(),
      };
      const response = dropResponse();
      await dropTool.handle({ currentTabOrDie: () => tab } as any, { element: 'Dropzone', ref: 'e1', ...params }, response as any);
      return { dropped: await page.evaluate(() => (window as any).dropped), code: response.addCode.mock.calls.map(c => c[0]).join('\n') };
    }

    it('drops clipboard-like data onto a real drop zone and rejects targets that refuse drops', async () => {
      const { dropped, code } = await runDrop(dropzone, { data: { 'text/plain': 'hello world', 'text/uri-list': 'https://example.com' } });
      expect(dropped).toMatchObject({ text: 'hello world', uri: 'https://example.com' });
      expect(code).toContain('.drop(');
      await expect(runDrop('<div id="zone" style="width:200px;height:100px">no drops</div>', { data: { 'text/plain': 'hello' } }))
          .rejects.toThrow(/did not call preventDefault/);
    });

    it.each([false, true])('drops a real file onto a real drop zone with restrictions %s', async restricted => {
      const scratchDir = await makeTempDir('mcp-a11y-drop-');
      const filePath = path.join(scratchDir, 'note.txt');
      await fs.promises.writeFile(filePath, 'hello');
      const { dropped } = await runDrop(dropzone, { paths: [filePath] }, restricted ? [scratchDir] : undefined);
      expect(dropped.files).toEqual([{ name: 'note.txt', type: 'text/plain' }]);
    });
  });
});
