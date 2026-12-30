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

import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { createMockBrowserContext } from '@tests/browser/contextHarness';
import { resolveConfig } from '@/config';
import { waitForCompletion, type Tab } from '@/browser/tab';
import { installSettleTracker, isPageIdle } from '@/browser/smartSettle';

const settleMs = 1000;
const quietLimitMs = 700;

// Every case clicks #go. `script` decides when the page finishes reacting.
const late: { name: string; body?: string; script: string }[] = [
  { name: 'a timer', script: `go.onclick = () => setTimeout(done, 300);` },
  { name: 'a chain of timers', script: `go.onclick = () => setTimeout(() => setTimeout(() => setTimeout(done, 100), 100), 100);` },
  { name: 'a string timer', script: `window.done = done; go.onclick = () => setTimeout('done()', 300);` },
  { name: 'an interval', script: `go.onclick = () => { let n = 0; const id = setInterval(() => { if (++n === 3) { clearInterval(id); done(); } }, 100); };` },
  { name: 'animation frames', script: `go.onclick = () => { let n = 0; const step = () => ++n === 20 ? done() : requestAnimationFrame(step); requestAnimationFrame(step); };` },
  { name: 'a CSS transition', body: `<style>#go { opacity: 1; transition: opacity 300ms; } #go.on { opacity: .5; }</style>`, script: `go.ontransitionend = done; go.onclick = () => go.classList.add('on');` },
  { name: 'a transition in a shadow root', body: `<div id="host"></div>`, script: `const root = host.attachShadow({ mode: 'closed' }); root.innerHTML = '<style>p { opacity: 1; transition: opacity 300ms; } p.on { opacity: .5; }</style><p>x</p>'; const p = root.querySelector('p'); p.ontransitionend = done; go.onclick = () => p.classList.add('on');` },
  { name: 'a transition in a declarative shadow root', body: `<div id="host"><template shadowrootmode="open"><style>p { opacity: 1; transition: opacity 300ms; } p.on { opacity: .5; }</style><p>x</p></template></div>`, script: `const p = host.shadowRoot.querySelector('p'); p.ontransitionend = done; go.onclick = () => p.classList.add('on');` },
  { name: 'a transition in a nested declarative shadow root', body: `<div id="host"><template shadowrootmode="open"><div><template shadowrootmode="open"><style>p { opacity: 1; transition: opacity 300ms; } p.on { opacity: .5; }</style><p>x</p></template></div></template></div>`, script: `const p = host.shadowRoot.querySelector('div').shadowRoot.querySelector('p'); p.ontransitionend = done; go.onclick = () => p.classList.add('on');` },
  { name: 'a transition in a shadow root parsed after load', body: `<div id="host"></div>`, script: `onload = () => { host.setHTMLUnsafe('<div><template shadowrootmode="open"><style>p { opacity: 1; transition: opacity 300ms; } p.on { opacity: .5; }</style><p>x</p></template></div>'); const p = host.firstChild.shadowRoot.querySelector('p'); p.ontransitionend = done; go.onclick = () => p.classList.add('on'); };` },
  { name: 'an idle callback', script: `go.onclick = () => requestIdleCallback(() => setTimeout(done, 200));` },
  { name: 'a worker', script: `const worker = new Worker(URL.createObjectURL(new Blob(['onmessage = () => setTimeout(() => postMessage(1), 300)']))); worker.onmessage = done; go.onclick = () => worker.postMessage(1);` },
  { name: 'a prioritized task', script: `go.onclick = () => scheduler.postTask(done, { delay: 300 });` },
  { name: 'a child frame', body: `<iframe srcdoc="<script>onmessage = () => setTimeout(() => parent.postMessage(1, '*'), 300)</script>"></iframe>`, script: `onmessage = done; go.onclick = () => frames[0].postMessage(1, '*');` },
  { name: 'a slow request started by a timer', script: `go.onclick = () => setTimeout(() => fetch('/slow').then(done), 50);` },
];

const quiet: { name: string; body?: string; script: string }[] = [
  { name: 'a synchronous change', script: `go.onclick = done;` },
  { name: 'a cancelled timer', script: `go.onclick = () => { clearTimeout(setTimeout(() => {}, 1000)); done(); };` },
  { name: 'a timer due after the settle delay', script: `setTimeout(() => {}, 60000); go.onclick = done;` },
  { name: 'a message channel task', script: `const c = new MessageChannel(); c.port1.onmessage = done; go.onclick = () => c.port2.postMessage(1);` },
];

describe('smart settle', () => {
  const browser = useChromiumBrowser({ skipIfMissing: true });

  const open = async (body: string, script: string, options: { tracked?: boolean } = {}) => {
    const context: BrowserContext = await browser.get().newContext();
    if (options.tracked ?? true)
      await installSettleTracker(context);
    await context.route('**/*', async route => {
      if (route.request().url().endsWith('/slow'))
        await new Promise(resolve => setTimeout(resolve, 300));
      await route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>t</title><button id="go">Go</button>${body}<script>const go = document.getElementById('go'); const done = () => { document.title = 'done'; };${script}</script>` });
    });
    const page = await context.newPage();
    await page.goto('http://settle.test/');
    return page;
  };

  const click = async (page: Page, smartSettle = true, explicitSettleMs?: number, configuredSettleMs = settleMs) => {
    const tab = {
      context: { config: { timeouts: { settle: configuredSettleMs, smartSettle } } }, page,
      waitForLoadState: (state: 'load') => page.waitForLoadState(state),
      waitForTimeout: (time: number) => page.waitForTimeout(time),
    } as unknown as Tab;
    const startedAt = performance.now();
    await waitForCompletion(tab, () => page.evaluate(() => document.getElementById('go')!.click()), explicitSettleMs);
    const elapsed = performance.now() - startedAt;
    const title = await page.title();
    await page.context().close();
    return { elapsed, title };
  };

  it.concurrent.each(late)('waits for $name', async ({ body = '', script }) => {
    const { title } = await click(await open(body, script));
    expect(title).toBe('done');
  });

  it.concurrent.each(quiet)('returns early after $name', async ({ body = '', script }) => {
    const { title, elapsed } = await click(await open(body, script));
    expect(title).toBe('done');
    expect(elapsed).toBeLessThan(quietLimitMs);
  });

  it.concurrent.each([
    { name: 'a page without the tracker', script: `go.onclick = done;`, tracked: false, smartSettle: true },
    { name: 'the option turned off', script: `go.onclick = done;`, tracked: true, smartSettle: false },
    { name: 'a page that polls', script: `setInterval(() => {}, 100); go.onclick = done;`, tracked: true, smartSettle: true },
    { name: 'a link opening another tab', script: `go.onclick = () => { const a = document.createElement('a'); a.href = '/next'; a.target = '_blank'; a.click(); };`, tracked: true, smartSettle: true },
  ])('keeps the full delay for $name', async ({ script, tracked, smartSettle }) => {
    const { elapsed } = await click(await open('', script, { tracked }), smartSettle, undefined, 500);
    expect(elapsed).toBeGreaterThanOrEqual(480);
  });

  it('keeps a delay the caller asked for in full', async () => {
    const { elapsed } = await click(await open('', `go.onclick = done;`), true, 800);
    expect(elapsed).toBeGreaterThanOrEqual(780);
  });

  it('waits for a navigation the action starts', async () => {
    const page = await open('', `if (location.pathname === '/next') document.title = 'arrived'; go.onclick = () => { location.href = '/next'; };`);
    expect((await click(page)).title).toBe('arrived');
  });

  it('waits for a request that was already pending before the action', async () => {
    const page = await open('', '');
    const requested = page.waitForRequest('**/slow');
    await page.evaluate(() => { void fetch('/slow').then(() => { document.title = 'done'; }); });
    await requested;
    expect((await click(page)).title).toBe('done');
  });

  it.each([
    { name: 'stays the same', swap: () => {}, idle: true },
    { name: 'is replaced by another frame', swap: () => { document.querySelector('iframe')!.replaceWith(document.createElement('iframe')); }, idle: false },
    { name: 'gets a new document', swap: () => new Promise<void>(resolve => {
      const frame = document.querySelector('iframe')!;
      frame.onload = () => resolve();
      frame.srcdoc = 'new';
    }), idle: false },
  ])('checks a child frame that $name after passing the last check', async ({ swap, idle }) => {
    const page = await open('<iframe srcdoc="old"></iframe>', '');
    const [main, child] = page.frames();
    const childEvaluate = vi.spyOn(child, 'evaluate');
    const evaluate = main.evaluate.bind(main);
    let checks = 0;
    vi.spyOn(main, 'evaluate').mockImplementation(async (...args) => {
      const result = await evaluate(...args);
      if (++checks === 2) {
        await childEvaluate.mock.results[1].value;
        await evaluate(swap);
      }
      return result;
    });
    const result = await isPageIdle(page, 5000);
    await page.context().close();
    expect({ checks, result }).toEqual({ checks: 2, result: idle });
  });

  it('converts timer delays and ids once, like the native functions', async () => {
    const page = await open('', '');
    const result = await page.evaluate(async () => {
      const counted = (value: number) => {
        const counter = { reads: 0, valueOf: () => { counter.reads++; return value; } };
        return counter;
      };
      const asNumber = (value: unknown) => value as number;
      const untyped: { setTimeout: (...args: any[]) => unknown } = window;
      const throws = (run: () => unknown) => { try { run(); return false; } catch { return true; } };
      const once = counted(5);
      await new Promise(resolve => { setTimeout(resolve, asNumber(once)); });
      const repeating = counted(5);
      let ticks = 0;
      const interval = await new Promise<number>(resolve => {
        const id = window.setInterval(() => {
          if (++ticks === 3)
            resolve(id);
        }, asNumber(repeating));
      });
      const intervalId = counted(interval);
      clearInterval(asNumber(intervalId));
      const text = counted(5);
      window.setTimeout('0', asNumber(text));
      return {
        reads: [once, repeating, intervalId, text].map(counter => counter.reads),
        rejectsBigInt: throws(() => setTimeout(() => {}, asNumber(1n))),
        rejectsNoArguments: throws(() => untyped.setTimeout()),
      };
    });
    await page.context().close();
    expect(result).toEqual({ reads: [1, 1, 1, 1], rejectsBigInt: true, rejectsNoArguments: true });
  });

  it('leaves code handlers and their delays for the browser to convert in order', async () => {
    const page = await open('', '');
    const order = await page.evaluate(() => {
      const read: string[] = [];
      const part = (name: string, value: string | number) => ({ toString: () => { read.push(name); return `${value}`; }, valueOf: () => { read.push(name); return value; } });
      const untyped: { setTimeout: (...args: any[]) => unknown } = window;
      untyped.setTimeout(part('handler', '0'), part('delay', 5));
      return read;
    });
    await page.context().close();
    expect(order).toEqual(['handler', 'delay']);
  });

  it('still reports a rejected prioritized task that the page does not handle', async () => {
    const page = await open('', '');
    const reported = await page.evaluate(() => new Promise<boolean>(resolve => {
      const { scheduler } = window as unknown as { scheduler: { postTask: (task: () => void) => Promise<void> } };
      window.addEventListener('unhandledrejection', event => { event.preventDefault(); resolve(event.promise === task); });
      setTimeout(() => resolve(false), 1000);
      const task = scheduler.postTask(() => { throw new Error('unhandled'); });
    }));
    await page.context().close();
    expect(reported).toBe(true);
  });

  it('tracks only the requested page across navigations and leaves sibling tabs alone', async ({ onTestFinished }) => {
    const context = await browser.get().newContext();
    onTestFinished(() => context.close());
    const page = await context.newPage();
    const sibling = await context.newPage();
    await installSettleTracker(page);
    await page.goto('data:text/html,first');
    await sibling.goto('data:text/html,other');
    expect(await isPageIdle(sibling, 500)).toBe(false);
    expect(await isPageIdle(page, 1500)).toBe(true);
    await page.goto('data:text/html,second');
    expect(await isPageIdle(page, 1500)).toBe(true);
  });

  it('reuses an installed tracker rather than wrapping page APIs twice', async ({ onTestFinished }) => {
    const page = await open('', '');
    onTestFinished(() => page.context().close());
    const install = vi.spyOn(page, 'addInitScript');
    await installSettleTracker(page);
    expect(install).not.toHaveBeenCalled();
  });

  it('does not trust an idle answer from a page it did not instrument', async () => {
    const context = await browser.get().newContext();
    const page = await context.newPage();
    await installSettleTracker(context);
    await page.evaluate(() => { Object.assign(window, { __mcpAccessibilityScannerSettle: { whenIdle: () => true } }); });
    const idle = await isPageIdle(page, 250);
    await context.close();
    expect(idle).toBe(false);
  });

  it('stops asking a page that does not answer', async () => {
    const page = await open('', '');
    const evaluate = vi.spyOn(page.mainFrame(), 'evaluate').mockReturnValue(new Promise(() => {}));
    for (let action = 0; action < 5; action++)
      expect(await isPageIdle(page, 20)).toBe(false);
    await page.context().close();
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('runs callbacks that have their own apply property', async () => {
    const page = await open('', '');
    const ran = await page.evaluate(() => {
      const callback = (resolve: (value: string) => void, name: string) => Object.assign(() => resolve(name), { apply: null });
      const all = Promise.all([
        new Promise<string>(resolve => { setTimeout(callback(resolve, 'timeout'), 0); }),
        new Promise<string>(resolve => { requestAnimationFrame(callback(resolve, 'frame')); }),
        new Promise<string>(resolve => { requestIdleCallback(callback(resolve, 'idle')); }),
      ]);
      return Promise.race([all, new Promise<string[]>(resolve => { setTimeout(() => resolve([]), 1000); })]);
    });
    await page.context().close();
    expect(ran).toEqual(['timeout', 'frame', 'idle']);
  });

  it('leaves no animation callback behind when frames are suspended', async () => {
    const context = await browser.get().newContext();
    const suspendFrames = () => {
      const registered = new Set<number>();
      let nextId = 0;
      window.requestAnimationFrame = () => { registered.add(++nextId); return nextId; };
      window.cancelAnimationFrame = id => { registered.delete(id); };
      Object.assign(window, { frameCounts: () => ({ requested: nextId, registered: registered.size }) });
    };
    // Playwright does not define the order of separate init scripts, so run both from one.
    const addInitScript = context.addInitScript.bind(context);
    vi.spyOn(context, 'addInitScript').mockImplementation((script, arg) => addInitScript({ content: `(${suspendFrames})();(${script})(${JSON.stringify(arg)});` }));
    await installSettleTracker(context);
    const page = await context.newPage();
    await page.goto('data:text/html,<title>t</title>');
    const frameCounts = () => page.evaluate(() => (window as typeof window & { frameCounts(): { requested: number; registered: number } }).frameCounts());
    const before = await frameCounts();
    expect(await isPageIdle(page, 250)).toBe(false);
    expect((await frameCounts()).requested).toBeGreaterThan(before.requested);
    // The last check in the page may outlive the budget by one 100 ms fallback.
    await expect.poll(async () => (await frameCounts()).registered).toBe(0);
    await context.close();
  });

  it('leaves timer behavior intact for the page', async () => {
    const page = await open('', '');
    expect(await page.evaluate(async () => {
      const args = await new Promise(resolve => setTimeout((...values: number[]) => resolve(values), 0, 1, 2));
      let cancelled = true;
      clearInterval(setTimeout(() => { cancelled = false; }, 0));
      await new Promise(resolve => setTimeout(resolve, 20));
      return { args, cancelled, id: typeof setTimeout(() => {}, 0), name: setTimeout.name, native: /\[native code\]/.test(setTimeout.toString()), keys: Object.keys(window).filter(key => /mcp/i.test(key)) };
    })).toEqual({ args: [1, 2], cancelled: true, id: 'number', name: 'setTimeout', native: true, keys: [] });
    await page.context().close();
  });
});

it('refuses a browser the server did not launch', async () => {
  const config = await resolveConfig({ timeouts: { smartSettle: true } });
  const { openContext, mockBrowserContextFactory } = await createMockBrowserContext();
  await expect(openContext({ config }).newTab()).rejects.toThrow('timeouts.smartSettle (--smart-settle) requires a browser launched by this server');
  expect(mockBrowserContextFactory.createContext).not.toHaveBeenCalled();
});
