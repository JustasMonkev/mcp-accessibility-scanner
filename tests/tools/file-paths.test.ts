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

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { Config } from '../../config.js';
import type { Context } from '../../src/browser/context.js';
import type { ModalState } from '../../src/browser/tab.js';
import type { Tool } from '../../src/tools/tool.js';
import { outputFile, resolveConfig } from '../../src/config.js';
import { Response } from '../../src/response.js';
import screenshotTools from '../../src/tools/page/screenshot.js';
import pdfTools from '../../src/tools/page/pdf.js';
import { quote } from '../../src/utils/codegen.js';
import { writeJsonReport } from '../../src/tools/audits/report.js';

function outputContext(config: Context['config'], page: Page) {
  const owner: Pick<Context, 'outputFile'> = { outputFile: (name, exclusive) => outputFile(config, name, exclusive) };
  const tab = { page, context: owner, modalStates: (): ModalState[] => [] };
  // SAFETY: these tools use only the page and outputFile; serialization drains the empty download error queue.
  return { config, currentTabOrDie: () => tab, takeDownloadErrors: (): string[] => [] } as Context;
}

describe('output path rendering with real files', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, chromiumSandbox: false });
  });
  afterAll(async () => { await browser?.close(); });

  it('writes a PDF to a distinct generated filename for each call', async () => {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-pdf-output-'));
    const page = await browser.newPage();
    try {
      const config = await resolveConfig({ outputDir, filePaths: 'absolute' });
      const context = outputContext(config, page);
      const tool = pdfTools[0];
      await page.setContent('<h1>PDF output</h1>');

      const results: string[] = [];
      for (let call = 0; call < 2; call++) {
        const response = new Response(context, tool.schema.name, {});
        await tool.handle(context, tool.schema.inputSchema.parse({}), response);
        results.push(response.result());
      }

      const files = await fs.readdir(outputDir);
      expect(files).toHaveLength(2);
      expect(results.toSorted()).toEqual(files.toSorted().map(file => `Saved page as ${path.join(outputDir, file)}`));
      for (const file of files) {
        expect(file).toMatch(/^page-.*-[a-f0-9]{8}\.pdf$/);
        const content = await fs.readFile(path.join(outputDir, file));
        expect(content.subarray(0, 5).toString()).toBe('%PDF-');
      }
    } finally {
      await page.close();
      await fs.rm(outputDir, { recursive: true, force: true });
    }
  });

  for (const filePaths of [undefined, 'relative', 'absolute'] satisfies Config['filePaths'][]) {
    it.each(['relative output directory', 'default temp directory'])('%s with policy ' + filePaths, async directory => {
      const configuredDir = directory === 'relative output directory'
        ? await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-path #render-')) : undefined;
      const config = await resolveConfig({
        filePaths,
        outputDir: configuredDir ? path.relative(process.cwd(), configuredDir) : undefined,
      });
      const page = await browser.newPage();
      const context = outputContext(config, page);
      const reportPath = await outputFile(config, 'report #1.json');
      const display = (file: string) => filePaths === 'absolute' ? path.resolve(file)
        : filePaths === 'relative' ? path.relative(process.cwd(), path.resolve(file)) : file;
      try {
        await page.setContent('<h1>Path rendering</h1>');
        async function checkOutput<Input extends Tool['schema']['inputSchema']>(tool: Tool<Input>, filename: string) {
          const response = new Response(context, tool.schema.name, {});
          await tool.handle(context, tool.schema.inputSchema.parse({ filename }), response);
          const file = path.join(path.dirname(reportPath), filename);
          expect(response.result()).toBe(tool.schema.name === 'browser_take_screenshot'
            ? `Took the viewport screenshot and saved it as ${display(file)}` : `Saved page as ${display(file)}`);
          expect(response.code()).toContain(`path: ${quote(display(file))}`);
          expect((await fs.stat(file)).size).toBeGreaterThan(0);
          const text = response.serialize().content.find(item => item.type === 'text');
          expect(text).toMatchObject({ type: 'text', text: expect.stringContaining(display(file)) });
        }
        await checkOutput(screenshotTools[0], 'shot.png');
        await checkOutput(pdfTools[0], 'page.pdf');
        const response = new Response(context, 'report', {});
        const report = { unchanged: 'report payload' };
        const resource = await writeJsonReport(response, reportPath, report, { name: 'report', title: 'Report', description: 'Test report' });
        expect(resource.path).toBe(display(reportPath));
        expect(resource.uri).toBe(pathToFileURL(reportPath).href);
        const specialPath = path.join(path.dirname(reportPath), 'space #.json');
        const specialUri = response.addFileResourceLink(specialPath).uri;
        expect(specialUri).toContain('space%20%23.json');
        expect(fileURLToPath(specialUri)).toBe(path.resolve(specialPath));
        expect(response.resourceLinks()[0].uri).toBe(resource.uri);
        expect(JSON.parse(await fs.readFile(reportPath, 'utf8'))).toEqual(report);
      } finally {
        await page.close();
        await fs.rm(path.dirname(path.resolve(reportPath)), { recursive: true, force: true });
      }
    });
  }
});
