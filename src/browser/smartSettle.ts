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

import { settleWithin } from '@/utils/timeout';
import { callOnPageNoTrace } from '@/browser/tab';

import type { BrowserContext, Page } from 'playwright-core';

type SettleTracker = { whenIdle: (budgetMs: number) => Promise<boolean> };

declare global {
  interface Window { __mcpAccessibilityScannerSettle?: SettleTracker }
}

const trackedContexts = new WeakMap<BrowserContext, Promise<void>>();

// Runs before page scripts in every frame. It only observes: work it cannot follow
// to its end marks the frame as busy, so the caller falls back to the full delay.
function trackPendingWork() {
  const now = performance.now.bind(performance);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeRequestFrame = window.requestAnimationFrame.bind(window);
  const timers = new Map<number, number>();
  const frames = new Set<number>();
  const idleCallbacks = new Set<number>();
  let openTasks = 0;
  let untrackable = false;
  let heldAt = -Infinity;
  const shadowRoots = new Set<WeakRef<ShadowRoot>>();
  let lastActivity = now();

  const intercept = (target: object | undefined, name: string, handler: ProxyHandler<(...args: any[]) => any>) => {
    const native = target && (target as Record<string, unknown>)[name];
    if (typeof native === 'function')
      Object.defineProperty(target, name, { ...Object.getOwnPropertyDescriptor(target, name), value: new Proxy(native, handler) });
  };
  // Asks for the full delay, counted from the latest of these moments.
  const hold = (fromMs = now()) => { heldAt = Math.max(heldAt, fromMs); };

  const trackTimer = (name: string, repeats: boolean) => intercept(window, name, {
    apply(native, self, args) {
      const [callback, delay] = args;
      const due = now() + Math.max(0, Number(delay) | 0);
      if (typeof callback !== 'function') {
        if (repeats)
          untrackable = true;
        else
          hold(due);
        return native.apply(self, args);
      }
      const id: number = native.apply(self, [function(this: unknown, ...values: unknown[]) {
        lastActivity = now();
        if (repeats)
          timers.set(id, now() + Math.max(0, Number(delay) | 0));
        else
          timers.delete(id);
        return callback.apply(this, values);
      }, ...args.slice(1)]);
      timers.set(id, due);
      return id;
    },
  });
  trackTimer('setTimeout', false);
  trackTimer('setInterval', true);

  const trackCallback = (name: string, pending: Set<number>) => intercept(window, name, {
    apply(native, self, args) {
      const [callback, ...rest] = args;
      if (typeof callback !== 'function')
        return native.apply(self, args);
      const id: number = native.apply(self, [function(this: unknown, ...values: unknown[]) {
        lastActivity = now();
        pending.delete(id);
        return callback.apply(this, values);
      }, ...rest]);
      pending.add(id);
      return id;
    },
  });
  trackCallback('requestAnimationFrame', frames);
  trackCallback('requestIdleCallback', idleCallbacks);

  const forget = (name: string, pending: { delete: (id: number) => boolean }) => intercept(window, name, {
    apply(native, self, args) {
      pending.delete(Number(args[0]));
      return native.apply(self, args);
    },
  });
  forget('clearTimeout', timers);
  forget('clearInterval', timers);
  forget('cancelAnimationFrame', frames);
  forget('cancelIdleCallback', idleCallbacks);

  const { scheduler } = window as Window & { scheduler?: object };
  intercept(scheduler && Object.getPrototypeOf(scheduler), 'postTask', {
    apply(native, self, args) {
      const task: Promise<unknown> = native.apply(self, args);
      const finish = () => { openTasks--; lastActivity = now(); };
      openTasks++;
      task.then(finish, finish);
      return task;
    },
  });

  // These can call back into the page at any later time.
  const markUntrackable = { construct: (native: any, args: unknown[], newTarget: any): object => { untrackable = true; return Reflect.construct(native, args, newTarget); } };
  for (const name of ['Worker', 'SharedWorker', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource', 'BroadcastChannel', 'RTCPeerConnection'])
    intercept(window, name, markUntrackable);
  const holdOnCall: ProxyHandler<(...args: any[]) => any> = { apply(native, self, args) { hold(); return native.apply(self, args); } };
  intercept(window.IDBFactory?.prototype, 'open', holdOnCall);
  intercept(window.IDBDatabase?.prototype, 'transaction', holdOnCall);
  intercept(window.MessagePort?.prototype, 'postMessage', { apply(native, self, args) { lastActivity = now(); return native.apply(self, args); } });

  // Popups, downloads, file choosers and navigations reach the server on their own schedule.
  const leavesPage = (node: unknown) => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement || (node instanceof HTMLInputElement && node.type === 'file');
  intercept(window, 'open', holdOnCall);
  intercept(HTMLFormElement.prototype, 'submit', holdOnCall);
  intercept(HTMLElement.prototype, 'click', {
    apply(native, self, args) {
      if (leavesPage(self))
        hold();
      return native.apply(self, args);
    },
  });
  window.addEventListener('click', event => {
    if (event.composedPath().some(leavesPage))
      hold();
  }, true);
  window.addEventListener('submit', () => hold(), true);
  window.addEventListener('scroll', () => { lastActivity = now(); }, { capture: true, passive: true });
  (window as Window & { navigation?: EventTarget }).navigation?.addEventListener('navigate', event => {
    if (!(event as Event & { destination?: { sameDocument: boolean } }).destination?.sameDocument)
      hold();
  });

  // document.getAnimations() leaves out shadow trees.
  intercept(Element.prototype, 'attachShadow', {
    apply(native, self, args) {
      const root: ShadowRoot = native.apply(self, args);
      shadowRoots.add(new WeakRef(root));
      return root;
    },
  });
  document.addEventListener('DOMContentLoaded', () => {
    for (const { shadowRoot } of document.querySelectorAll('*')) {
      if (shadowRoot)
        shadowRoots.add(new WeakRef(shadowRoot));
    }
  }, { once: true });

  const isMoving = (root: Document | ShadowRoot) => root.getAnimations().some(animation => animation.pending || animation.playState === 'running')
    || !!root.querySelector('animate, animateTransform, animateMotion, set')
    || Array.from(root.querySelectorAll<HTMLMediaElement>('video, audio')).some(media => !media.paused);
  const shadowTreesMove = () => {
    for (const reference of shadowRoots) {
      const root = reference.deref();
      if (!root)
        shadowRoots.delete(reference);
      else if (root.host.isConnected && isMoving(root))
        return true;
    }
    return false;
  };

  const isBusy = (deadline: number, budgetMs: number) => untrackable || openTasks > 0 || frames.size > 0 || idleCallbacks.size > 0 || heldAt + budgetMs + 500 > now()
    || timers.values().some(due => due <= deadline)
    || document.readyState === 'loading'
    || isMoving(document) || shadowTreesMove();

  // The timer keeps a hidden page, which gets no frames, from waiting forever.
  const nextFrame = () => new Promise<boolean>(resolve => {
    nativeRequestFrame(() => nativeSetTimeout(() => resolve(true), 0));
    nativeSetTimeout(() => resolve(false), 100);
  });

  Object.defineProperty(window, '__mcpAccessibilityScannerSettle', { value: Object.freeze({
    async whenIdle(budgetMs: number) {
      const deadline = now() + budgetMs;
      for (let quietFrames = 0, checkedAt = now(); now() < deadline;) {
        if (untrackable)
          return false;
        const painted = await nextFrame();
        const quiet = painted && !isBusy(deadline, budgetMs) && lastActivity < checkedAt;
        checkedAt = now();
        quietFrames = quiet ? quietFrames + 1 : 0;
        if (quietFrames === 2)
          return true;
      }
      return false;
    },
  }) });
}

/** Must finish before the first page loads. Documents that already exist stay untracked and get the full delay. */
export function installSettleTracker(browserContext: BrowserContext): Promise<void> {
  let installed = trackedContexts.get(browserContext);
  if (!installed) {
    installed = browserContext.addInitScript(trackPendingWork).then(() => {});
    trackedContexts.set(browserContext, installed);
  }
  return installed;
}

/** Resolves to true only when every frame reports that nothing is due within the budget. */
export async function isPageIdle(page: Page, budgetMs: number): Promise<boolean> {
  const deadline = performance.now() + budgetMs;
  const checkFrames = async () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0)
      return false;
    let idle = false;
    const frames = page.frames();
    const check = callOnPageNoTrace(page, () => Promise.all(frames.map(frame =>
      frame.evaluate(budget => window.__mcpAccessibilityScannerSettle?.whenIdle(budget) ?? false, remaining))));
    await settleWithin(check.then(results => { idle = results.every(Boolean); }), remaining);
    return idle && page.frames().length === frames.length;
  };
  // A frame can hand work to one that was already checked, so confirm with a second pass.
  return await checkFrames() && (page.frames().length === 1 || await checkFrames());
}
