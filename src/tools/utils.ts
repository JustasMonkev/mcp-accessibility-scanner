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

import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { settleWithin } from '../utils/timeout.js';
import { logUnhandledError } from '../utils/log.js';

import type * as playwright from 'playwright';
import type { Request } from 'playwright';
import type { Tab } from '../tab.js';

const scheduledWorkWindowMs = 100;
// A short window for protocol events already on their way, not a DOM settle delay.
const zeroSettleDeliveryGraceMs = 2;
const pageActivityTimeoutMs = 10_000;
const targetClosedMessage = /Target (?:page, context or browser has been closed|page closed|closed)/i;
const responseBuilds = new AsyncLocalStorage<Promise<number>>();

export function runWithResponseBuild<T>(responseBuilt: Promise<number>, work: () => Promise<T>): Promise<T> {
  return responseBuilds.run(responseBuilt, work);
}

export async function waitForCompletion<R>(tab: Tab, callback: () => Promise<R>, settleMs = tab.context.config.timeouts.settle ?? 500, audit = false): Promise<R> {
  const activity = new PageActivity(tab);
  let continuesInBackground = false;
  try {
    const result = await callback();
    const firstActivityWindowMs = Math.min(scheduledWorkWindowMs, settleMs);
    const quiet = settleMs > 0 && activity.untouched() && mayBeQuiet(tab, audit) && framesAreQuiet(tab, activity, firstActivityWindowMs + settleMs);
    const settled = activity.settle(firstActivityWindowMs, settleMs);
    const finished = settled.then(() => false);
    if (!await (quiet ? Promise.race([finished, quiet.then(isQuiet => isQuiet || finished)]) : finished))
      return result;
    continuesInBackground = true;
    const responseBuilt = responseBuilds.getStore();
    const background = settled.then(() => responseBuilt && activity.afterResponseBuild(responseBuilt)).catch(logUnhandledError).finally(() => activity.dispose());
    if (tab.context.config.timeouts.settleMode === 'adaptive')
      tab.continueSettleWait(background, () => activity.end());
    else
      activity.end();
    return result;
  } finally {
    if (!continuesInBackground)
      activity.dispose();
  }
}

class PageActivity {
  private readonly _tab: Tab;
  private _browserContext: playwright.BrowserContext | undefined;
  private readonly _inFlightRequests = new Set<Request>();
  private _sawRequest = false;
  private _mainFrameNavigated = false;
  private _sawActivity = false;
  private _watching = true;
  private _waitingForIdle = false;
  private _hasEnded = false;
  private readonly _idle = Promise.withResolvers<void>();
  private readonly _firstActivity = Promise.withResolvers<void>();
  private readonly _ended = Promise.withResolvers<void>();
  private readonly _timeout: ReturnType<typeof setTimeout>;

  constructor(tab: Tab) {
    this._tab = tab;
    tab.page.on('request', this._onRequest);
    tab.page.on('requestfinished', this._onRequestSettled);
    tab.page.on('requestfailed', this._onRequestSettled);
    tab.page.on('framenavigated', this._onFrameNavigated);
    tab.page.on('frameattached', this._onActivity);
    tab.page.on('websocket', this._onActivity);
    tab.page.on('worker', this._onActivity);
    this._timeout = setTimeout(() => {
      this.dispose();
      this._idle.resolve();
    }, pageActivityTimeoutMs);
  }

  async settle(firstActivityWindowMs: number, settleMs: number): Promise<void> {
    const zeroSettle = firstActivityWindowMs <= 0;
    if (zeroSettle)
      await setImmediate();
    if (!this._sawRequest && !this._mainFrameNavigated)
      await settleWithin(this._firstActivity.promise, zeroSettle ? zeroSettleDeliveryGraceMs : firstActivityWindowMs);
    this._waitingForIdle = true;
    if (!this._inFlightRequests.size && !this._mainFrameNavigated)
      this._idle.resolve();
    await this._idle.promise;
    if (!this._hasEnded)
      await Promise.race([waitForDomOnlyWork(this._tab, settleMs), this._ended.promise]);
  }

  async afterResponseBuild(responseBuilt: Promise<number>): Promise<void> {
    const waitEndedAt = performance.now();
    const buildMs = await Promise.race([responseBuilt, this._ended.promise.then(() => 0)]);
    while (!this._hasEnded && performance.now() < waitEndedAt + buildMs)
      await settleWithin(this._ended.promise, Math.ceil(waitEndedAt + buildMs - performance.now()));
  }

  untouched(): boolean {
    return this._watching && !this._sawActivity;
  }

  watchServiceWorkers(): void {
    this._browserContext = this._tab.page.context();
    this._browserContext.on('serviceworker', this._onActivity);
  }

  end(): void {
    this._hasEnded = true;
    this.dispose();
    this._firstActivity.resolve();
    this._idle.resolve();
    this._ended.resolve();
  }

  dispose(): void {
    this._watching = false;
    this._tab.page.off('request', this._onRequest);
    this._tab.page.off('requestfinished', this._onRequestSettled);
    this._tab.page.off('requestfailed', this._onRequestSettled);
    this._tab.page.off('framenavigated', this._onFrameNavigated);
    this._tab.page.off('frameattached', this._onActivity);
    this._tab.page.off('websocket', this._onActivity);
    this._tab.page.off('worker', this._onActivity);
    this._browserContext?.off('serviceworker', this._onActivity);
    clearTimeout(this._timeout);
  }

  private _onActivity = () => {
    this._sawActivity = true;
  };

  private _onRequest = (request: Request) => {
    this._sawActivity = true;
    this._sawRequest = true;
    this._inFlightRequests.add(request);
    this._firstActivity.resolve();
  };

  private _onRequestSettled = (request: Request) => {
    this._sawActivity = true;
    this._inFlightRequests.delete(request);
    if (this._waitingForIdle && !this._inFlightRequests.size)
      this._idle.resolve();
  };

  private _onFrameNavigated = (frame: playwright.Frame) => {
    this._sawActivity = true;
    this._firstActivity.resolve();
    if (frame.parentFrame())
      return;
    this._mainFrameNavigated = true;
    this.dispose();
    void this._tab.waitForLoadState('load').then(this._idle.resolve);
  };
}

async function waitForDomOnlyWork(tab: Tab, settleMs: number): Promise<void> {
  if (settleMs <= 0 || tab.page.isClosed())
    return;
  try {
    await tab.waitForTimeout(settleMs);
  } catch (error) {
    const pageClosedWhileSettling = tab.page.isClosed() && error instanceof Error && targetClosedMessage.test(error.message);
    if (!pageClosedWhileSettling)
      throw error;
  }
}

export async function waitUnlessQuiet(tab: Tab, ms: number): Promise<void> {
  let remainingMs = ms;
  if (ms > 0 && mayBeQuiet(tab, true)) {
    const startedAt = performance.now();
    const activity = new PageActivity(tab);
    try {
      if (await framesAreQuiet(tab, activity, ms))
        return;
    } finally {
      activity.dispose();
    }
    remainingMs = Math.max(0, ms - (performance.now() - startedAt));
  }
  await tab.waitForTimeout(remainingMs);
}

function mayBeQuiet(tab: Tab, audit: boolean): boolean {
  const config = tab.context.config;
  return config.browser?.browserName === 'chromium' && (config.timeouts.settleMode === 'adaptive-audits' || (config.timeouts.settleMode === 'adaptive' && !audit)) && tab.page.context().browser()?.browserType().name() === 'chromium' && tab.documentLoadObserved() && !tab.page.workers().length && !tab.page.context().serviceWorkers().length && !tab.hasOpenWebSocket() && !tab.hasOpenRequest();
}

async function framesAreQuiet(tab: Tab, activity: PageActivity, budgetMs: number): Promise<boolean> {
  activity.watchServiceWorkers();
  const page = tab.page;
  let framesQuiet = false;
  await settleWithin(callOnPageNoTrace(page, () => Promise.all(page.frames().map(frame => frameIsQuiet(frame, budgetMs)))).then(verdicts => {
    framesQuiet = verdicts.every(Boolean);
  }), budgetMs);
  await setImmediate();
  return framesQuiet && activity.untouched();
}

type ProbeTimerIds = { timeOrigin: number, used: number };
const probeTimerIds = new WeakMap<playwright.Frame, ProbeTimerIds>();
const probingFrames = new WeakSet<playwright.Frame>();

async function frameIsQuiet(frame: playwright.Frame, budgetMs: number): Promise<boolean> {
  if (probingFrames.has(frame))
    return false;
  probingFrames.add(frame);
  try {
    const { quiet, ...timerIds } = await frame.evaluate(quietProbe, { ...probeTimerIds.get(frame) ?? { timeOrigin: 0, used: 0 }, budgetMs });
    probeTimerIds.set(frame, timerIds);
    return quiet;
  } finally {
    probingFrames.delete(frame);
  }
}

async function quietProbe({ timeOrigin, used, budgetMs }: ProbeTimerIds & { budgetMs: number }): Promise<ProbeTimerIds & { quiet: boolean }> {
  const ownTimers = performance.timeOrigin === timeOrigin ? used : 0;
  const verdict = (quiet: boolean, timersUsed: number) => ({ timeOrigin: performance.timeOrigin, used: ownTimers + timersUsed, quiet });
  const nextTimerId = () => {
    const id = window.setTimeout(() => {});
    window.clearTimeout(id);
    return id;
  };
  const openRoots = () => {
    const roots: (Document | ShadowRoot)[] = [document];
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      while (walker.nextNode()) {
        const shadowRoot = (walker.currentNode as Element).shadowRoot;
        if (shadowRoot)
          roots.push(shadowRoot);
      }
    }
    return roots;
  };
  const animating = (roots: (Document | ShadowRoot)[]) => roots.some(root => root.getAnimations().some(animation => animation.pending || animation.playState === 'running'));
  if (document.visibilityState !== 'visible' || document.readyState !== 'complete' || typeof scheduler === 'undefined')
    return verdict(false, 0);
  if (nextTimerId() !== ownTimers + 1)
    return verdict(false, 1);
  const roots = openRoots();
  if (animating(roots))
    return verdict(false, 1);
  let deadlineId = 0;
  const deadline = new Promise<never>((_, reject) => {
    deadlineId = window.setTimeout(reject, budgetMs);
  });
  const beforeDeadline = <T>(promise: Promise<T>) => Promise.race([promise, deadline]);
  let frameId = 0;
  const nextFrame = () => beforeDeadline(new Promise<void>(resolve => {
    frameId = requestAnimationFrame(() => resolve());
  }));
  let changed = false;
  const onChange = () => {
    changed = true;
  };
  const observer = new MutationObserver(onChange);
  const watched: (Document | ShadowRoot)[] = [];
  let firstFrameId = 0;
  let lastFrameId = 0;
  try {
    await nextFrame();
    firstFrameId = frameId;
    for (const root of roots) {
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
      root.addEventListener('scroll', onChange, { capture: true, passive: true });
      watched.push(root);
    }
    await nextFrame();
    await nextFrame();
    await nextFrame();
    await beforeDeadline(scheduler.postTask(() => {}, { priority: 'background' }));
    lastFrameId = requestAnimationFrame(() => {});
    cancelAnimationFrame(lastFrameId);
    changed ||= observer.takeRecords().length > 0;
  } catch {
    return verdict(false, 2);
  } finally {
    cancelAnimationFrame(frameId);
    window.clearTimeout(deadlineId);
    observer.disconnect();
    for (const root of watched)
      root.removeEventListener('scroll', onChange, { capture: true });
  }
  const timerIdsUnused = nextTimerId() === ownTimers + 3;
  if (changed || lastFrameId !== firstFrameId + 4 || !timerIdsUnused)
    return verdict(false, 3);
  const rootsNow = openRoots();
  const watchedRoots = new Set(watched);
  return verdict(rootsNow.every(root => watchedRoots.has(root)) && !animating(rootsNow), 3);
}

export async function generateLocator(locator: playwright.Locator): Promise<string> {
  try {
    return (await locator.normalize()).toString();
  } catch {
    const locatorText = String(locator);
    return locatorText === '[object Object]' ? `locator('<unresolved>')` : locatorText;
  }
}

export async function callOnPageNoTrace<T>(page: playwright.Page, callback: (page: playwright.Page) => Promise<T>): Promise<T> {
  const internalPage = page as playwright.Page & { _wrapApiCall: (callback: () => Promise<T>, options: { internal: boolean }) => Promise<T> };
  return await internalPage._wrapApiCall(() => callback(page), { internal: true });
}
