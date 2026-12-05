/**
 * Copyright (c) MCP Accessibility Scanner contributors.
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

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { chromium, firefox } from 'playwright';
import { resolveConfig } from '../src/config.js';
import { Tab } from '../src/tab.js';
import { waitForCompletion, waitUnlessQuiet } from '../src/tools/utils.js';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { Context } from '../src/context.js';

const late = `document.body.dataset.late = 'done'`;
const button = (onclick: string) => `<!doctype html><body><button id="go" onclick="${onclick}">Go</button>`;
const afterSignal = (signal: string) => button(`scheduler.postTask(() => { ${signal}; scheduler.postTask(() => ${late}, { delay: 250 }) }, { delay: 20 })`);
const countProbeHooks = (postTask?: string) => `<script>let observing = 0, scrollListeners = 0;
const observers = new WeakSet();
const { observe, disconnect } = MutationObserver.prototype;
MutationObserver.prototype.observe = function (...args) { if (!observers.has(this)) { observers.add(this); ++observing; } return observe.apply(this, args); };
MutationObserver.prototype.disconnect = function () { if (observers.delete(this)) --observing; return disconnect.call(this); };
const { addEventListener, removeEventListener } = EventTarget.prototype;
EventTarget.prototype.addEventListener = function (type, ...args) { scrollListeners += type === 'scroll'; return addEventListener.call(this, type, ...args); };
EventTarget.prototype.removeEventListener = function (type, ...args) { scrollListeners -= type === 'scroll'; return removeEventListener.call(this, type, ...args); };
${postTask ? `scheduler.postTask = () => ${postTask};` : ''}</script><div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '<div></div>';
host.shadowRoot.firstElementChild.attachShadow({ mode: 'open' })</script>`;
const scroller = '<div style="height: 100px; overflow: auto"><div style="height: 3000px"></div></div>';
const scrollSmoothly = (scroller: string) => button(`const scroller = ${scroller}; scroller.onscrollend = () => ${late}; scroller.scrollTo({ top: 150, behavior: 'smooth' })`);
const pages: Record<string, string> = {
  '/quiet': button(late),
  '/long-task': button(`${late}; const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { const start = performance.now(); while (performance.now() - start < 150); }; port2.postMessage(0)`),
  '/timer': button(`setTimeout(() => ${late}, 250)`),
  '/timer-fetch': button(`setTimeout(() => fetch('/slow').then(response => response.text()).then(() => ${late}), 50)`),
  '/raf-then-timer': button(`requestAnimationFrame(() => setTimeout(() => ${late}, 250))`),
  '/raf-chain': button(`let frames = 0; const tick = () => ++frames < 15 ? requestAnimationFrame(tick) : ${late}; requestAnimationFrame(tick)`),
  '/transition': `<style>#box { transition: opacity 250ms } .on { opacity: 0 }</style><div id="box">Box</div>`
    + button(`box.ontransitionend = () => ${late}; box.classList.add('on')`),
  '/animation': `<style>@keyframes fade { to { opacity: 0 } } .on { animation: fade 250ms }</style><div id="box">Box</div>`
    + button(`box.onanimationend = () => ${late}; box.classList.add('on')`),
  '/shadow-animation': `<div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '<span>Pending</span>'</script>`
    + button(`host.shadowRoot.firstElementChild.animate([{ opacity: 1 }, { opacity: 0.5 }], 350).onfinish = () => ${late}`),
  '/nested-shadow-animation': `<div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '<div></div>';
host.shadowRoot.firstElementChild.attachShadow({ mode: 'open' }).innerHTML = '<style>@keyframes fade { to { opacity: 0 } } .on { animation: fade 350ms }</style><span>Pending</span>'</script>`
    + button(`const span = host.shadowRoot.firstElementChild.shadowRoot.querySelector('span'); span.onanimationend = () => ${late}; span.classList.add('on')`),
  '/shadow-smooth-scroll': `<div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '${scroller}'</script>`
    + scrollSmoothly('host.shadowRoot.firstElementChild'),
  '/nested-shadow-smooth-scroll': `<div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '<div></div>';
host.shadowRoot.firstElementChild.attachShadow({ mode: 'open' }).innerHTML = '${scroller}'</script>`
    + scrollSmoothly('host.shadowRoot.firstElementChild.shadowRoot.firstElementChild'),
  '/shadow-late-mutation': `<div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '<div style="width: 10px; height: 10px"></div>'</script>`
    + button(`const box = host.shadowRoot.firstElementChild; let n = 0; new ResizeObserver(() => ++n < 20 ? box.style.width = 10 + n + 'px' : ${late}).observe(box)`),
  '/late-shadow-root': `<span id="box" style="display: inline-block"></span><div id="later"></div><script>const closedRoot = box.attachShadow({ mode: 'closed' })</script>`
    + button(`let n = 0; new ResizeObserver(() => { if (++n === 2) later.attachShadow({ mode: 'open' }); if (n > 20) return ${late}; closedRoot.textContent += 'x'; if (later.shadowRoot) later.shadowRoot.textContent = n }).observe(box)`),
  '/hidden-cross-origin-frame': `<iframe style="display: none"></iframe><script>document.querySelector('iframe').src = 'http://localhost:' + location.port + '/frame-counting-animation-frames'</script>` + button(''),
  '/frame-counting-animation-frames': `<script>const pendingFrames = new Set(); const { requestAnimationFrame: request, cancelAnimationFrame: cancel } = window;
window.requestAnimationFrame = callback => { const id = request(time => { pendingFrames.delete(id); callback(time); }); pendingFrames.add(id); return id; };
window.cancelAnimationFrame = id => { pendingFrames.delete(id); cancel(id); };</script>`,
  '/frame-without-probe-deadline': `<script>const realSetTimeout = setTimeout; window.setTimeout = (callback, ms) => realSetTimeout(ms >= 500 ? () => {} : callback, ms)</script>`,
  '/quiet-shadow-hooks': countProbeHooks() + button(late),
  '/interval': `<script>let clickedAt; setInterval(() => { if (clickedAt && performance.now() - clickedAt > 200) ${late}; }, 20)</script>`
    + button(`clickedAt = performance.now()`),
  '/message-loop': button(`const end = performance.now() + 250; const { port1, port2 } = new MessageChannel(); port1.onmessage = () => performance.now() < end ? port2.postMessage(0) : ${late}; port2.postMessage(0)`),
  '/worker': button(`new Worker(window.URL.createObjectURL(new Blob(['setTimeout(() => postMessage(0), 250)']))).onmessage = () => ${late}`),
  '/websocket': button(`new WebSocket(location.origin.replace('http', 'ws')).onmessage = () => ${late}`),
  '/existing-websocket': `<script>const socket = new WebSocket(location.origin.replace('http', 'ws') + '/echo'); socket.onmessage = () => ${late}</script>`
    + button(`socket.send('ping')`),
  '/websocket-then-push-state': `<script>const socket = new WebSocket(location.origin.replace('http', 'ws') + '/echo'); socket.onmessage = () => ${late}; socket.onopen = () => history.pushState(null, '', '?pushed')</script>`
    + `<script src="/slow.js"></script>` + button(`socket.send('ping')`),
  '/websocket-before-deferred-script': `<script>const socket = new WebSocket(location.origin.replace('http', 'ws') + '/echo'); socket.onmessage = () => ${late}</script>`
    + `<script defer src="/gated"></script>` + button(`socket.send('ping')`),
  '/existing-worker': `<script>const worker = new Worker(URL.createObjectURL(new Blob(['onmessage = () => setTimeout(() => postMessage(0), 250)']))); worker.onmessage = () => ${late}</script>`
    + button(`worker.postMessage(0)`),
  '/failed-fetch': `<script>fetch('/broken').catch(() => {})</script>` + button(late),
  '/late-worker': afterSignal(`new Worker('data:text/javascript,')`),
  '/late-frame': `<div id="host"></div><script>host.attachShadow({ mode: 'open' })</script>` + afterSignal(`host.shadowRoot.append(Object.assign(document.createElement('iframe'), { src: 'javascript:0' }))`),
  '/late-same-document-navigation': afterSignal(`history.pushState(null, '', '?late')`),
  '/late-fetch': button(`scheduler.postTask(() => fetch('/slow').then(response => response.text()).then(() => ${late}), { delay: 20 })`),
  '/rejecting-post-task': countProbeHooks(`Promise.reject(new Error('rejected'))`) + button(late),
  '/pending-post-task': countProbeHooks('new Promise(() => {})') + button(late),
  '/raf-chain-then-timer': `<button id="chain" onclick="let frames = 0; const tick = () => ++frames < 8 && requestAnimationFrame(tick); requestAnimationFrame(tick)">Chain</button>`
    + button(`setTimeout(() => ${late}, 250)`),
  '/hanging-fetch': `<script>fetch('/hang')</script>` + button(''),
  '/earlier-fetch': `<script>fetch('/gated')</script>` + button(''),
  '/hidden-frame-late-fetch': `<iframe style="display: none"></iframe><script>document.querySelector('iframe').src = 'http://localhost:' + location.port + '/frame-without-probe-deadline'</script>`
    + button(`setTimeout(() => fetch('/no-content'), 1)`),
  '/navigation': button(`location.href = '/slow-page'`),
  '/slow-page': `<!doctype html><body data-late="done">Next</body>`,
  '/smooth-scroll': button(`window.onscrollend = () => ${late}; window.scrollTo({ top: 400, behavior: 'smooth' })`) + '<div style="height: 3000px"></div>',
  '/child-frame-timer': `<iframe srcdoc="<p>Child</p>"></iframe>` + button(`frames[0].setTimeout(() => ${late}, 250)`),
  '/event-source': `<script>new EventSource('/events')</script>` + button(''),
  '/evicted-event-source': `<script>new EventSource('/events').onopen = () => { for (let i = 0; i < 200; i++) fetch('/data?' + i); }</script>` + button(''),
  '/service-worker': `<script>navigator.serviceWorker.register('/sw.js'); navigator.serviceWorker.onmessage = () => ${late}</script>`
    + button(`navigator.serviceWorker.controller.postMessage(0)`),
  '/sw.js': `onmessage = event => setTimeout(() => event.source.postMessage(0), 250); oninstall = () => skipWaiting(); onactivate = event => event.waitUntil(clients.claim())`,
  '/register-service-worker': `<script>navigator.serviceWorker.onmessage = () => ${late}</script>` + button(`navigator.serviceWorker.register('/install-sw.js')`),
  '/install-sw.js': `oninstall = event => event.waitUntil(new Promise(resolve => setTimeout(resolve, 240)).then(() => clients.matchAll({ includeUncontrolled: true })).then(windows => windows.forEach(client => client.postMessage('done'))))`,
  '/cleared-timer-large-dom': `<!doctype html><body><script>clearTimeout(setTimeout(() => {})); let walked = 0; const { nextNode } = TreeWalker.prototype;
TreeWalker.prototype.nextNode = function () { ++walked; return nextNode.call(this); };
for (let i = 0; i < 50000; i++) document.body.append(document.createElement('span'))</script>`,
  '/slow-frames': button(`const end = performance.now() + 1000; const burn = () => { const start = performance.now(); while (performance.now() - start < 70); if (performance.now() < end) requestAnimationFrame(burn); }; requestAnimationFrame(burn)`),
};

let server: http.Server;
const gatedResponses: http.ServerResponse[] = [];
const releaseGatedResponses = () => {
  for (const response of gatedResponses.splice(0))
    response.writeHead(204).end();
};
let origin: string;
let browser: Browser;
let browserContext: BrowserContext;
let page: Page;
let tab: Tab;

beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url === '/broken') {
      response.destroy();
      return;
    }
    if (request.url === '/no-content') {
      response.writeHead(204).end();
      return;
    }
    if (request.url === '/hang')
      return;
    if (request.url === '/gated') {
      gatedResponses.push(response);
      return;
    }
    if (request.url === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      return;
    }
    const delayMs = request.url?.startsWith('/slow') ? 150 : 0;
    const contentType = request.url?.endsWith('.js') ? 'text/javascript' : 'text/html';
    setTimeout(() => response.writeHead(200, { 'content-type': contentType }).end(pages[request.url!] ?? ''), delayMs);
  });
  server.on('upgrade', (request, socket) => {
    if (request.url === '/close') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const reply = () => setTimeout(() => socket.write(Buffer.from([0x81, 4, ...Buffer.from('done')])), 250);
    if (request.url === '/echo')
      socket.once('data', reply);
    else
      reply();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});
afterEach(async () => {
  vi.restoreAllMocks();
  releaseGatedResponses();
  await browserContext?.close();
});

async function open(url: string, { browserName = 'chromium', settleMode = 'adaptive', attachAfter, userDataDir, launched = browser, waitUntil }: { browserName?: 'chromium' | 'firefox', settleMode?: 'adaptive' | 'adaptive-audits' | 'fixed', attachAfter?: (page: Page) => Promise<unknown>, userDataDir?: string, launched?: Browser, waitUntil?: 'commit' } = {}) {
  browserContext = userDataDir ? await chromium.launchPersistentContext(userDataDir, { headless: true }) : await launched.newContext();
  page = browserContext.pages()[0] ?? await browserContext.newPage();
  const context = { config: await resolveConfig({ browser: { browserName }, timeouts: { settle: 500, settleMode } }) } as Context;
  if (attachAfter)
    await Promise.all([attachAfter(page), page.goto(origin + url, { waitUntil })]);
  tab = new Tab(context, page, () => {});
  if (!attachAfter)
    await page.goto(origin + url, { waitUntil });
}

function shortenActivityMonitor(ms: number) {
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) =>
    realSetTimeout(callback, delay === 10_000 && new Error().stack?.includes('PageActivity') ? ms : delay)) as typeof setTimeout);
}

function recordClockReadings(caller: string) {
  const readings: number[] = [];
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => {
    const reading = now();
    if (new Error().stack?.split('\n').slice(2).find(line => !line.includes('node_modules'))?.trim().startsWith(`at ${caller} `))
      readings.push(reading);
    return reading;
  });
  return readings;
}

const earlyExitSettleMs = 4000;
const earlyExitBoundMs = 1500;

async function clickAndSettle(settleMs?: number) {
  const startedAt = performance.now();
  await waitForCompletion(tab, () => page.click('#go'), settleMs);
  return performance.now() - startedAt;
}

const lateOutcome = () => page.evaluate(() => document.body.dataset.late);
const nextTimerId = () => page.evaluate(() => {
  const id = setTimeout(() => {});
  clearTimeout(id);
  return id;
});

it('returns before the settle delay on a quiet page and leaves nothing in the page', async () => {
  await open('/quiet');
  const pageState = () => page.evaluate(() => [Object.getOwnPropertyNames(window).length, Reflect.ownKeys(document).length]);
  const stateBefore = await pageState();

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
  expect(await lateOutcome()).toBe('done');
  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
  expect(await pageState()).toEqual(stateBefore);
});

const activityEvents = ['request', 'requestfinished', 'requestfailed', 'framenavigated', 'frameattached', 'websocket', 'worker'] as const;
const listenerCounts = () => [...activityEvents.map(event => page.listenerCount(event)), browserContext.listenerCount('serviceworker')];
function trackSettleTimers() {
  const pending = new Set<unknown>();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (!/PageActivity|settleWithin|waitForTimeout/.test(new Error().stack ?? ''))
      return realSetTimeout(callback, delay, ...args);
    const handle = realSetTimeout(() => {
      pending.delete(handle);
      callback(...args);
    }, delay);
    pending.add(handle);
    return handle;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(handle => {
    pending.delete(handle);
    realClearTimeout(handle);
  });
  return pending;
}

it.each([
  ['adaptive', true],
  ['adaptive-audits', false],
] as const)('in %s settle mode, keeps the full wait of an early return running after it only when audits await it, and then removes every listener and timer it added', async (settleMode, continues) => {
  await open('/quiet', { settleMode });
  const listenersBefore = listenerCounts();
  const timers = trackSettleTimers();

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);

  expect(listenerCounts()).toEqual(continues ? listenersBefore.map(count => count + 1) : listenersBefore);
  await tab.settleWaitsEnded();
  await new Promise(resolve => setImmediate(resolve));
  expect(listenerCounts()).toEqual(listenersBefore);
  expect(timers.size).toBe(0);
}, 15_000);

it('starts no page wait after an early return in adaptive-audits settle mode, where nothing awaits the full wait', async () => {
  await open('/quiet', { settleMode: 'adaptive-audits' });
  const waitStarts: number[] = [];
  const realWait = tab.waitForTimeout.bind(tab);
  vi.spyOn(tab, 'waitForTimeout').mockImplementation(time => {
    waitStarts.push(performance.now());
    return realWait(time);
  });
  const frame = page.mainFrame();
  const realEvaluate = frame.evaluate.bind(frame) as (...args: unknown[]) => Promise<unknown>;
  const probeEnds: number[] = [];
  vi.spyOn(frame, 'evaluate').mockImplementation(((...args: unknown[]) => realEvaluate(...args).finally(() => probeEnds.push(performance.now()))) as typeof frame.evaluate);

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
  await new Promise(resolve => setImmediate(resolve));

  expect(probeEnds).toHaveLength(1);
  expect(waitStarts.filter(start => start >= probeEnds[0])).toEqual([]);
});

const delayQuietProbe = () => page.evaluate(() => {
  const post = scheduler.postTask.bind(scheduler);
  scheduler.postTask = (callback, options) => post(callback, { ...options, delay: 260 });
});

it.each([
  ['fixed', 'waits in full with the base page wait', 1],
  ['adaptive', 'keeps the full page wait of an early return running until it ends', 1],
  ['adaptive-audits', 'leaves no wait running after an early return', 0],
] as const)('in %s settle mode, %s', async (settleMode, _, outstandingAfterReturn) => {
  await open('/quiet', { settleMode });
  await delayQuietProbe();
  let outstandingPageWaits = 0;
  const realWait = tab.waitForTimeout.bind(tab);
  const pageWait = vi.spyOn(tab, 'waitForTimeout').mockImplementation(async time => {
    ++outstandingPageWaits;
    try {
      await realWait(time);
    } finally {
      --outstandingPageWaits;
    }
  });
  const timers = trackSettleTimers();

  const elapsed = await clickAndSettle(earlyExitSettleMs);
  await new Promise(resolve => setImmediate(resolve));

  if (settleMode === 'fixed') {
    expect(elapsed).toBeGreaterThanOrEqual(earlyExitSettleMs);
    expect(outstandingPageWaits).toBe(0);
  } else {
    expect(elapsed).toBeLessThan(earlyExitBoundMs);
    expect(outstandingPageWaits).toBe(outstandingAfterReturn);
  }
  await tab.settleWaitsEnded();
  await new Promise(resolve => setImmediate(resolve));
  expect(outstandingPageWaits).toBe(0);
  expect(timers.size).toBe(0);
  expect(pageWait.mock.calls).toEqual(outstandingAfterReturn ? [[earlyExitSettleMs]] : []);
}, 15_000);

it('in adaptive-audits settle mode, ends the wait when the page closes during it', async () => {
  await open('/quiet', { settleMode: 'adaptive-audits' });
  await delayQuietProbe();
  const timers = trackSettleTimers();

  const startedAt = performance.now();
  await waitForCompletion(tab, async () => {
    await page.click('#go');
    setTimeout(() => void page.close(), 200);
  }, earlyExitSettleMs);

  expect(performance.now() - startedAt).toBeLessThan(earlyExitBoundMs);
  await new Promise(resolve => setImmediate(resolve));
  expect(timers.size).toBe(0);
});

it('ends the full wait running after an early return when the page closes or the tab is disposed, and leaves nothing behind', async () => {
  await open('/quiet');
  const listenersBefore = listenerCounts();
  await clickAndSettle();
  expect(listenerCounts()).not.toEqual(listenersBefore);

  tab.dispose();

  expect(page.listenerCount('request')).toBe(0);
  expect(browserContext.listenerCount('serviceworker')).toBe(0);
  await tab.settleWaitsEnded();

  tab = new Tab(tab.context, page, () => {});
  await page.goto(origin + '/quiet');
  const listenersWithTab = listenerCounts();
  const timers = trackSettleTimers();
  await clickAndSettle();
  expect(listenerCounts()).not.toEqual(listenersWithTab);
  expect(timers.size).toBeGreaterThan(0);

  await page.close();

  await tab.settleWaitsEnded();
  await new Promise(resolve => setImmediate(resolve));
  expect(page.listenerCount('request')).toBe(listenersWithTab[0]);
  expect([page.listenerCount('frameattached'), page.listenerCount('worker'), browserContext.listenerCount('serviceworker')]).toEqual([0, 0, 0]);
  expect(timers.size).toBe(0);
});

it('returns before the settle delay after a long task when the page is quiet again', async () => {
  await open('/long-task');

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
});

it.each([
  '/timer',
  '/timer-fetch',
  '/raf-then-timer',
  '/raf-chain',
  '/transition',
  '/animation',
  '/shadow-animation',
  '/nested-shadow-animation',
  '/shadow-smooth-scroll',
  '/nested-shadow-smooth-scroll',
  '/shadow-late-mutation',
  '/late-shadow-root',
  '/interval',
  '/message-loop',
  '/worker',
  '/websocket',
  '/navigation',
  '/smooth-scroll',
  '/child-frame-timer',
  '/late-worker',
  '/late-frame',
  '/late-same-document-navigation',
  '/register-service-worker',
])('still waits for late work on %s', async path => {
  await open(path);

  const settledInMs = await clickAndSettle();

  expect(await lateOutcome(), `settled in ${settledInMs} ms`).toBe('done');
});

it.each(['/smooth-scroll', '/shadow-smooth-scroll', '/nested-shadow-smooth-scroll'])('still waits for late work on %s when Chromium animates the scroll on the main thread', async path => {
  const mainThreadAnimation = await chromium.launch({ headless: true, args: ['--disable-threaded-animation'] });
  try {
    await open(path, { launched: mainThreadAnimation });

    const settledInMs = await clickAndSettle();

    expect(await lateOutcome(), `settled in ${settledInMs} ms`).toBe('done');
  } finally {
    await browserContext.close();
    await mainThreadAnimation.close();
  }
});

it('still waits for a document that is loading again after document.open()', async () => {
  await open('/quiet');
  await page.evaluate(() => {
    document.open();
    document.write('<!doctype html><body><button id="go">Go</button>');
    document.addEventListener('DOMContentLoaded', () => document.body.dataset.late = 'done');
    document.getElementById('go')!.onclick = () => scheduler.postTask(() => document.close(), { delay: 250 });
  });
  expect(await page.evaluate(() => document.readyState)).toBe('loading');

  const settledInMs = await clickAndSettle();

  expect(await lateOutcome(), `settled in ${settledInMs} ms`).toBe('done');
});

it('still waits for late work from a worker that was already running', async () => {
  await open('/existing-worker');
  await expect.poll(() => page.workers().length).toBe(1);

  await clickAndSettle();

  expect(await lateOutcome()).toBe('done');
});

it('still waits for a late reply on a WebSocket that was already open', async () => {
  await open('/existing-websocket');
  await expect.poll(() => page.evaluate('socket.readyState')).toBe(1);

  await clickAndSettle();

  expect(await lateOutcome()).toBe('done');
});

it('keeps the full settle delay and sees a late reply on a WebSocket opened before the tab attached', async () => {
  await open('/existing-websocket', { attachAfter: page => page.waitForEvent('websocket') });
  await expect.poll(() => page.evaluate('socket.readyState')).toBe(1);

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
  expect(await lateOutcome()).toBe('done');
});

it('forgets the WebSockets of a replaced document, so a later quiet page returns early again', async () => {
  await open('/existing-websocket');
  await expect.poll(() => page.evaluate('socket.readyState')).toBe(1);

  await page.goto(origin + '/quiet');

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
});

it('keeps tracking a WebSocket across same-document navigations and a navigation that never commits', async () => {
  await open('/websocket-then-push-state');
  await expect.poll(() => page.evaluate('socket.readyState')).toBe(1);

  await Promise.all([page.waitForResponse(origin + '/no-content'), page.evaluate(() => location.href = '/no-content')]);
  await page.evaluate(() => {
    history.pushState(null, '', '/no-content');
    location.hash = 'moved';
  });

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
  expect(await lateOutcome()).toBe('done');
});

it.each([
  ['attached before', undefined, true],
  ['attached after', (page: Page) => page.waitForEvent('websocket'), false],
])('keeps tracking a WebSocket the tab %s it opened when a 204 navigation and a same-URL pushState precede the first document load', async (_, attachAfter, sawDocumentCommit) => {
  await open('/websocket-before-deferred-script', { waitUntil: 'commit', attachAfter });
  await expect.poll(() => page.evaluate('socket.readyState')).toBe(1);
  await expect.poll(() => gatedResponses.length).toBe(1);
  const openBefore = tab.hasOpenWebSocket();

  await page.goto(origin + '/no-content').catch(() => {});
  await page.evaluate(() => history.pushState(null, '', '/no-content'));
  await Promise.all([page.waitForEvent('domcontentloaded'), releaseGatedResponses()]);

  expect(tab.hasOpenWebSocket()).toBe(openBefore);
  expect(tab.documentLoadObserved()).toBe(sawDocumentCommit);
  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
  expect(await lateOutcome()).toBe('done');
});

it('returns early again once a WebSocket has closed', async () => {
  await open('/quiet');
  const [socket] = await Promise.all([page.waitForEvent('websocket'), page.evaluate(() => void new WebSocket(location.origin.replace('http', 'ws') + '/close'))]);
  await expect.poll(() => socket.isClosed()).toBe(true);

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
});

it('does not count a failed request as open', async () => {
  await open('/failed-fetch');
  await expect.poll(() => [...tab.requests().values()].some(request => request.failure())).toBe(true);

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
});

it('keeps the probe timer accounting intact when two waits overlap', async () => {
  await open('/quiet');
  const settle = async (settleMs?: number) => {
    const startedAt = performance.now();
    await waitForCompletion(tab, () => page.evaluate(() => {}), settleMs);
    return performance.now() - startedAt;
  };
  expect(await settle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);

  await Promise.all([settle(), settle()]);

  for (let i = 0; i < 3; i++)
    expect(await settle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
});

it('removes the probe observer and listener and keeps the full wait when the probe throws', async () => {
  await open('/rejecting-post-task');

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
  expect(await page.evaluate('[observing, scrollListeners]')).toEqual([0, 0]);
});

it('returns before the settle delay on a quiet page with nested shadow roots and removes every probe observer and listener', async () => {
  await open('/quiet-shadow-hooks');

  expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
  expect(await page.evaluate('[observing, scrollListeners]')).toEqual([0, 0]);
});

it('cancels its animation-frame requests in a frame that never renders and keeps the full wait', async () => {
  await open('/hidden-cross-origin-frame', { settleMode: 'adaptive-audits' });
  const frame = page.frames()[1];
  expect(await frame.evaluate(() => document.visibilityState)).toBe('visible');

  for (let i = 0; i < 5; i++) {
    const startedAt = performance.now();
    await waitUnlessQuiet(tab, 150);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(140);
  }

  await expect.poll(() => frame.evaluate('pendingFrames.size')).toBe(0);
});

it('keeps the full settle delay for timer work that follows a busy probe', async () => {
  await open('/raf-chain-then-timer');
  await waitForCompletion(tab, () => page.click('#chain'));

  await clickAndSettle();

  expect(await lateOutcome()).toBe('done');
});

it('removes the probe observer and listener and keeps the full wait when the probe never settles', async () => {
  await open('/pending-post-task', { settleMode: 'adaptive-audits' });

  const startedAt = performance.now();
  await waitUnlessQuiet(tab, 250);

  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(240);
  await expect.poll(() => page.evaluate('[observing, scrollListeners]')).toEqual([0, 0]);
});

it('keeps the exact fixed wait and never probes the page in fixed settle mode', async () => {
  await open('/quiet', { settleMode: 'fixed' });

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(600);
  const startedAt = performance.now();
  await waitUnlessQuiet(tab, 300);
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(290);
  expect(await nextTimerId()).toBe(1);
});

it('keeps the full settle delay after an earlier request finished during the action', async () => {
  await open('/earlier-fetch');
  await expect.poll(() => gatedResponses.length).toBe(1);

  const startedAt = performance.now();
  await waitForCompletion(tab, async () => {
    const finished = page.waitForEvent('requestfinished');
    releaseGatedResponses();
    await Promise.all([finished, page.click('#go')]);
  });

  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(500);
});

it('keeps the full settle delay while an earlier EventSource stays open', async () => {
  await open('/event-source');

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
});

it.each(['/event-source', '/hanging-fetch'])('keeps the full settle delay while a request from %s stays open across a same-document navigation', async path => {
  await open(path);
  await expect.poll(() => tab.requests().size).toBe(2);

  await tab.navigate(origin + path + '#section');

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
});

it('keeps the full settle delay when an open EventSource was evicted from the tracked requests', async () => {
  await open('/evicted-event-source');
  await expect.poll(() => tab.omittedRequests() && [...tab.requests().values()].every(request => request.timing().responseEnd >= 0)).toBe(true);

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
});

it('still waits for late work from a service worker', async () => {
  await open('/service-worker');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await clickAndSettle();

  expect(await lateOutcome()).toBe('done');
});

it('checks the probe timer ids before walking the DOM and makes one probe timer per disqualified wait', async () => {
  await open('/cleared-timer-large-dom', { settleMode: 'adaptive-audits' });
  const probes = vi.spyOn(page.mainFrame(), 'evaluate');

  for (const started of [1, 2]) {
    await waitUnlessQuiet(tab, 100);
    expect(probes).toHaveBeenCalledTimes(started);
    await probes.mock.results[started - 1].value;
  }
  probes.mockRestore();

  expect(await page.evaluate('walked')).toBe(0);
  expect(await nextTimerId()).toBe(4);
});

it('keeps the full settle delay outside Chromium, where timer ids are not verified', async () => {
  await open('/quiet', { browserName: 'firefox' });

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
});

it('keeps the full settle delay when the page\'s browser is not Chromium although the configuration says Chromium', async () => {
  await open('/quiet');
  vi.spyOn(browser, 'browserType').mockReturnValue(firefox);

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
});

it('keeps the full settle delay when the page\'s browser cannot be determined', async () => {
  await open('/quiet');
  vi.spyOn(browserContext, 'browser').mockReturnValue(null);

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
});

it('returns before the settle delay in a persistent Chromium context', async () => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'settle-persistent-'));
  try {
    await open('/quiet', { userDataDir });

    expect(await clickAndSettle(earlyExitSettleMs)).toBeLessThan(earlyExitBoundMs);
  } finally {
    await browserContext.close();
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

it('keeps the full settle delay when the action outlasts the activity monitor', async () => {
  await open('/late-fetch');
  shortenActivityMonitor(100);

  await waitForCompletion(tab, async () => {
    await new Promise(resolve => setTimeout(resolve, 200));
    await page.click('#go');
  });

  expect(await lateOutcome()).toBe('done');
});

it('waits the whole navigation delay when the activity monitor stops before the probe ends', async () => {
  await open('/quiet', { settleMode: 'adaptive-audits' });
  shortenActivityMonitor(1);

  const startedAt = performance.now();
  await Promise.all([waitUnlessQuiet(tab, 500), page.evaluate(() => void fetch('/slow'))]);

  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(490);
});

it('keeps the full settle delay on a hidden document', async () => {
  await open('/quiet');
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { value: 'hidden' }));

  expect(await clickAndSettle()).toBeGreaterThanOrEqual(500);
});

it('counts a slow probe against the activity window and settle delay instead of adding it', async () => {
  await open('/slow-frames');
  let callbackEndedAt = 0;
  const settleWaitStarts: number[] = [];
  const realWait = tab.waitForTimeout.bind(tab);
  const settleWait = vi.spyOn(tab, 'waitForTimeout').mockImplementation(time => {
    settleWaitStarts.push(performance.now());
    return realWait(time);
  });
  const frame = page.mainFrame();
  const realEvaluate = frame.evaluate.bind(frame) as (...args: unknown[]) => Promise<unknown>;
  const probeEnds: number[] = [];
  vi.spyOn(frame, 'evaluate').mockImplementation(((...args: unknown[]) => realEvaluate(...args).finally(() => probeEnds.push(performance.now()))) as typeof frame.evaluate);

  await waitForCompletion(tab, async () => {
    await page.click('#go');
    callbackEndedAt = performance.now();
  });

  expect(performance.now() - callbackEndedAt).toBeGreaterThanOrEqual(590);
  expect(settleWait.mock.calls).toEqual([[500]]);
  await vi.waitFor(() => expect(probeEnds).toHaveLength(1));
  expect(settleWaitStarts[0]).toBeLessThan(probeEnds[0]);
});

it('stops waiting for a probe once the settle delay has passed since the action went idle, before the probe budget ends', async () => {
  await open('/hidden-frame-late-fetch');
  const realSetTimeout = globalThis.setTimeout;
  let probeBudgetEnded = false;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) =>
    realSetTimeout(delay === 600 && new Error().stack?.includes('framesAreQuiet') ? () => {
      probeBudgetEnded = true;
      callback();
    } : callback, delay)) as typeof setTimeout);
  const idle = page.waitForEvent('requestfinished');

  await waitForCompletion(tab, () => page.click('#go'));

  await idle;
  expect(probeBudgetEnded).toBe(false);
});

it('counts a slow probe against the navigation delay instead of adding it', async () => {
  await open('/slow-frames', { settleMode: 'adaptive-audits' });
  await page.click('#go');
  const remainingWait = vi.spyOn(tab, 'waitForTimeout');
  const readings = recordClockReadings('waitUnlessQuiet');

  const startedAt = performance.now();
  await waitUnlessQuiet(tab, 500);

  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(490);
  expect(readings).toHaveLength(2);
  expect(remainingWait.mock.calls).toEqual([[Math.max(0, 500 - (readings[1] - readings[0]))]]);
});

it('does not probe the page when the settle or navigation delay is zero', async () => {
  await open('/quiet');

  await clickAndSettle(0);
  await waitUnlessQuiet(tab, 0);

  expect(await nextTimerId()).toBe(1);
});

it('waits the whole navigation delay in the default settle mode', async () => {
  await open('/quiet');

  const startedAt = performance.now();
  await waitUnlessQuiet(tab, 300);

  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(290);
  expect(await nextTimerId()).toBe(1);
});

it('waits the whole navigation delay on a busy page and returns early on a quiet one', async () => {
  await open('/quiet', { settleMode: 'adaptive-audits' });
  let startedAt = performance.now();
  await waitUnlessQuiet(tab, earlyExitSettleMs);
  expect(performance.now() - startedAt).toBeLessThan(earlyExitBoundMs);

  await page.goto(origin + '/interval');
  startedAt = performance.now();
  await waitUnlessQuiet(tab, 500);
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(490);

  await page.goto(origin + '/quiet');
  startedAt = performance.now();
  await Promise.all([waitUnlessQuiet(tab, 500), page.evaluate(() => void fetch('/slow'))]);
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(490);
});
