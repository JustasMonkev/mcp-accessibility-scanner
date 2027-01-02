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

import { z } from 'zod';
import { defineTabTool, resolveLocator, withElementRefPair } from '@/tools/tool';
import * as javascript from '@/utils/codegen';
import { safeIsoTimestampForFileName } from '@/utils/fileUtils';
import type { PageScreenshotOptions } from 'playwright-core';
import type { Tab } from '@/browser/tab';
import type { Response } from '@/response';

async function prepareCaptureFile(tab: Tab, response: Response, filename: string | undefined, ext: string) {
  const fileName = await tab.context.outputFile(filename ?? `page-${safeIsoTimestampForFileName()}.${ext}`, filename !== undefined);
  response.deleteFileOnError(fileName);
  return { fileName, displayPath: response.formatFilePath(fileName) };
}

export default [
  defineTabTool({
    capability: 'core',
    schema: {
      name: 'browser_take_screenshot', title: 'Take a screenshot', type: 'readOnly',
      description: 'Take a screenshot of the current page. Use browser_snapshot for actions by default. With the vision capability enabled, use screenshot coordinates with the coordinate-based mouse tools for elements not exposed in the accessibility snapshot. Without it, use browser_click with position to click a point on a map or canvas.',
      inputSchema: withElementRefPair(z.object({
        type: z.enum(['png', 'jpeg', 'webp']).default('png').describe('Image format for the screenshot. Default is png.'),
        scale: z.enum(['css', 'device']).default('css').describe(`Image resolution scale. 'css' produces a screenshot sized in CSS pixels (smaller, consistent across devices). 'device' produces a high-resolution screenshot using device pixels (larger, accounts for the device pixel ratio). Default is css.`),
        filename: z.string().optional().describe('File name to save the screenshot to. Existing files are never overwritten. Defaults to `page-{timestamp}-{token}.{png|jpeg|webp}` if not specified.'),
        element: z.string().optional().describe('Human-readable element description used to obtain permission to screenshot the element. If not provided, the screenshot will be taken of viewport. If element is provided, ref must be provided too.'),
        ref: z.string().optional().describe('Exact target element reference from the page snapshot. If not provided, the screenshot will be taken of viewport. If ref is provided, element must be provided too.'),
        fullPage: z.boolean().optional().describe('When true, takes a screenshot of the full scrollable page, instead of the currently visible viewport. The image is only saved to a file, not attached to the result. Cannot be used with element screenshots.'),
      })).refine(data => !(data.fullPage && (data.element || data.ref)), { message: 'fullPage cannot be used with element screenshots.', path: ['fullPage'] }),
    },
    handle: async (tab, params, response) => {
      const fileType = params.type;
      const { fileName, displayPath } = await prepareCaptureFile(tab, response, params.filename, fileType);
      const options: PageScreenshotOptions = { type: fileType, quality: fileType === 'png' ? undefined : 90, scale: params.scale, path: fileName };
      if (params.fullPage !== undefined && !params.ref)
        options.fullPage = params.fullPage;
      const defaultTarget = params.fullPage ? 'full page' : 'viewport';
      const screenshotTarget = params.ref ? params.element : defaultTarget;
      response.addCode(`// Screenshot ${screenshotTarget} and save it as ${displayPath}`.replace(/[\r\n\u2028\u2029]+/g, ' '));
      const resolved = params.ref ? await resolveLocator(tab, { element: params.element || '', ref: params.ref }) : undefined;
      response.addCode(`await ${resolved ? resolved.code : 'page'}.screenshot(${javascript.formatObject({ ...options, path: displayPath })});`);
      const buffer = resolved ? await resolved.locator.screenshot(options) : await tab.page.screenshot(options);
      if (!buffer.length)
        throw new Error(`The browser returned an empty ${fileType} screenshot. Try a smaller capture or explicitly request png or jpeg instead.`);
      response.addResult(`Took the ${screenshotTarget} screenshot and saved it as ${displayPath}`);
      if (params.fullPage)
        response.addResult('A full-page image is not attached. Open the file to look at it.');
      else
        response.addImage({ contentType: `image/${fileType}`, data: buffer });
    },
  }),
  defineTabTool({
    capability: 'pdf',
    schema: {
      name: 'browser_pdf_save', title: 'Save as PDF', description: 'Save page as PDF', type: 'readOnly',
      inputSchema: z.object({ filename: z.string().optional().describe('File name to save the pdf to. Existing files are never overwritten. Defaults to `page-{timestamp}-{token}.pdf` if not specified.') }),
    },
    handle: async (tab, params, response) => {
      const { fileName, displayPath } = await prepareCaptureFile(tab, response, params.filename, 'pdf');
      response.addCode(`await page.pdf(${javascript.formatObject({ path: displayPath })});`);
      await tab.page.pdf({ path: fileName });
      response.addResult(`Saved page as ${displayPath}`);
    },
  }),
];
