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

import type { BrowserContext, Page, Request } from 'playwright-core';

type SettleTracker = { whenIdle: (budgetMs: number) => Promise<boolean> };

declare global {
  interface Window { __mcpAccessibilityScannerSettle?: SettleTracker }
}

const trackedContexts = new WeakMap<BrowserContext, { installed: Promise<void>; requests: Set<Request> }>();

// Runs before page scripts in every frame. It only observes: work it cannot follow
// to its end marks the frame as busy, so the caller falls back to the full delay.
function trackPendingWork() {
  const now = performance.now.bind(performance);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const nativeRequestFrame = window.requestAnimationFrame.bind(window);
  const nativeCancelFrame = window.cancelAnimationFrame.bind(window);
  const timers = new Map<number, number>();
  const frames = new Set<number>();
  const idleCallbacks = new Set<number>();
  let openTasks = 0;
  let untrackable = false;
  let heldAt = -Infinity;
  const closedRoots = new Set<WeakRef<ShadowRoot>>();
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

  // The walk below reaches open roots, including declarative ones, but not closed ones.
  intercept(Element.prototype, 'attachShadow', {
    apply(native, self, args) {
      const root: ShadowRoot = native.apply(self, args);
      if (root.mode === 'closed')
        closedRoots.add(new WeakRef(root));
      return root;
    },
  });

  // getAnimations() and querySelectorAll() stop at shadow boundaries, so check each tree.
  const isMoving = () => {
    const roots: (Document | ShadowRoot)[] = [document];
    for (const reference of closedRoots) {
      const root = reference.deref();
      if (!root)
        closedRoots.delete(reference);
      else if (root.host.isConnected)
        roots.push(root);
    }
    for (const root of roots) {
      if (root.getAnimations().some(animation => animation.pending || animation.playState === 'running')
        || root.querySelector('animate, animateTransform, animateMotion, set')
        || Array.from(root.querySelectorAll<HTMLMediaElement>('video, audio')).some(media => !media.paused))
        return true;
      for (const { shadowRoot } of root.querySelectorAll('*')) {
        if (shadowRoot)
          roots.push(shadowRoot);
      }
    }
    return false;
  };

  const isBusy = (deadline: number, budgetMs: number) => untrackable || openTasks > 0 || frames.size > 0 || idleCallbacks.size > 0 || heldAt + budgetMs + 500 > now()
    || timers.values().some(due => due <= deadline)
    || document.readyState === 'loading'
    || isMoving();

  // The timer keeps a hidden page, which gets no frames, from waiting forever.
  const nextFrame = () => new Promise<boolean>(resolve => {
    const frame = nativeRequestFrame(() => {
      nativeClearTimeout(fallback);
      nativeSetTimeout(() => resolve(true), 0);
    });
    const fallback = nativeSetTimeout(() => {
      nativeCancelFrame(frame);
      resolve(false);
    }, 100);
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
  let tracked = trackedContexts.get(browserContext);
  if (!tracked) {
    const requests = new Set<Request>();
    const finish = (request: Request) => { requests.delete(request); };
    browserContext.on('request', request => { requests.add(request); });
    browserContext.on('requestfinished', finish);
    browserContext.on('requestfailed', finish);
    tracked = { installed: browserContext.addInitScript(trackPendingWork).then(() => {}), requests };
    trackedContexts.set(browserContext, tracked);
  }
  return tracked.installed;
}

function belongsToPage(request: Request, page: Page): boolean {
  try {
    return request.frame().page() === page;
  } catch {
    // Service worker requests and the first navigation of a new page have no frame yet.
    return false;
  }
}

/**
 * Resolves to true only when every frame reports that nothing is due within the budget and
 * no request is pending, including requests that started before the current action.
 */
export async function isPageIdle(page: Page, budgetMs: number): Promise<boolean> {
  const requests = trackedContexts.get(page.context())?.requests;
  const hasPendingRequest = () => !requests || requests.values().some(request => belongsToPage(request, page));
  if (hasPendingRequest())
    return false;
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
  return await checkFrames() && (page.frames().length === 1 || await checkFrames()) && !hasPendingRequest();
}
