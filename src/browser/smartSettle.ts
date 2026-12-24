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

import { randomUUID } from 'node:crypto';

import { settleWithin } from '@/utils/timeout';
import { callOnPageNoTrace } from '@/browser/tab';

import type { BrowserContext, Frame, Page, Request } from 'playwright-core';

type SettleTracker = { whenIdle: (budgetMs: number) => Promise<boolean> };
type SettleTrackerKey = `__mcpAccessibilityScannerSettle_${string}`;

declare global {
  interface Window { [key: SettleTrackerKey]: SettleTracker | undefined }
}

const frameChanges = ['frameattached', 'framedetached', 'framenavigated'] as const;
// `key` names the tracker in the page. It is random, so a page the server did not instrument cannot pose as an idle one.
const trackedContexts = new WeakMap<BrowserContext, { installed: Promise<void>; key: SettleTrackerKey; requests: Set<Request> }>();
// One action checks a frame at most twice at the same time. More unanswered checks mean the frame is stuck.
const maxUnansweredChecks = 2;
const unansweredChecks = new WeakMap<Frame, number>();

// Runs before page scripts in every frame. It only observes: work it cannot follow
// to its end marks the frame as busy, so the caller falls back to the full delay.
function trackPendingWork(key: string) {
  const now = performance.now.bind(performance);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const nativeRequestFrame = window.requestAnimationFrame.bind(window);
  const nativeCancelFrame = window.cancelAnimationFrame.bind(window);
  // Pages can give a function its own `apply`, which the browser ignores when it calls that function.
  const invoke: (target: (...args: any[]) => any, self: unknown, args: unknown[]) => any = Function.prototype.call.bind(Function.prototype.apply);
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
      const callback = args[0];
      if (typeof callback !== 'function') {
        // The browser converts the code before the delay, and either can run page code, so only read a plain number.
        if (repeats || !['number', 'undefined'].includes(typeof args[1]))
          untrackable = true;
        else
          hold(now() + Math.max(0, args[1] | 0));
        return invoke(native, self, args);
      }
      // Converting can run page code, so do it once, the way the browser does, and pass the result on.
      const delay = args[1] | 0;
      if (args.length > 1)
        args[1] = delay;
      const due = now() + Math.max(0, delay);
      const id: number = invoke(native, self, [function(this: unknown, ...values: unknown[]) {
        lastActivity = now();
        if (repeats)
          timers.set(id, now() + Math.max(0, delay));
        else
          timers.delete(id);
        return invoke(callback, this, values);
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
        return invoke(native, self, args);
      const id: number = invoke(native, self, [function(this: unknown, ...values: unknown[]) {
        lastActivity = now();
        pending.delete(id);
        return invoke(callback, this, values);
      }, ...rest]);
      pending.add(id);
      return id;
    },
  });
  trackCallback('requestAnimationFrame', frames);
  trackCallback('requestIdleCallback', idleCallbacks);

  const forget = (name: string, pending: { delete: (id: number) => boolean }) => intercept(window, name, {
    apply(native, self, args) {
      if (args.length > 0)
        args[0] |= 0;
      pending.delete(args[0]);
      return invoke(native, self, args);
    },
  });
  forget('clearTimeout', timers);
  forget('clearInterval', timers);
  forget('cancelAnimationFrame', frames);
  forget('cancelIdleCallback', idleCallbacks);

  const { scheduler } = window as Window & { scheduler?: object };
  intercept(scheduler && Object.getPrototypeOf(scheduler), 'postTask', {
    apply(native, self, args) {
      const task: Promise<unknown> = invoke(native, self, args);
      openTasks++;
      // Return the derived promise: handling the original would hide an unhandled rejection from the page.
      return task.finally(() => { openTasks--; lastActivity = now(); });
    },
  });

  // These can call back into the page at any later time.
  const markUntrackable = { construct: (native: any, args: unknown[], newTarget: any): object => { untrackable = true; return Reflect.construct(native, args, newTarget); } };
  for (const name of ['Worker', 'SharedWorker', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource', 'BroadcastChannel', 'RTCPeerConnection'])
    intercept(window, name, markUntrackable);
  const holdOnCall: ProxyHandler<(...args: any[]) => any> = { apply(native, self, args) { hold(); return invoke(native, self, args); } };
  intercept(window.IDBFactory?.prototype, 'open', holdOnCall);
  intercept(window.IDBDatabase?.prototype, 'transaction', holdOnCall);
  intercept(window.MessagePort?.prototype, 'postMessage', { apply(native, self, args) { lastActivity = now(); return invoke(native, self, args); } });

  // Popups, downloads, file choosers and navigations reach the server on their own schedule.
  const leavesPage = (node: unknown) => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement || (node instanceof HTMLInputElement && node.type === 'file');
  intercept(window, 'open', holdOnCall);
  intercept(HTMLFormElement.prototype, 'submit', holdOnCall);
  intercept(HTMLElement.prototype, 'click', {
    apply(native, self, args) {
      if (leavesPage(self))
        hold();
      return invoke(native, self, args);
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
      const root: ShadowRoot = invoke(native, self, args);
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

  Object.defineProperty(window, key, { value: Object.freeze({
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
    const key: SettleTrackerKey = `__mcpAccessibilityScannerSettle_${randomUUID()}`;
    const requests = new Set<Request>();
    const finish = (request: Request) => { requests.delete(request); };
    browserContext.on('request', request => { requests.add(request); });
    browserContext.on('requestfinished', finish);
    browserContext.on('requestfailed', finish);
    tracked = { installed: browserContext.addInitScript(trackPendingWork, key).then(() => {}), key, requests };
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

async function checkFrame(frame: Frame, key: SettleTrackerKey, budgetMs: number): Promise<boolean> {
  unansweredChecks.set(frame, (unansweredChecks.get(frame) ?? 0) + 1);
  try {
    return await frame.evaluate(({ name, budget }) => window[name]?.whenIdle(budget) ?? false, { name: key, budget: budgetMs });
  } finally {
    unansweredChecks.set(frame, (unansweredChecks.get(frame) ?? 1) - 1);
  }
}

/**
 * Resolves to true only when every frame reports that nothing is due within the budget and
 * no request is pending, including requests that started before the current action.
 */
export async function isPageIdle(page: Page, budgetMs: number): Promise<boolean> {
  const tracked = trackedContexts.get(page.context());
  if (!tracked)
    return false;
  const { key, requests } = tracked;
  const hasPendingRequest = () => requests.values().some(request => belongsToPage(request, page));
  if (hasPendingRequest())
    return false;
  const deadline = performance.now() + budgetMs;
  const checkFrames = async () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0)
      return false;
    const frames = page.frames();
    if (frames.some(frame => (unansweredChecks.get(frame) ?? 0) >= maxUnansweredChecks))
      return false;
    let idle = false;
    // Matching frame counts would miss a frame that was swapped or got a new document after it passed.
    let childFrameChanged = false;
    const onFrameChange = (frame: Frame) => { childFrameChanged ||= frame !== page.mainFrame(); };
    for (const event of frameChanges)
      page.on(event as 'framenavigated', onFrameChange);
    const check = callOnPageNoTrace(page, () => Promise.all(frames.map(frame => checkFrame(frame, key, remaining))));
    await settleWithin(check.then(results => { idle = results.every(Boolean); }), remaining);
    for (const event of frameChanges)
      page.off(event as 'framenavigated', onFrameChange);
    return idle && !childFrameChanged;
  };
  // A frame can hand work to one that was already checked, so confirm with a second pass.
  return await checkFrames() && (page.frames().length === 1 || await checkFrames()) && !hasPendingRequest();
}
