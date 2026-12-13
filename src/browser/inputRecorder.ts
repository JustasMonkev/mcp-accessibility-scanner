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

import { sleep } from '../utils/timeout.js';
import { logUnhandledError } from '../utils/log.js';
import * as javascript from '../utils/codegen.js';
import type * as playwright from 'playwright-core';
import type * as actions from './actions.js';
import type { SessionLog } from './sessionLog.js';
import type { Tab } from './tab.js';

export const recorderBufferMs = 500;
const expectPrelude = "const { expect } = require('playwright/test');";
const recorderParams = { language: 'javascript' };

export type RecordedAction = { page: playwright.Page; code: string; sequence?: number };
export type RecordingTarget = { actions: RecordedAction[]; pageIndexes: Map<playwright.Page, number>; state: { stopping: boolean } };
export type Recording = { target: RecordingTarget; ready: Promise<playwright.BrowserContext>; lastActivityAt: number };

type RecorderHost = {
  readonly sessionLog: SessionLog | undefined;
  tabForPage(page: playwright.Page): Tab | undefined;
  isRunningToolForRecording(buffered: boolean): boolean;
  markRecordingActivity(): void;
};

type RecorderSink = {
  actionAdded: (page: playwright.Page, data: actions.Action | actions.ActionInContext, code: string) => void;
  actionUpdated: (page: playwright.Page, data: actions.Action | actions.ActionInContext, code: string) => void;
  signalAdded: (page: playwright.Page, data: actions.Signal | actions.SignalInContext, code: string) => void;
};

type PlaywrightRecorderControl = {
  _startRecording(params: typeof recorderParams, sink: RecorderSink): Promise<void>;
  _stopRecording(): Promise<void>;
};

function addMissingPageAlias(recorded: RecordedAction[], page: playwright.Page, code: string, pageIndexes: Map<playwright.Page, number>, browserContext: playwright.BrowserContext) {
  const alias = code.match(/^\s*await\s+(page\d*)\./m)?.[1] ?? code.match(/^\s*await\s+expect\((page\d*)(?:\.|\))/m)?.[1];
  if (!alias || alias === 'page')
    return;
  const decl = new RegExp(`^\\s*const\\s+${alias}\\s*=`, 'm');
  if (decl.test(code) || recorded.some(a => decl.test(a.code)))
    return;
  const initialIndex = pageIndexes.get(page);
  const pageIndex = initialIndex ?? browserContext.pages().indexOf(page);
  if (pageIndex === -1)
    return;
  const entry = { page, code: `const ${alias} = context.pages()[${pageIndex}];` };
  if (initialIndex === undefined)
    recorded.push(entry);
  else
    recorded.unshift(entry);
}

class RecorderHub {
  readonly recorders = new Set<InputRecorder>();
  readonly recordings = new Map<RecorderHost, RecordingTarget>();
  starting = 0;
  readonly ready: Promise<void>;
  private readonly _lastActionSequence = new WeakMap<playwright.Page, number>();
  private _actionSequence = 0;
  private _armed = false;
  private _transition = Promise.resolve();

  constructor(private readonly _browserContext: playwright.BrowserContext) {
    this.ready = this.ensureArmed();
  }

  ensureArmed(): Promise<void> {
    return this._enqueue(async () => {
      if (!this._armed) {
        await this._control()._startRecording(recorderParams, this._sink);
        this._armed = true;
      }
    });
  }

  standbyIfIdle(): Promise<void> {
    return this._enqueue(async () => {
      if (this.starting || this.recorders.size || this.recordings.size)
        return;
      try { await this._control()._stopRecording(); } finally { this._armed = false; }
    });
  }

  private _control(): PlaywrightRecorderControl {
    const ctx = this._browserContext as playwright.BrowserContext & Partial<PlaywrightRecorderControl>;
    if (typeof ctx._startRecording !== 'function' || typeof ctx._stopRecording !== 'function')
      throw new Error('This Playwright browser context does not support input recording.');
    return ctx as PlaywrightRecorderControl;
  }

  private _enqueue(callback: () => Promise<void>): Promise<void> {
    const result = this._transition.then(callback, callback);
    this._transition = result.catch(() => {});
    return result;
  }

  private _dispatch(buffered: boolean, flushable: boolean, log: (r: InputRecorder) => void, record: (t: RecordingTarget) => void): void {
    const contexts = new Set<RecorderHost>([...recorderContexts.get(this._browserContext) ?? [], ...this.recordings.keys()]);
    const running = [...contexts].filter(c => c.isRunningToolForRecording(buffered));
    if (!running.length)
      this.recorders.forEach(log);
    for (const [context, target] of this.recordings) {
      if ((!target.state.stopping || flushable) && !running.some(rc => rc !== context)) {
        record(target);
        context.markRecordingActivity();
      }
    }
  }

  private readonly _sink: RecorderSink = {
    actionAdded: (page, data, code) => {
      const sequence = ++this._actionSequence;
      this._lastActionSequence.set(page, sequence);
      const action = 'action' in data ? data.action : data;
      const isAssertion = action.name.startsWith('assert');
      if (isAssertion)
        code = code.replace(/^(\s*)\/\/ ?/gm, '$1');
      const buffered = (action.name === 'click' && action.button === 'left') || action.name === 'navigate';
      this._dispatch(buffered, buffered || action.name === 'closePage',
          r => r.logActionAdded(page, action, isAssertion ? `${expectPrelude}\n${code}` : code, sequence),
          target => {
            if (isAssertion && !target.actions.some(r => r.code === expectPrelude))
              target.actions.push({ page, code: expectPrelude });
            addMissingPageAlias(target.actions, page, code, target.pageIndexes, this._browserContext);
            target.actions.push({ page, code, sequence });
          });
    },
    actionUpdated: (page, data, code) => {
      const sequence = this._lastActionSequence.get(page);
      if (sequence === undefined)
        return;
      const action = 'action' in data ? data.action : data;
      this._dispatch(true, true, r => r.logActionUpdated(page, action, code, sequence), target => {
        const recorded = target.actions.findLast(c => c.sequence === sequence);
        if (recorded)
          recorded.code = code;
      });
    },
    signalAdded: (page, data, code) => {
      const sequence = this._lastActionSequence.get(page);
      const signal = 'signal' in data ? data.signal : data;
      this._dispatch(true, true, r => r.logSignalAdded(page, signal, code, sequence), target => {
        const recorded = sequence === undefined ? undefined : target.actions.findLast(c => c.sequence === sequence);
        if (recorded && code)
          recorded.code = code;
      });
    },
  };
}

const recorderHubs = new WeakMap<playwright.BrowserContext, RecorderHub>();
const recorderContexts = new WeakMap<playwright.BrowserContext, Set<RecorderHost>>();

export class InputRecorder {
  private _lastActions = new WeakMap<playwright.Page, { action: actions.Action; sequence: number }>();

  private constructor(private readonly _context: RecorderHost, private readonly _browserContext: playwright.BrowserContext) {}

  static async create(context: RecorderHost, browserContext: playwright.BrowserContext) {
    const recorder = new InputRecorder(context, browserContext);
    const existingHub = recorderHubs.get(browserContext);
    const hub = InputRecorder._ensureHub(browserContext);
    hub.recorders.add(recorder);
    try {
      await hub.ready;
      if (existingHub)
        await hub.ensureArmed();
    } catch (error) {
      hub.recorders.delete(recorder);
      throw error;
    }
    return recorder;
  }

  static attachContext(context: RecorderHost, browserContext: playwright.BrowserContext): () => void {
    let contexts = recorderContexts.get(browserContext);
    if (!contexts)
      recorderContexts.set(browserContext, contexts = new Set());
    contexts.add(context);
    return () => contexts.delete(context);
  }

  static async startRecording(context: RecorderHost, browserContext: playwright.BrowserContext, target: RecordingTarget): Promise<void> {
    const existingHub = recorderHubs.get(browserContext);
    const hub = InputRecorder._ensureHub(browserContext);
    ++hub.starting;
    try {
      await hub.ready;
      if (existingHub) {
        await sleep(recorderBufferMs);
        await hub.ensureArmed();
      }
      browserContext.pages().forEach((page, index) => target.pageIndexes.set(page, index));
      hub.recordings.set(context, target);
    } catch (error) {
      if (hub.recordings.get(context) === target)
        hub.recordings.delete(context);
      throw error;
    } finally {
      --hub.starting;
    }
  }

  static async stopRecording(context: RecorderHost, browserContext: playwright.BrowserContext, target: RecordingTarget): Promise<void> {
    const hub = recorderHubs.get(browserContext);
    await sleep(recorderBufferMs);
    if (hub?.recordings.get(context) === target) {
      hub.recordings.delete(context);
      await hub.standbyIfIdle().catch(logUnhandledError);
    }
  }

  dispose() {
    const hub = recorderHubs.get(this._browserContext);
    hub?.recorders.delete(this);
    void hub?.standbyIfIdle().catch(logUnhandledError);
  }

  private static _ensureHub(browserContext: playwright.BrowserContext): RecorderHub {
    const existing = recorderHubs.get(browserContext);
    if (existing)
      return existing;
    const created = new RecorderHub(browserContext);
    created.ready.catch(() => {
      if (recorderHubs.get(browserContext) === created)
        recorderHubs.delete(browserContext);
    });
    recorderHubs.set(browserContext, created);
    return created;
  }

  logActionAdded(page: playwright.Page, action: actions.Action, code: string, sequence: number) {
    this._lastActions.set(page, { action, sequence });
    logToSession(this._context, page, action, code, false);
  }

  logActionUpdated(page: playwright.Page, action: actions.Action, code: string, sequence: number) {
    if (this._lastActions.get(page)?.sequence !== sequence)
      return;
    this._lastActions.set(page, { action, sequence });
    logToSession(this._context, page, action, code, true);
  }

  logSignalAdded(page: playwright.Page, signal: actions.Signal, code: string, sequence?: number) {
    const lastAction = this._lastActions.get(page);
    if (sequence !== undefined && lastAction?.sequence !== sequence)
      return;
    if (signal.name !== 'navigation') {
      if (code && lastAction)
        logToSession(this._context, page, lastAction.action, code, true);
      return;
    }
    logToSession(this._context, page, { name: 'navigate', url: signal.url, signals: [] }, `await page.goto(${javascript.quote(signal.url)});`, false);
  }
}

function logToSession(context: RecorderHost, page: playwright.Page, action: actions.Action, code: string, isUpdate: boolean) {
  const tab = context.tabForPage(page);
  if (tab)
    context.sessionLog?.logUserAction(action, tab, code, isUpdate);
}
