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
import { describe, it, expect, vi, beforeEach } from 'vitest';
import screenshotTools from '../src/tools/screenshot.js';
import { Response } from '../src/response.js';
import type { Context } from '../src/context.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { outputFile, resolveConfig } from '../src/config.js';

describe('Screenshot Tools', () => {
  const screenshotTool = screenshotTools.find(t => t.schema.name === 'browser_take_screenshot')!;

  let mockContext: Context;
  let mockTab: any;
  let mockPage: any;
  let response: Response;

  beforeEach(() => {
    mockPage = {
      url: () => 'https://example.com',
      screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-image')),
    };

    mockTab = {
      page: mockPage,
      context: { outputFile: vi.fn().mockResolvedValue('/out/page.png') },
      modalStates: () => [],
    };

    mockContext = {
      config: {},
      currentTabOrDie: () => mockTab,
    } as any;

    response = new Response(mockContext, 'browser_take_screenshot', {});
  });

  it('should be marked read-only', () => {
    expect(screenshotTool.schema.type).toBe('readOnly');
  });

  it('should point vision users to coordinate-based mouse tools', () => {
    const description = screenshotTool.schema.description;
    expect(description).toContain('Use browser_snapshot for actions by default');
    expect(description).toContain('vision capability');
    expect(description).toContain('coordinate-based mouse tools');
    expect(description).not.toContain("You can't perform actions based on the screenshot");
  });

  it('should reject an invalid scale value', () => {
    expect(() => screenshotTool.schema.inputSchema.parse({ scale: 'retina' })).toThrow();
  });

  it('should default the screenshot to css scale', async () => {
    const params = screenshotTool.schema.inputSchema.parse({});
    expect(params.scale).toBe('css');
    await screenshotTool.handle(mockContext, params, response);

    expect(mockPage.screenshot).toHaveBeenCalledWith(expect.objectContaining({ scale: 'css' }));
  });

  it('should pass device scale through to page.screenshot', async () => {
    const params = screenshotTool.schema.inputSchema.parse({ scale: 'device' });
    await screenshotTool.handle(mockContext, params, response);

    expect(mockPage.screenshot).toHaveBeenCalledWith(expect.objectContaining({ scale: 'device' }));
  });

  it('publishes only nonempty captures and cleans failed artifacts without touching unrelated files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-property-captures-'));
    const sentinel = path.join(dir, 'keep');
    try {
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
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reserves a caller-supplied filename without clobbering it', async () => {
    const deleteFileOnError = vi.spyOn(response, 'deleteFileOnError');
    const params = screenshotTool.schema.inputSchema.parse({ filename: 'shot.png' });
    await screenshotTool.handle(mockContext, params, response);

    expect(mockTab.context.outputFile).toHaveBeenCalledWith('shot.png', true);
    expect(deleteFileOnError).toHaveBeenCalledWith('/out/page.png');
  });

  it('should default the image format to png', () => {
    const params = screenshotTool.schema.inputSchema.parse({});
    expect(params.type).toBe('png');
  });

  it('should reject an unsupported image format', () => {
    expect(() => screenshotTool.schema.inputSchema.parse({ type: 'gif' })).toThrow();
  });

  it('should pass the webp type and a lossy quality through to page.screenshot', async () => {
    const params = screenshotTool.schema.inputSchema.parse({ type: 'webp' });
    await screenshotTool.handle(mockContext, params, response);

    expect(mockPage.screenshot).toHaveBeenCalledWith(expect.objectContaining({ type: 'webp', quality: 90 }));
  });

  it('should return the webp screenshot with an image/webp content type', async () => {
    const params = screenshotTool.schema.inputSchema.parse({ type: 'webp' });
    await screenshotTool.handle(mockContext, params, response);

    expect(response.images()).toEqual([{ contentType: 'image/webp', data: Buffer.from('fake-image') }]);
  });

  it.each(['css', 'device'])('rejects empty WebP captures at %s scale and removes failed files', async scale => {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-screenshot-'));
    const config = await resolveConfig({ outputDir });
    mockTab.context.outputFile = (name: string, exclusive: boolean) => outputFile(config, name, exclusive);
    const emptyCapture = vi.fn(async (options: { path: string }) => {
      await fs.writeFile(options.path, '');
      return Buffer.alloc(0);
    });
    mockPage.screenshot = emptyCapture;
    mockTab.refLocator = vi.fn().mockResolvedValue({ screenshot: emptyCapture, toString: () => "locator('div')" });
    try {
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
    } finally {
      await fs.rm(outputDir, { recursive: true, force: true });
    }
  });

  it('removes a partial auto-named screenshot when Playwright throws', async () => {
    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-screenshot-'));
    const fileName = path.join(outputDir, 'partial.png');
    mockTab.context.outputFile.mockResolvedValue(fileName);
    mockPage.screenshot.mockImplementation(async () => {
      await fs.writeFile(fileName, 'partial');
      throw new Error('capture failed');
    });
    try {
      await expect(screenshotTool.handle(mockContext, screenshotTool.schema.inputSchema.parse({}), response)).rejects.toThrow('capture failed');
      await response.cleanupFilesOnError();
      expect(await fs.readdir(outputDir)).toEqual([]);
    } finally {
      await fs.rm(outputDir, { recursive: true, force: true });
    }
  });
});
