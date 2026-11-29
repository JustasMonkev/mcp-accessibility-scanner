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
import fs from 'fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { waitForCompletion, generateLocator, callOnPageNoTrace } from '../src/tools/utils.js';
import type { Tab } from '../src/tab.js';
import { EventEmitter } from 'events';

const hasBundledChromium = fs.existsSync(chromium.executablePath());
async function canLaunchBundledChromium(): Promise<boolean> {
  if (!hasBundledChromium)
    return false;

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: false,
    });
    return true;
  } catch {
    return false;
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

const canRunLocatorIntegration = await canLaunchBundledChromium();

describe('Tool Utils', () => {
  let mockTab: Tab;
  let mockPage: any;

  beforeEach(() => {
    mockPage = new EventEmitter();
    mockPage.url = () => 'https://example.com';
    mockPage.isClosed = vi.fn().mockReturnValue(false);
    mockPage.waitForLoadState = vi.fn().mockResolvedValue(undefined);
    mockPage.evaluate = vi.fn().mockResolvedValue(undefined);
    mockPage._wrapApiCall = vi.fn().mockImplementation(cb => cb());

    mockTab = {
      context: { config: { timeouts: { settle: 500 } } },
      page: mockPage,
      waitForLoadState: vi.fn().mockResolvedValue(undefined),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
    } as any;
  });

  describe('waitForCompletion', () => {
    it('should wait for callback to complete', async () => {
      const callback = vi.fn().mockResolvedValue('result');

      const result = await waitForCompletion(mockTab, callback);

      expect(callback).toHaveBeenCalled();
      expect(result).toBe('result');
    });

    it('should wait for pending requests to finish', async () => {
      const order: string[] = [];
      const callback = vi.fn().mockImplementation(() => {
        const request = { url: 'https://api.example.com' };
        mockPage.emit('request', request);
        setTimeout(() => {
          order.push('finished');
          mockPage.emit('requestfinished', request);
        }, 10);
        return Promise.resolve('result');
      });

      const result = await waitForCompletion(mockTab, callback);
      order.push('returned');

      expect(result).toBe('result');
      expect(order).toEqual(['finished', 'returned']);
    });

    it('should timeout after 10 seconds', async () => {
      vi.useFakeTimers();
      try {
        const callback = vi.fn().mockImplementation(() => {
          const request = { url: 'https://slow-api.example.com' };
          mockPage.emit('request', request);
          return Promise.resolve('result');
        });

        let settled = false;
        const promise = waitForCompletion(mockTab, callback).then(result => {
          settled = true;
          return result;
        });

        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        await expect(promise).resolves.toBe('result');
      } finally {
        vi.useRealTimers();
      }
    });

    it('should use the configured settle delay after a request', async () => {
      mockTab.context.config.timeouts.settle = 25;
      const callback = vi.fn().mockImplementation(() => {
        const request = { url: 'https://api.example.com' };
        mockPage.emit('request', request);
        mockPage.emit('requestfinished', request);
        return Promise.resolve('result');
      });

      await waitForCompletion(mockTab, callback);

      expect(mockTab.waitForTimeout).toHaveBeenCalledWith(25);
    });

    it('should preserve the settle delay for delayed DOM-only work', async () => {
      // A timer can update the DOM without a request or navigation signal.
      mockTab.context.config.timeouts.settle = 5;
      const callback = vi.fn().mockResolvedValue('result');

      await waitForCompletion(mockTab, callback);

      expect(mockTab.waitForTimeout).toHaveBeenCalledWith(5);
    });

    it('should not fail when the action closes its page before settling', async () => {
      mockTab.waitForTimeout = vi.fn().mockImplementation(async () => {
        mockPage.isClosed.mockReturnValue(true);
        throw new Error('page._wrapApiCall: Target page, context or browser has been closed');
      });

      await expect(waitForCompletion(mockTab, vi.fn().mockResolvedValue('result'))).resolves.toBe('result');
    });

    it('should not hide an unrelated settle error when the page also closes', async () => {
      mockTab.waitForTimeout = vi.fn().mockImplementation(async () => {
        mockPage.isClosed.mockReturnValue(true);
        throw new Error('Protocol failure');
      });

      await expect(waitForCompletion(mockTab, vi.fn().mockResolvedValue('result'))).rejects.toThrow('Protocol failure');
    });

    it('should settle for work the action scheduled rather than started', async () => {
      // A click handler whose fetch fires from a timer has issued no request by
      // the time its own promise resolves; the quiet window still catches it.
      mockTab.context.config.timeouts.settle = 25;
      const request = { url: 'https://api.example.com' };
      const callback = vi.fn().mockImplementation(() => {
        setTimeout(() => {
          mockPage.emit('request', request);
          mockPage.emit('requestfinished', request);
        }, 5);
        return Promise.resolve('result');
      });

      await waitForCompletion(mockTab, callback);

      expect(mockTab.waitForTimeout).toHaveBeenCalledWith(25);
    });

    it('should settle after a main-frame navigation', async () => {
      mockTab.context.config.timeouts.settle = 25;
      const callback = vi.fn().mockImplementation(() => {
        mockPage.emit('framenavigated', { parentFrame: () => null });
        return Promise.resolve('result');
      });

      await waitForCompletion(mockTab, callback);

      expect(mockTab.waitForTimeout).toHaveBeenCalledWith(25);
    });

    it('should settle after a sub-frame navigation that issued no request', async () => {
      // Swapping an iframe's srcdoc or pointing it at a data: URL replaces a
      // document without touching the network, so nothing else here marks it as
      // page work. Skipping the settle would capture the old frame while the
      // replacement is still initializing.
      mockTab.context.config.timeouts.settle = 25;
      const callback = vi.fn().mockImplementation(() => {
        mockPage.emit('framenavigated', { parentFrame: () => ({}) });
        return Promise.resolve('result');
      });

      await waitForCompletion(mockTab, callback);

      expect(mockTab.waitForTimeout).toHaveBeenCalledWith(25);
      // Still no top-level load state: a sub-frame navigation never produces one.
      expect(mockTab.waitForLoadState).not.toHaveBeenCalled();
    });

    it('should skip waitForTimeout when settle delay is zero while still awaiting in-flight requests', async () => {
      mockTab.context.config.timeouts.settle = 0;
      const order: string[] = [];
      const callback = vi.fn().mockImplementation(() => {
        const request = { url: 'https://api.example.com' };
        mockPage.emit('request', request);
        setTimeout(() => {
          order.push('finished');
          mockPage.emit('requestfinished', request);
        }, 10);
        return Promise.resolve('result');
      });

      const result = await waitForCompletion(mockTab, callback, 0);
      order.push('returned');

      expect(result).toBe('result');
      expect(order).toEqual(['finished', 'returned']);
      expect(mockTab.waitForTimeout).not.toHaveBeenCalled();
    });

    it.each([false, true])('awaits requests delivered after a zero-settle callback (earlier request already finished: %s)', async earlierRequest => {
      const order: string[] = [];
      const finished = Promise.withResolvers<void>();
      const result = await waitForCompletion(mockTab, async () => {
        if (earlierRequest) {
          const request = { url: 'https://api.example.com/early' };
          mockPage.emit('request', request);
          mockPage.emit('requestfinished', request);
        }
        setImmediate(() => {
          const request = { url: 'https://api.example.com/late' };
          mockPage.emit('request', request);
          setImmediate(() => {
            order.push('finished');
            mockPage.emit('requestfinished', request);
            finished.resolve();
          });
        });
        return 'result';
      }, 0);
      order.push('returned');
      await finished.promise;

      expect(result).toBe('result');
      expect(order).toEqual(['finished', 'returned']);
      expect(mockTab.waitForTimeout).not.toHaveBeenCalled();
    });
  });

  it('settles all finished and failed requests, cleans listeners and distinguishes child navigation from main-frame load', async () => {
    vi.useFakeTimers();
    try {
      await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }), fc.boolean(), fc.nat(60), async (failed, main, settle) => {
        const requests = failed.map(() => ({}));
        vi.mocked(mockTab.waitForLoadState).mockClear();
        const pending = waitForCompletion(mockTab, async () => {
          for (const request of requests)
            mockPage.emit('request', request);
          mockPage.emit('framenavigated', { parentFrame: () => main ? null : {} });
          return 12;
        }, settle);
        let complete = false;
        void pending.then(() => { complete = true; });
        if (!main) {
          await vi.advanceTimersByTimeAsync(5);
          expect(complete).toBe(false);
        }
        for (const [i, request] of requests.entries())
          mockPage.emit(failed[i] ? 'requestfailed' : 'requestfinished', request);
        await vi.advanceTimersByTimeAsync(100);
        expect(await pending).toBe(12);
        expect(mockTab.waitForLoadState).toHaveBeenCalledTimes(main ? 1 : 0);
        for (const event of ['framenavigated', 'request', 'requestfinished', 'requestfailed'])
          expect(mockPage.listenerCount(event)).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      }), { numRuns: 15, examples: [[[true], false, 0]] });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('generateLocator', () => {
    it('should resolve via the public normalize() API', async () => {
      const normalized = { toString: () => `getByRole('button', { name: 'Submit' })` };
      const mockLocator = { normalize: vi.fn().mockResolvedValue(normalized) } as any;

      const result = await generateLocator(mockLocator);

      expect(mockLocator.normalize).toHaveBeenCalled();
      expect(result).toBe(`getByRole('button', { name: 'Submit' })`);
    });

    it('should fall back to the locator string when normalize() throws', async () => {
      const mockLocator = {
        normalize: vi.fn().mockRejectedValue(new Error('ref not found')),
        toString: () => `locator('button')`,
      } as any;

      await expect(generateLocator(mockLocator)).resolves.toBe(`locator('button')`);
    });

    it('should fall back to locator string when normalize() is unavailable', async () => {
      const mockLocator = {
        toString: () => 'locator(\'button\')',
      } as any;

      const result = await generateLocator(mockLocator);

      expect(result).toBe('locator(\'button\')');
    });

    it('should fall back to unresolved locator text when no useful string is available', async () => {
      const mockLocator = {
        toString: () => '[object Object]',
      } as any;

      await expect(generateLocator(mockLocator)).resolves.toBe('locator(\'<unresolved>\')');
    });

    it.skipIf(!canRunLocatorIntegration)('should resolve aria-ref locators to runnable locator code', async () => {
      let browser: Browser | undefined;
      try {
        browser = await chromium.launch({
          headless: true,
          chromiumSandbox: false,
        });
        const page = await browser.newPage();
        await page.setContent('<button type="button">Submit</button>');

        const snapshot = await page.ariaSnapshot({ mode: 'ai' });
        const ref = snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
        if (!ref)
          throw new Error(`Could not find aria ref in snapshot:\n${snapshot}`);

        const locator = page.locator(`aria-ref=${ref}`).describe('Submit button');
        const locatorSource = await generateLocator(locator);

        expect(locatorSource).not.toBe('Submit button');
        expect(locatorSource).toContain('getByRole');
        expect(locatorSource).toContain('button');
        expect(locatorSource).toContain('Submit');
      } finally {
        await browser?.close().catch(() => undefined);
      }
    });
  });

  describe('callOnPageNoTrace', () => {
    it('should call function on page without tracing', async () => {
      const callback = vi.fn().mockResolvedValue('result');

      const result = await callOnPageNoTrace(mockPage, callback);

      expect(callback).toHaveBeenCalledWith(mockPage);
      expect(result).toBe('result');
      expect(mockPage._wrapApiCall).toHaveBeenCalled();
    });

    it('should pass through errors', async () => {
      const callback = vi.fn().mockRejectedValue(new Error('Test error'));

      await expect(callOnPageNoTrace(mockPage, callback)).rejects.toThrow('Test error');
    });

    it('should mark call as internal', async () => {
      const callback = vi.fn().mockResolvedValue('result');

      await callOnPageNoTrace(mockPage, callback);

      expect(mockPage._wrapApiCall).toHaveBeenCalledWith(
          expect.any(Function),
          { internal: true }
      );
    });
  });
});
