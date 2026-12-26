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

import { EventEmitter } from 'events';
import { vi } from 'vitest';
import { Context } from '@/browser/context';
import { resolveConfig } from '@/config';
import type { BrowserContextFactory } from '@/browser/browserContextFactory';

// Like Playwright, a newly opened page is announced through the context's
// 'page' event before newPage() resolves; that event is what registers its tab.
export function createMockPage() {
  const page = new EventEmitter() as any;
  page.setDefaultNavigationTimeout = vi.fn();
  page.setDefaultTimeout = vi.fn();
  page.bringToFront = vi.fn().mockResolvedValue(undefined);
  page.url = () => 'about:blank';
  return page;
}

export function mockContextHandle() {
  const browserContext: any = new EventEmitter();
  browserContext.newPage = vi.fn(async () => {
    const page = createMockPage();
    browserContext.emit('page', page);
    return page;
  });
  browserContext.pages = vi.fn().mockReturnValue([]);
  browserContext.route = vi.fn().mockResolvedValue(undefined);
  browserContext._stopRecording = vi.fn().mockResolvedValue(undefined);
  browserContext.tracing = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };

  return browserContext;
}

export async function createMockBrowserContext() {
  const defaultConfig = await resolveConfig({});
  const mockBrowserContext = mockContextHandle();
  const mockBrowserContextFactory: BrowserContextFactory = {
    createContext: vi.fn().mockResolvedValue({
      browserContext: mockBrowserContext,
      close: vi.fn().mockResolvedValue(undefined),
    }),
  };
  const openContext = (options: Partial<Context['options']> = {}) => new Context({
    tools: [],
    config: defaultConfig,
    browserContextFactory: mockBrowserContextFactory,
    sessionLog: undefined,
    clientInfo: {},
    ...options,
  });
  return { defaultConfig, mockBrowserContext, mockBrowserContextFactory, openContext };
}
