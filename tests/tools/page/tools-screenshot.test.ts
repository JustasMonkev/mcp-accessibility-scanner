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
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeTempDir } from '@tests/helpers/fixtures';
import { toolByName } from '@tests/helpers/tool';
import screenshotTools from '@/tools/page/screenshot';
import { Response } from '@/response';
import type { Context } from '@/browser/context';
import { outputFile, resolveConfig } from '@/config';

describe('Screenshot Tools', () => {
  const screenshotTool = toolByName(screenshotTools, 'browser_take_screenshot');
  let mockContext: Context;
  let mockTab: any;
  let mockPage: any;
  let response: Response;

  beforeEach(() => {
    mockPage = { url: () => 'https://example.com', screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-image')) };
    mockTab = { page: mockPage, context: { outputFile: vi.fn().mockResolvedValue('/out/page.png') }, modalStates: () => [] };
    mockContext = { config: {}, currentTabOrDie: () => mockTab } as any;
    response = new Response(mockContext, 'browser_take_screenshot', {});
  });

  it('validates schema defaults and rejects invalid scale/type values', () => {
    const defaults = screenshotTool.schema.inputSchema.parse({});
    expect(defaults.scale).toBe('css');
    expect(defaults.type).toBe('png');
    expect(() => screenshotTool.schema.inputSchema.parse({ scale: 'retina' })).toThrow();
    expect(() => screenshotTool.schema.inputSchema.parse({ type: 'gif' })).toThrow();
  });

  it.each([
    { name: 'default css scale', input: {}, expected: { scale: 'css' } },
    { name: 'device scale', input: { scale: 'device' }, expected: { scale: 'device' } },
    { name: 'webp lossy quality', input: { type: 'webp' }, expected: { type: 'webp', quality: 90 } },
  ])('forwards $name to page.screenshot', async ({ input, expected }) => {
    await screenshotTool.handle(mockContext, screenshotTool.schema.inputSchema.parse(input), response);
    expect(mockPage.screenshot).toHaveBeenCalledWith(expect.objectContaining(expected));
  });

  it('omits the page-only fullPage option from element captures and their replay code', async () => {
    const screenshot = vi.fn().mockResolvedValue(Buffer.from('fake-image'));
    mockTab.refLocator = vi.fn().mockResolvedValue({ screenshot, normalize: async () => "locator('button')" });
    await screenshotTool.prepare({ element: 'Save', ref: 'e1', fullPage: false }).run(mockContext, response);
    expect(screenshot.mock.calls[0][0]).not.toHaveProperty('fullPage');
    expect(response.code()).toContain(".locator('button').screenshot({");
    expect(response.code()).not.toContain('fullPage');
  });

  it('reserves a caller-supplied filename without clobbering it', async () => {
    const deleteFileOnError = vi.spyOn(response, 'deleteFileOnError');
    await screenshotTool.handle(mockContext, screenshotTool.schema.inputSchema.parse({ filename: 'shot.png' }), response);
    expect(mockTab.context.outputFile).toHaveBeenCalledWith('shot.png', true);
    expect(deleteFileOnError).toHaveBeenCalledWith('/out/page.png');
  });

  it('publishes only nonempty captures and cleans failed artifacts without touching unrelated files', async () => {
    const dir = await makeTempDir('mcp-property-captures-');
    const sentinel = path.join(dir, 'keep');
    await fs.writeFile(sentinel, 'keep');
    const config = await resolveConfig({ outputDir: dir });
    mockTab.context.outputFile = (name: string, exclusive: boolean) => outputFile(config, name, exclusive);
    await fc.assert(fc.asyncProperty(fc.constantFrom('png', 'jpeg', 'webp'), fc.boolean(), fc.boolean(), fc.uint8Array({ maxLength: 12 }),
        async (type, fullPage, named, bytes) => {
          let saved = '';
          mockPage.screenshot = async ({ path: file }: { path: string }) => {
            saved = file;
            await fs.writeFile(file, bytes);
            return Buffer.from(bytes);
          };
          const params = screenshotTool.schema.inputSchema.parse({ type, fullPage, filename: named ? 'capture.' + type : undefined });
          const fresh = new Response(mockContext, 'browser_take_screenshot', {});
          const capture = screenshotTool.handle(mockContext, params, fresh);
          if (!bytes.length) {
            await expect(capture).rejects.toThrow('empty ' + type);
            await fresh.cleanupFilesOnError();
            expect(fresh.images()).toEqual([]);
            expect(fresh.result()).toBe('');
          } else {
            await capture;
            expect(await fs.readFile(saved)).toEqual(Buffer.from(bytes));
            expect(fresh.images()).toEqual(fullPage ? [] : [{ contentType: 'image/' + type, data: Buffer.from(bytes) }]);
            expect(fresh.result().includes('not attached')).toBe(fullPage);
            await fs.unlink(saved);
          }
          expect(await fs.readFile(sentinel, 'utf8')).toBe('keep');
          expect(await fs.readdir(dir)).toEqual(['keep']);
        }), { numRuns: 20, examples: [['webp', true, true, new Uint8Array()]] });
  });

  it('rejects empty WebP captures and removes failed files', async () => {
    const scale = 'device';
    const outputDir = await makeTempDir('mcp-screenshot-');
    const config = await resolveConfig({ outputDir });
    mockTab.context.outputFile = (name: string, exclusive: boolean) => outputFile(config, name, exclusive);
    const emptyCapture = async (options: { path: string }) => {
      await fs.writeFile(options.path, '');
      return Buffer.alloc(0);
    };
    for (const capture of [{}, { fullPage: true }, { element: 'Tall element', ref: 'e1' }]) {
      for (const filename of [undefined, 'capture.webp']) {
        const pageCapture = vi.fn(emptyCapture);
        const elementCapture = vi.fn(emptyCapture);
        mockPage.screenshot = pageCapture;
        mockTab.refLocator = vi.fn().mockResolvedValue({ screenshot: elementCapture });
        response = new Response(mockContext, 'browser_take_screenshot', {});
        const params = screenshotTool.schema.inputSchema.parse({ type: 'webp', scale, filename, ...capture });
        await expect(screenshotTool.handle(mockContext, params, response)).rejects.toThrow('empty webp screenshot');
        if (capture.ref) {
          expect(mockTab.refLocator).toHaveBeenCalledExactlyOnceWith(capture);
          expect(elementCapture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scale }));
          expect(pageCapture).not.toHaveBeenCalled();
        } else {
          expect(mockTab.refLocator).not.toHaveBeenCalled();
          expect(pageCapture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scale, ...capture }));
        }
        expect(response.result()).not.toContain('Took the');
        expect(response.images()).toEqual([]);
        expect(await fs.readdir(outputDir)).toHaveLength(1);
        await response.cleanupFilesOnError();
        expect(await fs.readdir(outputDir)).toEqual([]);
      }
    }
  });

  it('keeps multiline descriptions and paths inside a single replay comment', async () => {
    const file = '/out/shot\nfile.png';
    const element = 'Save\r\nchanges\u2028button\u2029label';
    mockTab.context.outputFile.mockResolvedValue(file);
    mockTab.refLocator = vi.fn().mockResolvedValue({ screenshot: mockPage.screenshot, normalize: async () => "locator('button')" });
    await screenshotTool.prepare({ element, ref: 'e1' }).run(mockContext, response);
    expect(response.code().split('\n')[0]).toBe('// Screenshot Save changes button label and save it as /out/shot file.png');
    const screenshot = vi.fn();
    await new Function('page', `return (async () => {\n${response.code()}\n})();`)({ locator: () => ({ screenshot }) });
    expect(screenshot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: file }));
    expect(response.result()).toContain(element);
  });

  it.each([undefined, 'named.pdf'])('removes a partial PDF without reporting success for filename %s', async filename => {
    const outputDir = await makeTempDir();
    const config = await resolveConfig({ outputDir });
    mockTab.context.outputFile = (name: string, exclusive: boolean) => outputFile(config, name, exclusive);
    mockPage.pdf = async (options: { path: string }) => {
      await fs.writeFile(options.path, 'partial');
      throw new Error('PDF failed');
    };
    const tool = toolByName(screenshotTools, 'browser_pdf_save');
    const pdf = new Response(mockContext, tool.schema.name, {});
    await expect(tool.prepare({ filename }).run(mockContext, pdf)).rejects.toThrow('PDF failed');
    expect(pdf.result()).toBe('');
    await pdf.cleanupFilesOnError();
    expect(await fs.readdir(outputDir)).toEqual([]);
  });

  it('removes a partial auto-named screenshot when Playwright throws', async () => {
    const outputDir = await makeTempDir('mcp-screenshot-');
    const fileName = path.join(outputDir, 'partial.png');
    mockTab.context.outputFile.mockResolvedValue(fileName);
    mockPage.screenshot.mockImplementation(async () => {
      await fs.writeFile(fileName, 'partial');
      throw new Error('capture failed');
    });
    await expect(screenshotTool.handle(mockContext, screenshotTool.schema.inputSchema.parse({}), response)).rejects.toThrow('capture failed');
    await response.cleanupFilesOnError();
    expect(await fs.readdir(outputDir)).toEqual([]);
  });
});
