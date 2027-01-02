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
import { measure } from '@/utils/telemetry';
import { errorMessage, logUnhandledError, testDebug } from '@/utils/log';
import { createShortGuid } from '@/utils/guid';
import { truncateDataUrls } from '@/utils/dataUrl';
import { truncateWithMarker } from '@/utils/fileUtils';
import { formatDownloadError, Tab, type ToolInfo } from '@/browser/tab';
import { outputFile } from '@/config';
import { assertNetworkPolicySupported, ensureNetworkPolicyRoutes } from '@/networkPolicy';
import { smartSettleUnsupported } from '@/optionLists';
import { installSettleTracker } from '@/browser/smartSettle';
import { InputRecorder, recorderBufferMs, type Recording, type RecordingTarget } from '@/browser/inputRecorder';
import { rejectAfterTimeout, rejectOnAbort, settleWithin } from '@/utils/timeout';
import type { BrowserContext, Page } from 'playwright-core';
import type { FullConfig } from '@/config';
import type { BrowserContextFactory, ClientInfo, ContextHandle } from '@/browser/browserContextFactory';
import type { SessionLog } from '@/browser/sessionLog';

const recorderControlTools = new Set(['browser_start_recording', 'browser_stop_recording']);
const teardownTools = new Set(['browser_close', 'browser_session_close']);
const idleResumeNotice = 'The browser connection was released after inactivity and has been reopened. Use browser_navigate to navigate again if needed; previous element references are no longer valid.';
const contextClosedWhileOpeningTabMessage = 'The browser context closed while a tab was being opened.';
const pageCloseTimeoutMs = 5_000;
const pendingDownloadDrainTimeoutMs = 30_000;
const maxRetainedDownloadErrors = 20;
const maxRetainedClosedCurrentTabs = 20;
const maxClosedCurrentTabUrlBytes = 2000;

const pendingPageCloses = new WeakMap<Page, Promise<void>>();
const liveContexts = new Set<Context>();

type RunningTool = { name: string; exclusive: boolean; context: Context; held?: boolean; pages: Set<Page> };
type PageClaim = { name: string; context: Context; canceled: AbortController };
type TraceHub = { users: number; ready: Promise<unknown> };
type IdleGroup = { browserContext: BrowserContext; contexts: Set<Context>; timer?: ReturnType<typeof setTimeout>; closing?: Promise<void> };
type BrowserSessionBroker = { open(): Promise<string>; close(id: string): Promise<void> };

type ContextOptions = {
  tools: ToolInfo[];
  modalStateTools?: ToolInfo[];
  config: FullConfig;
  browserContextFactory: BrowserContextFactory;
  sessionLog: (() => Promise<SessionLog | undefined>) | undefined;
  clientInfo: ClientInfo;
  browserSessions?: BrowserSessionBroker;
  browserSession?: boolean;
  browserSessionId?: string;
};

const pageClaims = new WeakMap<Page, PageClaim>();
const pageCalls = new WeakMap<Page, Set<RunningTool>>();
const activeToolCall = new AsyncLocalStorage<RunningTool>();
const traceHubs = new WeakMap<BrowserContext, TraceHub>();
const idleGroups = new WeakMap<BrowserContext, IdleGroup>();

function getOrCreate<K extends object, V>(map: WeakMap<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (!value)
    map.set(key, value = create());
  return value;
}

const pageClaimedError = (name: string, claim: PageClaim) =>
  new Error(`Tool "${name}" is busy because "${claim.name}", started by another client sharing this browser, requires exclusive access to this page until it finishes and restores the page.`);

function releaseOnce(release: () => void): () => void {
  let released = false;
  return () => {
    if (released)
      return;
    released = true;
    release();
  };
}

async function closePage(page: Page, timeoutMs: number): Promise<void> {
  const maxAttempts = 3;
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      break;
    const close = getOrCreate(pendingPageCloses, page, () => {
      const closePromise = page.close();
      const clear = () => {
        if (pendingPageCloses.get(page) === closePromise)
          pendingPageCloses.delete(page);
      };
      void closePromise.then(clear, clear);
      return closePromise;
    });
    try {
      await rejectAfterTimeout(close, remaining, `Timed out after ${timeoutMs}ms while closing the page.`);
    } catch (error) {
      if (!page.isClosed())
        throw error;
    }
    if (page.isClosed())
      return;
  }
  throw new Error(`Failed to close the page after ${maxAttempts} attempts within ${timeoutMs}ms.`);
}

async function acquireTrace(browserContext: BrowserContext): Promise<void> {
  const hub = getOrCreate(traceHubs, browserContext, () => {
    const created: TraceHub = {
      users: 0,
      // Without `live`, stopping deletes the recorded files.
      ready: browserContext.tracing.start({ name: `trace-${createShortGuid()}`, screenshots: false, snapshots: true, sources: false, live: true }),
    };
    created.ready.catch(() => {
      if (traceHubs.get(browserContext) === created)
        traceHubs.delete(browserContext);
    });
    return created;
  });
  hub.users++;
  await hub.ready;
}

async function releaseTrace(browserContext: BrowserContext): Promise<void> {
  const hub = traceHubs.get(browserContext);
  if (!hub || --hub.users)
    return;
  traceHubs.delete(browserContext);
  try {
    await browserContext.tracing.stop();
  } catch (originalError) {
    try {
      await browserContext.tracing.stop();
    } catch {
      throw originalError;
    }
  }
}

export class Context {
  readonly tools: ToolInfo[];
  readonly modalStateTools: ToolInfo[];
  readonly config: FullConfig;
  readonly options: ContextOptions;
  private _browserContextPromise: Promise<ContextHandle> | undefined;
  private _browserContextFactory: BrowserContextFactory;
  private _tabs: Tab[] = [];
  private _currentTab: Tab | undefined;
  private _clientClosingPages = new WeakSet<Page>();
  private _promotedCurrentTab: Tab | undefined;
  private _trailingPromotedClosures = 0;
  private _closedCurrentTabUrls: string[] = [];
  private _omittedClosedCurrentTabs = 0;
  private _clientInfo: ClientInfo;
  private _closeBrowserContextPromise: Promise<void> | undefined;
  private _runningTools: RunningTool[] = [];
  private _callsByRelease = new WeakMap<() => void, RunningTool>();
  private _pageClaims = new Map<Page, PageClaim>();
  private _sessionHolds = 0;
  private _lastToolCallEndedAt = -Infinity;
  private _pendingDownloads = new Set<Promise<unknown>>();
  private _openingPages = new Set<Promise<unknown>>();
  private _openingTab: { attaching: Promise<unknown>; request: Promise<void>; waiting: (AbortSignal | undefined)[] } | undefined;
  private _downloadErrors: string[] = [];
  private _omittedDownloadErrors = 0;
  private _abortController = new AbortController();
  private _contextCleanups: (() => void)[] = [];
  private _recordingStartFinished: Promise<void> | undefined;
  private _recording: Recording | undefined;
  private _recordingStops = new Set<Promise<void>>();
  private _closeAfterRecording = false;
  private _sessionLog: SessionLog | undefined;
  private _idleGroup: IdleGroup | undefined;
  private _lastActivityAt = Date.now();
  private _idleClosePromise: Promise<void> | undefined;

  constructor(options: ContextOptions) {
    this.tools = options.tools;
    this.modalStateTools = options.modalStateTools ?? options.tools;
    this.config = options.config;
    this.options = options;
    this._browserContextFactory = options.browserContextFactory;
    this._clientInfo = options.clientInfo;
    testDebug('create context');
    liveContexts.add(this);
  }

  static async disposeAll() { await Promise.all([...liveContexts].map(ctx => ctx.dispose())); }

  get sessionLog(): SessionLog | undefined { return this._sessionLog; }
  tabs(): Tab[] { return this._tabs; }
  tabListing() { return this._tabs.map(tab => ({ title: tab.lastTitle(), url: tab.page.url(), current: tab.isCurrentTab() })); }
  closedCurrentTabs() {
    return { urls: this._closedCurrentTabUrls.slice(), omitted: this._omittedClosedCurrentTabs };
  }

  consumeClosedCurrentTabs(retainedCount: number, omittedCount: number): void {
    this._closedCurrentTabUrls.splice(0, retainedCount);
    this._omittedClosedCurrentTabs -= omittedCount;
    this._trailingPromotedClosures = 0;
  }

  acknowledgeCurrentTab(acknowledgedTab: Tab | undefined): void {
    if (acknowledgedTab && acknowledgedTab === this._promotedCurrentTab)
      this._promotedCurrentTab = undefined;
  }
  useTabs(): Tab[] { return this._tabs.map(tab => this._useTab(tab)); }
  tabForPage(page: Page): Tab | undefined { return this._tabs.find(tab => tab.page === page); }
  toolSignal(signal?: AbortSignal) { return signal ? AbortSignal.any([signal, this._abortController.signal]) : this._abortController.signal; }
  recordingActivityAt(): number | undefined { return this._recording?.lastActivityAt; }
  outputFile(name: string, exclusive = false): Promise<string> { return outputFile(this.config, name, exclusive); }
  hasPendingDownloads(): boolean { return this._pendingDownloads.size > 0; }
  hasTool(name: string): boolean { return this.tools.some(tool => tool.schema.name === name); }
  disconnectsOnClose(): boolean { return !!this._browserContextFactory.disconnectsOnClose; }
  get ownsBrowser(): boolean { return this._browserContextFactory.ownsBrowser === true; }
  sharesExternalBrowserContext(): boolean { return !!this._browserContextFactory.sharedContext; }
  private _answersDialog(name: string): boolean { return this.modalStateTools.some(tool => tool.schema.name === name && tool.clearsModalState === 'dialog'); }

  async resolveSessionLog(): Promise<SessionLog | undefined> {
    this._sessionLog ??= await this.options.sessionLog?.();
    return this._sessionLog;
  }

  async updateTabTitles(except?: Tab): Promise<void> {
    await Promise.allSettled(this._tabs.filter(tab => tab !== except).map(tab => tab.updateTitle()));
  }

  currentTab(forCall?: () => void): Tab | undefined {
    if (!forCall)
      return this._currentTab;
    const pages = this._callsByRelease.get(forCall)?.pages;
    const open = this._tabs.filter(tab => pages?.has(tab.page) && !tab.page.isClosed());
    if (this._currentTab && open.includes(this._currentTab))
      return this._currentTab;
    return open.length === 1 ? open[0] : undefined;
  }

  currentTabOrDie(): Tab {
    if (!this._currentTab)
      throw new Error('No open pages available. Use the "browser_navigate" tool to navigate to a page first.');
    return this._useTab(this._currentTab);
  }

  // A shared browser can already have tabs before this session attaches; attach so tools that need a tab see them.
  async attachSharedBrowserContext(signal?: AbortSignal): Promise<void> {
    const factory = this._browserContextFactory;
    if (!this._currentTab && factory.sharedContext && !factory.attachNeedsUser)
      await rejectOnAbort(() => this._ensureBrowserContext(), signal);
  }

  // A listing opens no tab, and does not launch a browser that would only start empty.
  // It still connects to an attached browser or a launched application, which bring tabs of their own.
  async attachForTabListing(signal?: AbortSignal): Promise<void> {
    const { createsEmptyContext, ownsBrowser } = this._browserContextFactory;
    if (this._browserContextPromise || !(createsEmptyContext || ownsBrowser))
      await rejectOnAbort(() => this._ensureBrowserContext(), signal);
    if (this._currentTab)
      this._useTab(this._currentTab);
  }

  private _useTab(tab: Tab): Tab {
    const call = activeToolCall.getStore();
    if (call?.context !== this || !this._runningTools.includes(call))
      return tab;
    const claim = pageClaims.get(tab.page);
    if (claim && claim.context !== this && !this._answersDialog(call.name))
      throw pageClaimedError(call.name, claim);
    getOrCreate(pageCalls, tab.page, () => new Set()).add(call);
    call.pages.add(tab.page);
    return tab;
  }

  async newTab(): Promise<Tab> {
    const attaching = this._ensureBrowserContext();
    const { browserContext } = await attaching;
    if (this._browserContextPromise !== attaching)
      throw new Error(contextClosedWhileOpeningTabMessage);
    const opening = browserContext.newPage().then(async page => {
      if (this._browserContextPromise !== attaching) {
        await this._closePage(page, pageCloseTimeoutMs).catch(logUnhandledError);
        throw new Error(contextClosedWhileOpeningTabMessage);
      }
      const tab = this.tabForPage(page);
      if (!tab)
        throw new Error('Failed to register the newly opened tab.');
      return this._currentTab = this._useTab(tab);
    });
    this._openingPages.add(opening);
    try { return await opening; } finally { this._openingPages.delete(opening); }
  }

  async manageExistingTab(action: 'select' | 'close', index: number | undefined, actionSignal = this._abortController.signal): Promise<string | undefined> {
    actionSignal.throwIfAborted();
    if (index === undefined) {
      if (action === 'select')
        throw new Error('Tab index is required');
      if (!this._browserContextPromise || !this._currentTab || this._idleClosePromise)
        throw new Error('Tab index is required when this session has no current tab. List tabs first or specify an index.');
      await this.closeTab(undefined);
      return;
    }
    if (!this._browserContextPromise && this._browserContextFactory.createsEmptyContext)
      throw new Error(`Tab ${index} not found`);
    const idleClosing = this._idleClosePromise;
    if (idleClosing)
      await rejectOnAbort(() => idleClosing, actionSignal);
    actionSignal.throwIfAborted();
    const attaching = this._ensureBrowserContext();
    await rejectOnAbort(() => attaching, actionSignal);
    actionSignal.throwIfAborted();
    if (this._browserContextPromise !== attaching)
      throw new Error('The browser context closed during tab lookup.');
    await (action === 'select' ? this.selectTab(index) : this.closeTab(index));
    if (idleClosing === this._idleClosePromise)
      this._idleClosePromise = undefined;
    return idleClosing ? idleResumeNotice : undefined;
  }

  async selectTab(index: number) {
    const tab = this._tabs[index];
    if (!tab)
      throw new Error(`Tab ${index} not found`);
    this._useTab(tab);
    await tab.page.bringToFront();
    return this._currentTab = tab;
  }

  async ensureTab(signal?: AbortSignal): Promise<Tab> {
    const attaching = this._ensureBrowserContext();
    const { browserContext } = await rejectOnAbort(() => attaching, signal);
    signal?.throwIfAborted();
    if (!this._currentTab) {
      if (this._browserContextPromise !== attaching)
        throw new Error(contextClosedWhileOpeningTabMessage);
      let opening = this._openingTab;
      if (opening?.attaching !== attaching) {
        const waiting: (AbortSignal | undefined)[] = [];
        const request = browserContext.newPage().then(async page => {
          if (this._openingTab?.waiting === waiting)
            this._openingTab = undefined;
          if (this._browserContextPromise === attaching && waiting.some(waiter => !waiter?.aborted))
            return;
          await this._closePage(page, pageCloseTimeoutMs).catch(logUnhandledError);
          throw new Error(this._browserContextPromise !== attaching ? contextClosedWhileOpeningTabMessage : 'The tab request was cancelled.');
        });
        opening = this._openingTab = { attaching, request, waiting };
        this._openingPages.add(request);
      }
      opening.waiting.push(signal);
      try {
        await opening.request;
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      } finally {
        this._openingPages.delete(opening.request);
        if (this._openingTab === opening)
          this._openingTab = undefined;
      }
      signal?.throwIfAborted();
    }
    return this.currentTabOrDie();
  }

  async startRecordingOnCurrentTab(): Promise<void> {
    this._assertRecordingCanPersist();
    if (this._recording || this._recordingStartFinished)
      throw new Error('Recording is already in progress.');
    const { promise: startFinished, resolve: finishStart } = Promise.withResolvers<void>();
    this._recordingStartFinished = startFinished;
    try {
      const tab = await this.ensureTab();
      await tab.page.bringToFront();
      const target: RecordingTarget = { actions: [], pageIndexes: new Map(), stopping: false };
      const ready = this._ensureBrowserContext().then(async ({ browserContext }) => {
        await InputRecorder.startRecording(this, browserContext, target);
        return browserContext;
      });
      this._recording = { target, ready, lastActivityAt: Date.now() };
      try {
        await ready;
      } catch (error) {
        this._recording = undefined;
        this._closeBrowserContextAfterRecording();
        throw error;
      }
    } finally {
      this._recordingStartFinished = undefined;
      finishStart();
      this._scheduleIdleTimeout();
    }
  }

  async stopRecording(): Promise<string[] | undefined> {
    this._assertRecordingCanPersist();
    if (this._recordingStartFinished)
      await this._recordingStartFinished;
    const recording = this._recording;
    if (!recording)
      return undefined;
    this._recording = undefined;
    recording.target.stopping = true;
    const { promise: stopFinished, resolve: finishStop } = Promise.withResolvers<void>();
    this._recordingStops.add(stopFinished);
    try {
      await InputRecorder.stopRecording(this, await recording.ready, recording.target);
      return recording.target.actions.map(action => action.code.trim()).filter(Boolean);
    } finally {
      this._recordingStops.delete(stopFinished);
      finishStop();
      this._markActivity();
      this._closeBrowserContextAfterRecording();
    }
  }

  markRecordingActivity(): void {
    if (this._recording)
      this._recording.lastActivityAt = Date.now();
  }

  private _assertRecordingCanPersist(): void {
    if (this.options.browserSession && !this.options.browserSessionId)
      throw new Error('Recording over stateless HTTP requires a browserSessionId. Call browser_session_open, then pass its browserSessionId to browser_start_recording and browser_stop_recording. Shared-context modes that cannot open browser sessions require a stateful MCP connection.');
  }

  async selectTabIfOpen(tab: Tab): Promise<void> {
    const i = this._tabs.indexOf(tab);
    if (i !== -1)
      await this.selectTab(i);
  }

  async closeTabIfOpen(tab: Tab): Promise<void> {
    const i = this._tabs.indexOf(tab);
    if (i !== -1)
      await this.closeTab(i);
  }

  async closeTab(index: number | undefined): Promise<string> {
    const tab = index === undefined ? this._currentTab : this._tabs[index];
    if (!tab)
      throw new Error(`Tab ${index} not found`);
    this._useTab(tab);
    const url = tab.page.url();
    await this._closePage(tab.page, tab.operationTimeout());
    return url;
  }

  private async _closePage(page: Page, timeoutMs: number): Promise<void> {
    this._clientClosingPages.add(page);
    try {
      await closePage(page, timeoutMs);
    } finally {
      const unmarkIfOpen = () => {
        if (!page.isClosed())
          this._clientClosingPages.delete(page);
      };
      const pending = pendingPageCloses.get(page);
      // A timed-out request can still close the page after the tool returns.
      if (pending)
        void pending.then(unmarkIfOpen, unmarkIfOpen);
      else
        unmarkIfOpen();
    }
  }

  browserSessions(): BrowserSessionBroker {
    if (!this.options.browserSessions)
      throw new Error('Browser session management is not available in this environment.');
    return this.options.browserSessions;
  }

  private _onPageCreated(page: Page) {
    this._closeAfterRecording = false;
    const tab = new Tab(this, page, closedTab => {
      const index = this._tabs.indexOf(closedTab);
      if (index === -1)
        return;
      this._tabs.splice(index, 1);
      if (this._currentTab === closedTab) {
        if (this._browserContextPromise && !this._clientClosingPages.has(page)) {
          this._trailingPromotedClosures = closedTab === this._promotedCurrentTab ? this._trailingPromotedClosures + 1 : 0;
          if (this._closedCurrentTabUrls.length < maxRetainedClosedCurrentTabs)
            this._closedCurrentTabUrls.push(truncateWithMarker(truncateDataUrls(page.url()), maxClosedCurrentTabUrlBytes));
          else
            ++this._omittedClosedCurrentTabs;
          if (!this._tabs.length) {
            const omitted = Math.min(this._trailingPromotedClosures, this._omittedClosedCurrentTabs);
            this._omittedClosedCurrentTabs -= omitted;
            this._closedCurrentTabUrls.splice(this._closedCurrentTabUrls.length - (this._trailingPromotedClosures - omitted));
          }
        } else {
          this._trailingPromotedClosures = 0;
        }
        this._currentTab = this._promotedCurrentTab = this._tabs[Math.min(index, this._tabs.length - 1)];
      }
      if (!this._tabs.length) {
        if (this._recording || this._recordingStops.size)
          this._closeAfterRecording = true;
        else
          void this.closeBrowserContext();
      }
    });
    this._tabs.push(tab);
    this._currentTab ??= tab;
  }

  async closeBrowserContext() {
    const idleClosing = this._idleClosePromise;
    if (idleClosing) {
      await idleClosing;
      if (idleClosing === this._idleClosePromise)
        this._idleClosePromise = undefined;
    }
    this._closeBrowserContextPromise ??= this._closeBrowserContextImpl().catch(logUnhandledError);
    await this._closeBrowserContextPromise;
    this._closeBrowserContextPromise = undefined;
  }

  private _closeBrowserContextAfterRecording(): void {
    if (!this._closeAfterRecording || this._recording || this._recordingStops.size || this._closeBrowserContextPromise)
      return;
    this._closeAfterRecording = false;
    void this.closeBrowserContext();
  }

  isRunningTool(options?: { ignoreCancelableHolds?: boolean }) {
    const calls = options?.ignoreCancelableHolds ? this._runningTools.filter(call => !call.held) : this._runningTools;
    return calls.length > 0 || this._sessionHolds > 0;
  }

  isRunningToolForRecording(buffered: boolean): boolean {
    return this._runningTools.some(({ name }) => !recorderControlTools.has(name)) || (buffered && Date.now() - this._lastToolCallEndedAt <= recorderBufferMs);
  }

  trackPendingDownload(promise: Promise<unknown>, filename?: string): void {
    const settled = promise.catch(error => {
      if (this._downloadErrors.length < maxRetainedDownloadErrors)
        this._downloadErrors.push(formatDownloadError(`Failed to save download${filename ? ` "${filename}"` : ''}: ${errorMessage(error)}`));
      else
        ++this._omittedDownloadErrors;
      logUnhandledError(error);
    });
    this._pendingDownloads.add(settled);
    this._scheduleIdleTimeout();
    void settled.then(() => {
      this._pendingDownloads.delete(settled);
      this._markActivity();
    });
  }

  takeDownloadErrors(): string[] {
    const errors = this._downloadErrors.splice(0);
    if (this._omittedDownloadErrors)
      errors.push(`Omitted ${this._omittedDownloadErrors} additional download failure(s).`);
    this._omittedDownloadErrors = 0;
    return errors;
  }

  beginToolCall(name: string, exclusive = false): () => void {
    if (exclusive && this._runningTools.length > 0)
      throw new Error(`Tool "${name}" is busy because it requires exclusive access to this browser context and other tool calls are running.`);
    const exclusiveCall = this._runningTools.find(call => call.exclusive);
    if (exclusiveCall && !this._answersDialog(name) && !(exclusiveCall.held && teardownTools.has(name)))
      throw new Error(`Tool "${name}" is busy because "${exclusiveCall.name}" requires exclusive access to this browser context.`);
    const call: RunningTool = { name, exclusive, context: this, pages: new Set() };
    this._runningTools.push(call);
    this._scheduleIdleTimeout();
    const release = releaseOnce(() => {
      this._runningTools.splice(this._runningTools.indexOf(call), 1);
      for (const page of call.pages)
        pageCalls.get(page)?.delete(call);
      call.pages.clear();
      if (!recorderControlTools.has(name))
        this._lastToolCallEndedAt = Date.now();
      this._markActivity();
    });
    this._callsByRelease.set(release, call);
    return release;
  }

  runToolCall<T>(endToolCall: () => void, work: () => Promise<T>): Promise<T> {
    const call = this._callsByRelease.get(endToolCall);
    return call ? activeToolCall.run(call, work) : work();
  }

  holdExclusiveUntil(name: string, work: Promise<unknown>): void {
    const hold: RunningTool = { name, exclusive: true, context: this, held: true, pages: new Set() };
    this._runningTools.push(hold);
    this._scheduleIdleTimeout();
    void work.catch(() => {}).finally(() => {
      const index = this._runningTools.indexOf(hold);
      if (index !== -1)
        this._runningTools.splice(index, 1);
      this._markActivity();
    });
  }

  claimPage(name: string, page: Page): { release: () => void; canceled: AbortSignal } {
    const existing = pageClaims.get(page);
    if (existing)
      throw pageClaimedError(name, existing);
    const self = activeToolCall.getStore();
    const busy = [...pageCalls.get(page) ?? []].find(call => call !== self);
    if (busy) {
      const owner = busy.context === this ? '' : ', started by another client sharing this browser,';
      throw new Error(`Tool "${name}" is busy because "${busy.name}"${owner} is still running on this page, and "${name}" requires exclusive access to it. Retry once that call finishes.`);
    }
    const claim: PageClaim = { name, context: this, canceled: new AbortController() };
    pageClaims.set(page, claim);
    this._pageClaims.set(page, claim);
    const release = releaseOnce(() => {
      if (pageClaims.get(page) === claim)
        pageClaims.delete(page);
      if (this._pageClaims.get(page) === claim)
        this._pageClaims.delete(page);
    });
    return { release, canceled: claim.canceled.signal };
  }

  beginSessionHold(): () => void {
    this._sessionHolds++;
    this._scheduleIdleTimeout();
    return releaseOnce(() => { this._sessionHolds--; this._markActivity(); });
  }

  async resumeAfterIdle(): Promise<string | undefined> {
    if (!this._idleClosePromise)
      return;
    await this._idleClosePromise;
    await this._ensureBrowserContext();
    this._idleClosePromise = undefined;
    return idleResumeNotice;
  }

  private _markActivity() {
    this._lastActivityAt = Date.now();
    this._scheduleIdleTimeout();
  }

  private _scheduleIdleTimeout() {
    const group = this._idleGroup;
    if (!group)
      return;
    clearTimeout(group.timer);
    group.timer = undefined;
    if (group.closing || !group.contexts.size)
      return;
    let deadline = 0;
    for (const ctx of group.contexts) {
      if (!ctx.config.timeouts.idle || ctx.options.browserSession || ctx.isRunningTool() || ctx.hasPendingDownloads() || ctx._recording || ctx._recordingStartFinished || ctx._recordingStops.size)
        return;
      deadline = Math.max(deadline, ctx._lastActivityAt + ctx.config.timeouts.idle);
    }
    group.timer = setTimeout(() => {
      group.timer = undefined;
      const contexts = [...group.contexts];
      group.closing = Promise.all(contexts.map(ctx => ctx.closeBrowserContext())).then(() => { idleGroups.delete(group.browserContext); });
      for (const ctx of contexts)
        ctx._idleClosePromise = group.closing;
      void group.closing.catch(logUnhandledError);
    }, Math.max(0, deadline - Date.now()));
    group.timer.unref();
  }

  private async _closeBrowserContextImpl() {
    if (!this._browserContextPromise)
      return;
    const promise = this._browserContextPromise;
    this._browserContextPromise = undefined;
    await promise.then(async ({ browserContext, close, closeStarting }) => {
      closeStarting?.();
      const drainDeadline = Date.now() + pendingDownloadDrainTimeoutMs;
      while (this._pendingDownloads.size) {
        const remaining = drainDeadline - Date.now();
        if (remaining <= 0)
          break;
        await settleWithin(Promise.all([...this._pendingDownloads]), remaining);
      }
      if (this._recording)
        await this.stopRecording().catch(logUnhandledError);
      await Promise.all(this._recordingStops);
      if (this._openingPages.size)
        await settleWithin(Promise.allSettled([...this._openingPages]), pageCloseTimeoutMs);
      this._detachFromBrowserContext();
      try {
        if (this.config.saveTrace)
          await releaseTrace(browserContext);
      } catch (error) {
        if (!(error instanceof Error && /already stopped|Must start tracing before stopping/i.test(error.message)))
          throw error;
      } finally {
        await close();
      }
    });
  }

  async dispose() {
    this._abortController.abort(new DOMException('MCP context disposed', 'AbortError'));
    await this.closeBrowserContext();
    liveContexts.delete(this);
  }

  private _detachFromBrowserContext() {
    this._runningTools = this._runningTools.filter(call => !call.held);
    for (const [page, claim] of this._pageClaims) {
      claim.canceled.abort(new Error('The browser context closed.'));
      if (pageClaims.get(page) === claim)
        pageClaims.delete(page);
    }
    this._pageClaims.clear();
    if (this._idleGroup) {
      this._idleGroup.contexts.delete(this);
      this._scheduleIdleTimeout();
      if (!this._idleGroup.contexts.size && !this._idleGroup.closing)
        idleGroups.delete(this._idleGroup.browserContext);
      this._idleGroup = undefined;
    }
    for (const cleanup of this._contextCleanups.splice(0))
      cleanup();
    this._closeAfterRecording = false;
    for (const tab of this._tabs)
      tab.dispose();
    this._tabs = [];
    this._currentTab = undefined;
    this._promotedCurrentTab = undefined;
  }

  private _ensureBrowserContext() {
    if (!this._browserContextPromise) {
      this._browserContextPromise = this._setupBrowserContext();
      this._browserContextPromise.catch(() => { this._browserContextPromise = undefined; });
    }
    return this._browserContextPromise;
  }

  private async _setupBrowserContext(): Promise<ContextHandle> {
    this._abortController.signal.throwIfAborted();
    if (this._closeBrowserContextPromise)
      throw new Error('Another browser context is being closed.');
    assertNetworkPolicySupported(this.config, this.ownsBrowser);
    if (this.config.timeouts.smartSettle && !this.ownsBrowser)
      throw new Error(smartSettleUnsupported);
    const result = await measure('browser.initialize', () => this._browserContextFactory.createContext(this._clientInfo, this._abortController.signal, { browserSession: this.options.browserSession }));
    const closingGroup = idleGroups.get(result.browserContext)?.closing;
    if (closingGroup) {
      await result.close();
      await closingGroup;
      return this._setupBrowserContext();
    }
    const group = getOrCreate(idleGroups, result.browserContext, () => ({ browserContext: result.browserContext, contexts: new Set<Context>() }));
    group.contexts.add(this);
    this._idleGroup = group;
    this._markActivity();
    try {
      const { browserContext } = result;
      await ensureNetworkPolicyRoutes(this.config, browserContext);
      if (this.config.timeouts.smartSettle)
        await installSettleTracker(browserContext);
      this._contextCleanups.push(InputRecorder.attachContext(this, browserContext));
      await this.resolveSessionLog();
      if (this.sessionLog) {
        const recorder = await InputRecorder.create(this, browserContext);
        this._contextCleanups.push(() => recorder.dispose());
      }
      for (const page of browserContext.pages())
        this._onPageCreated(page);
      const onPage = (page: Page) => this._onPageCreated(page);
      browserContext.on('page', onPage);
      this._contextCleanups.push(() => browserContext.off('page', onPage));
      if (this.config.saveTrace)
        await acquireTrace(browserContext);
    } catch (error) {
      this._detachFromBrowserContext();
      await result.close().catch(() => {});
      throw error;
    }
    return result;
  }
}
