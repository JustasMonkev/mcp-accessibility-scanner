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

// Shared mock browser context for the Context unit tests (context*.test.ts).

import { EventEmitter } from 'events';
import { vi } from 'vitest';
import { resolveConfig } from '../../src/config.js';
import type { BrowserContextFactory } from '../../src/browser/browserContextFactory.js';

// Like Playwright, a newly opened page is announced through the context's
// 'page' event before newPage() resolves; that event is what registers its tab.
export function createMockPage() {
  const page = new EventEmitter() as any;
  page.setDefaultNavigationTimeout = vi.fn();
  page.setDefaultTimeout = vi.fn();
  page.url = () => 'about:blank';
  return page;
}

export function newPageRegisteringTab(browserContext: EventEmitter) {
  return vi.fn(async () => {
    const page = createMockPage();
    browserContext.emit('page', page);
    return page;
  });
}

// A fresh default config, a mock browser context whose newPage() registers a
// tab, and a factory that hands that context out.
export async function createMockBrowserContext() {
  const defaultConfig = await resolveConfig({});
  const mockBrowserContext: any = new EventEmitter();
  mockBrowserContext.newPage = newPageRegisteringTab(mockBrowserContext);
  mockBrowserContext.pages = vi.fn().mockReturnValue([]);
  mockBrowserContext.route = vi.fn().mockResolvedValue(undefined);
  mockBrowserContext._stopRecording = vi.fn().mockResolvedValue(undefined);
  mockBrowserContext.tracing = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };

  const mockBrowserContextFactory: BrowserContextFactory = {
    createContext: vi.fn().mockResolvedValue({
      browserContext: mockBrowserContext,
      close: vi.fn().mockResolvedValue(undefined),
    }),
  };
  return { defaultConfig, mockBrowserContext, mockBrowserContextFactory };
}
