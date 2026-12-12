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
import { makeTempDir } from '../../helpers/fixtures.js';
import { toolByName } from '../../helpers/tool.js';
import screenshotTools from '../../../src/tools/page/screenshot.js';
import { Response } from '../../../src/response.js';
import type { Context } from '../../../src/browser/context.js';
import { outputFile, resolveConfig } from '../../../src/config.js';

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
            await fs.unlink(saved);
          }
          expect(await fs.readFile(sentinel, 'utf8')).toBe('keep');
          expect(await fs.readdir(dir)).toEqual(['keep']);
        }), { numRuns: 20, examples: [['webp', true, true, new Uint8Array()]] });
  });

  it.each(['css', 'device'])('rejects empty WebP captures at %s scale and removes failed files', async scale => {
    const outputDir = await makeTempDir('mcp-screenshot-');
    const config = await resolveConfig({ outputDir });
    mockTab.context.outputFile = (name: string, exclusive: boolean) => outputFile(config, name, exclusive);
    const emptyCapture = vi.fn(async (options: { path: string }) => {
      await fs.writeFile(options.path, '');
      return Buffer.alloc(0);
    });
    mockPage.screenshot = emptyCapture;
    mockTab.refLocator = vi.fn().mockResolvedValue({ screenshot: emptyCapture, toString: () => "locator('div')" });
    for (const capture of [{}, { fullPage: true }, { element: 'Tall element', ref: 'e1' }]) {
      for (const filename of [undefined, 'capture.webp']) {
        response = new Response(mockContext, 'browser_take_screenshot', {});
        const params = screenshotTool.schema.inputSchema.parse({ type: 'webp', scale, filename, ...capture });
        await expect(screenshotTool.handle(mockContext, params, response)).rejects.toThrow('empty webp screenshot');
        expect(response.result()).not.toContain('Took the');
        expect(response.images()).toEqual([]);
        expect(await fs.readdir(outputDir)).toHaveLength(1);
        await response.cleanupFilesOnError();
        expect(await fs.readdir(outputDir)).toEqual([]);
      }
    }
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
