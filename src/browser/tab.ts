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

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import type { ConsoleMessage as PlaywrightConsoleMessage, Dialog, Download, FileChooser, Frame, Locator, Page, Request, Response } from 'playwright-core';
import { errorMessage, logUnhandledError } from '@/utils/log';
import { isToolBlocked } from '@/mcp/server';
import { truncateDataUrls } from '@/utils/dataUrl';
import { safeIsoTimestampForFileName, truncateToUtf8Bytes, truncateWithMarker } from '@/utils/fileUtils';
import { installSettleTracker, isPageIdle } from '@/browser/smartSettle';
import { rejectAfterTimeout, settleWithin, sleep } from '@/utils/timeout';
import type { FullConfig } from '@/config';

export type ModalState =
  | { type: 'fileChooser'; description: string; fileChooser: FileChooser }
  | { type: 'dialog'; description: string; dialog: Dialog };

export type ToolInfo = { schema: { name: string }; clearsModalState?: ModalState['type'] };

export type TabOwner = {
  readonly config: FullConfig;
  readonly modalStateTools: ToolInfo[];
  readonly options: { readonly browserSessionId?: string };
  currentTab(): Tab | undefined;
  outputFile(name: string, exclusive?: boolean): Promise<string>;
  trackPendingDownload(promise: Promise<unknown>, filename?: string): void;
};

type TabEventsInterface = { modalState: [modalState: ModalState] };
export type ConsoleMessage = { type: ReturnType<PlaywrightConsoleMessage['type']> | undefined; text: string; toString(): string };

type NavigationOptions = { returnOnDialog?: boolean; waitUntil?: 'load' | 'domcontentloaded' };

export type TabSnapshot = {
  url: string;
  title: string;
  mainDocumentStatus?: { status: number; statusText: string };
  ariaSnapshot: string;
  modalStates: ModalState[];
  consoleMessages: ConsoleMessage[];
  omittedConsoleMessages?: number;
  downloads: { download: Download; finished: boolean; outputFile: string; error?: string }[];
  omittedDownloads?: number;
};

const staleSnapshotMessage = 'Page changed while capturing accessibility snapshot.';
class StaleAriaSnapshotError extends Error {}
export class StaleRefError extends Error {}

const defaultActionTimeoutMs = 5000;
const defaultNavigationTimeoutMs = 60000;
const errorPageCommitTimeoutMs = 250;
const fallbackOperationTimeoutMs = 5000;
const pageDefaultTimeouts = new WeakMap<Page, number>();
const maxSnapshotTimeoutReserveMs = 500;
const maxRetainedRequests = 200;
const maxCurrentPageRequests = 200;
const maxRetainedConsoleMessages = 200;
const maxRetainedDownloads = 200;
const maxFileNameBytes = 255;

export const formatDownloadError = (text: string): string => truncateWithMarker(truncateDataUrls(text), 2000);

function uniqueDownloadFileName(suggestedFilename: string): string {
  const suggested = suggestedFilename.replace(/[. ]+$/, '') || 'download';
  const sep = suggested.lastIndexOf('.');
  const suffix = `-${safeIsoTimestampForFileName()}`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const base = sep > 0 ? suggested.slice(0, sep) : suggested;
  const ext = sep > 0 ? suggested.slice(sep) : '';
  const baseBudget = maxFileNameBytes - suffixBytes - Buffer.byteLength(ext, 'utf8');
  return baseBudget < 1
    ? `${truncateToUtf8Bytes(suggested, maxFileNameBytes - suffixBytes)}${suffix}`
    : `${truncateToUtf8Bytes(base, baseBudget)}${suffix}${ext}`;
}

function retainRecent<T>(list: T[], item: T, limit: number): number {
  list.push(item);
  if (list.length <= limit)
    return 0;
  list.shift();
  return 1;
}

type PageHandler =
  | ['framenavigated', (frame: Frame) => void]
  | ['console', (message: PlaywrightConsoleMessage) => void]
  | ['pageerror', (error: Error) => void]
  | ['request' | 'requestfailed' | 'requestfinished', (request: Request) => void]
  | ['response', (response: Response) => void]
  | ['close', (page: Page) => void]
  | ['filechooser', (fileChooser: FileChooser) => void]
  | ['dialog' | 'dialogclosed', (dialog: Dialog) => void]
  | ['download', (download: Download) => void];

function listenAll(page: Page, handlers: PageHandler[]): () => void {
  // Playwright overloads on/off for individual events, not unions of valid pairs.
  const events = page as { on(...handler: PageHandler): void; off(...handler: PageHandler): void };
  for (const handler of handlers)
    events.on(...handler);
  return () => {
    for (const handler of handlers)
      events.off(...handler);
  };
}

const withoutSnapshotBox = (line: string) => line.replace(/ \[box=[^\]]+\](?='?(?::|$))/, '');

type FrameNavigation = { url: string; error?: string; newDocument?: unknown };
type FrameEvents = Pick<EventEmitter<{ navigated: [FrameNavigation] }>, 'on' | 'off'>;

type PendingNavigation = {
  boundary: number;
  request?: Request;
  evicted: [number, Request][];
  explicit?: { target: string; finish: () => void };
};

const withoutFragment = (url: string) => url.split('#', 1)[0];

export class Tab extends EventEmitter<TabEventsInterface> {
  private _lastTitle = 'about:blank';
  private _consoleMessages: ConsoleMessage[] = [];
  private _recentConsoleMessages: ConsoleMessage[] = [];
  private _omittedConsoleMessages = 0;
  private _omittedRecentConsoleMessages = 0;
  private _requests = new Map<number, Request>();
  private _requestIds = new WeakMap<Request, number>();
  private _nextRequestId = 0;
  private _navigationRequestId = 0;
  private _pendingNavigation?: PendingNavigation;
  private _unlistenFrame?: () => void;
  private _mainDocumentStatus: { status: number; statusText: string } | undefined;
  private _modalStates: ModalState[] = [];
  private _downloads: TabSnapshot['downloads'] = [];
  private _omittedDownloads = 0;
  private _lastAriaSnapshot: string | undefined;
  private _ariaSnapshotGeneration = 0;
  private _pageGeneration = 0;
  private _unlisten: (() => void) | undefined;

  constructor(readonly context: TabOwner, readonly page: Page, private _onPageClose: (tab: Tab) => void) {
    super();
    this._unlisten = listenAll(page, [
      ['framenavigated', (frame: Frame) => {
        if (!frame.parentFrame()) {
          ++this._pageGeneration;
          this._invalidateAriaSnapshot();
          this._modalStates = [];
        }
      }],
      ['console', (message: PlaywrightConsoleMessage) => this._handleConsoleMessage({
        type: message.type(),
        text: message.text(),
        toString: () => `[${message.type().toUpperCase()}] ${message.text()} @ ${message.location().url}:${message.location().lineNumber + 1}`,
      })],
      ['pageerror', (err: unknown) => {
        const text = errorMessage(err);
        const details = (err instanceof Error && err.stack) || text;
        this._handleConsoleMessage({ type: undefined, text, toString: () => details });
      }],
      ['request', (request: Request) => this._addRequest(request)],
      ['response', (response: Response) => {
        const request = response.request();
        if (!this.page.isClosed() && !this._requestIds.has(request))
          this._addRequest(request);
      }],
      ['requestfailed', (request: Request) => {
        if (request === this._pendingNavigation?.request && request.existingResponse())
          this._endNavigation();
      }],
      ['close', () => {
        pageDefaultTimeouts.delete(this.page);
        this.dispose();
        this._clearConsole();
        this._mainDocumentStatus = undefined;
        ++this._pageGeneration;
        this._invalidateAriaSnapshot();
        this._onPageClose(this);
      }],
      ['filechooser', (fileChooser: FileChooser) => this.setModalState({ type: 'fileChooser', description: 'File chooser', fileChooser })],
      ['dialog', (dialog: Dialog) => this.setModalState({ type: 'dialog', description: `"${dialog.type()}" dialog with message "${dialog.message()}"`, dialog })],
      ['dialogclosed', (dialog: Dialog) => {
        const state = this._modalStates.find(candidate => candidate.type === 'dialog' && candidate.dialog === dialog);
        if (state)
          this.clearModalState(state);
      }],
      ['download', (download: Download) => this.context.trackPendingDownload(this._downloadStarted(download), download.suggestedFilename())],
    ]);
    if (!pageDefaultTimeouts.has(page)) {
      const defaultTimeout = context.config.timeouts.defaultTimeout ?? defaultActionTimeoutMs;
      page.setDefaultNavigationTimeout(context.config.timeouts.navigationTimeout ?? defaultNavigationTimeoutMs);
      page.setDefaultTimeout(defaultTimeout);
      pageDefaultTimeouts.set(page, defaultTimeout);
    }
  }

  dispose() {
    this._unlisten?.();
    this._unlisten = undefined;
    this._unlistenFrame?.();
    this._unlistenFrame = undefined;
    this._endNavigation();
    this._requests.clear();
  }

  modalStates(): ModalState[] { return this._modalStates.slice(); }
  modalStatesMarkdown(): string[] { return renderModalStates(this.context, this.modalStates()); }
  lastTitle(): string { return this._lastTitle; }
  url(): string { return this.page.url(); }
  isClosed(): boolean { return this.page.isClosed(); }
  isCurrentTab(): boolean { return this === this.context.currentTab(); }
  consoleMessages(): ConsoleMessage[] { return this._consoleMessages; }
  omittedConsoleMessages(): number { return this._omittedConsoleMessages; }
  request(id: number): Request | undefined { return this._requests.get(id); }

  setModalState(modalState: ModalState) {
    this._modalStates.push(modalState);
    this.emit('modalState', modalState);
  }

  clearModalState(modalState: ModalState) {
    this._modalStates = this._modalStates.filter(state => state !== modalState);
  }

  private async _downloadStarted(download: Download) {
    const request = this._pendingNavigation?.request;
    if (request && withoutFragment(download.url()) === withoutFragment(request.url()))
      this._endNavigation();
    const entry: TabSnapshot['downloads'][number] = {
      download,
      finished: false,
      outputFile: await this.context.outputFile(uniqueDownloadFileName(download.suggestedFilename())),
    };
    this._omittedDownloads += retainRecent(this._downloads, entry, maxRetainedDownloads);
    try {
      await download.saveAs(entry.outputFile);
      entry.finished = true;
    } catch (error) {
      entry.error = formatDownloadError(errorMessage(error));
      throw error;
    }
  }

  private _clearConsole() {
    this._consoleMessages.length = this._recentConsoleMessages.length = 0;
    this._omittedConsoleMessages = this._omittedRecentConsoleMessages = 0;
  }

  private _invalidateAriaSnapshot() {
    ++this._ariaSnapshotGeneration;
    this._lastAriaSnapshot = undefined;
  }

  private _handleConsoleMessage(message: ConsoleMessage) {
    this._omittedConsoleMessages += retainRecent(this._consoleMessages, message, maxRetainedConsoleMessages);
    this._omittedRecentConsoleMessages += retainRecent(this._recentConsoleMessages, message, maxRetainedConsoleMessages);
  }

  private _observeDocumentCommits() {
    if (this._unlistenFrame || !this._unlisten)
      return;
    const frame = this.page.mainFrame() as Frame & { _eventEmitter: FrameEvents };
    const onNavigation = (event: FrameNavigation) => {
      if (!event.error && event.newDocument)
        this._commitNavigation(withoutFragment(event.url));
    };
    frame._eventEmitter.on('navigated', onNavigation);
    this._unlistenFrame = () => frame._eventEmitter.off('navigated', onNavigation);
  }

  private _addRequest(request: Request) {
    this._observeDocumentCommits();
    const id = ++this._nextRequestId;
    this._requestIds.set(request, id);
    this._requests.set(id, request);
    if (request.isNavigationRequest())
      this._trackNavigation(request, id - 1);
    const evicted = id - maxCurrentPageRequests;
    if (evicted > this._navigationRequestId) {
      const pending = this._pendingNavigation;
      const displaced = this._requests.get(evicted);
      if (pending?.request && evicted <= pending.boundary && displaced)
        pending.evicted.push([evicted, displaced]);
      this._requests.delete(evicted);
    }
  }

  private _trackNavigation(request: Request, boundary: number) {
    let frame: Frame;
    try {
      frame = request.frame();
    } catch {
      return;
    }
    if (frame !== this.page.mainFrame())
      return;
    const pending = this._pendingNavigation;
    const previous = request.redirectedFrom();
    if (previous && this._requestIds.has(previous)) {
      if (pending?.request === previous)
        pending.request = request;
    } else if (pending && !pending.request) {
      pending.boundary = boundary;
      pending.request = request;
    } else {
      this._endNavigation();
      this._pendingNavigation = { boundary, request, evicted: [] };
    }
  }

  async updateTitle() {
    await this._raceAgainstModalStates(async () => {
      try {
        this._lastTitle = await this.withPageStateTimeout(
            callOnPageNoTrace(this.page, page => page.title()),
            'reading page title',
            Math.min(this.operationTimeout(), fallbackOperationTimeoutMs),
        );
      } catch (error) {
        logUnhandledError(error);
      }
    });
  }

  async saveFullPageScreenshot(fileName: string): Promise<string> {
    const file = await this.context.outputFile(fileName);
    try {
      await this.page.screenshot({ path: file, fullPage: true });
    } catch (error) {
      await fs.promises.rm(file, { force: true }).catch(logUnhandledError);
      throw error;
    }
    return file;
  }

  setDefaultTimeout(timeout: number) {
    this.page.setDefaultTimeout(timeout);
    pageDefaultTimeouts.set(this.page, timeout);
  }

  operationTimeout(): number {
    const defaultTimeout = pageDefaultTimeouts.get(this.page) ?? defaultActionTimeoutMs;
    return defaultTimeout > 0 ? defaultTimeout : fallbackOperationTimeoutMs;
  }

  async waitForLoadState(state: 'load', options?: { timeout?: number }): Promise<void> {
    await callOnPageNoTrace(this.page, page => page.waitForLoadState(state, options).catch(logUnhandledError));
  }

  async navigate(url: string, options?: NavigationOptions): Promise<'document' | 'download' | undefined> {
    if (options?.returnOnDialog && this._javaScriptBlocked())
      throw new Error(`Cannot navigate while a modal state is present.\n${this.modalStatesMarkdown().join('\n')}`);
    if (!options?.returnOnDialog)
      return await this._navigate(url, options?.waitUntil);
    await this._navigateReturningOnDialog(() => this._navigate(url, options.waitUntil));
    return undefined;
  }

  private _endNavigation(pending = this._pendingNavigation) {
    if (pending && pending === this._pendingNavigation) {
      pending.explicit?.finish();
      this._pendingNavigation = undefined;
    }
  }

  private _commitNavigation(url: string) {
    const pending = this._pendingNavigation;
    const chromiumErrorPage = url.startsWith('chrome-error:');
    if (chromiumErrorPage && !pending?.request?.failure())
      return;
    this._endNavigation();
    const target = pending?.request ? withoutFragment(pending.request.url()) : pending?.explicit?.target;
    const committed = chromiumErrorPage || url === target ? pending : undefined;
    if (committed?.explicit)
      this._clearConsole();
    const response = committed?.request?.existingResponse();
    if (committed?.evicted.length)
      this._requests = new Map([...this._requests, ...committed.evicted].sort(([left], [right]) => left - right));
    this._navigationRequestId = committed?.boundary ?? this._nextRequestId;
    const currentCount = Math.min(this._nextRequestId - this._navigationRequestId, maxCurrentPageRequests);
    for (const id of this._requests.keys()) {
      if (id > this._navigationRequestId || this._requests.size <= maxRetainedRequests + currentCount)
        break;
      this._requests.delete(id);
    }
    this._mainDocumentStatus = response ? { status: response.status(), statusText: response.statusText() } : undefined;
  }

  private async _navigateReturningOnDialog(start: () => Promise<unknown>): Promise<ModalState[]> {
    let navigation: Promise<unknown> | undefined;
    const modalStates = await this._raceAgainstNewModalState(async () => {
      navigation = start();
      await navigation;
    });
    if (modalStates.length && navigation) {
      const pageGeneration = this._pageGeneration;
      void navigation.catch(error => {
        if (pageGeneration === this._pageGeneration) {
          const text = `Navigation failed after dialog interruption: ${errorMessage(error)}`;
          this._handleConsoleMessage({ type: undefined, text, toString: () => `Error: ${text}` });
        }
      });
    }
    return modalStates;
  }

  private async _navigate(url: string, waitUntil: NavigationOptions['waitUntil'] = 'load'): Promise<'document' | 'download'> {
    this._endNavigation();
    this._observeDocumentCommits();
    const finished = Promise.withResolvers<void>();
    const pending: PendingNavigation = {
      boundary: this._nextRequestId,
      evicted: [],
      explicit: { target: withoutFragment(URL.parse(url, this.url())?.href ?? url), finish: finished.resolve },
    };
    this._pendingNavigation = pending;
    const { promise: downloadEvent, resolve: downloadListener } = Promise.withResolvers<Download>();
    this.page.once('download', downloadListener);
    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      if (!errorMessage(error).includes('Download is starting')) {
        if (pending.request && !pending.request.existingResponse())
          await settleWithin(finished.promise, errorPageCommitTimeoutMs);
        else
          this._endNavigation(pending);
        throw error;
      }
      this._endNavigation(pending);
      if (!await this.withPageStateTimeout(downloadEvent, 'waiting for download').catch(() => undefined))
        throw error;
      await sleep(500);
      return 'download';
    } finally {
      this.page.off('download', downloadListener);
    }
    this._endNavigation(pending);
    if (waitUntil === 'load')
      await this.waitForLoadState('load', { timeout: fallbackOperationTimeoutMs });
    return 'document';
  }

  goBack(options?: Parameters<Page['goBack']>[0]) {
    this._endNavigation();
    return this.page.goBack(options);
  }

  goBackReturningOnDialog(options?: Parameters<Page['goBack']>[0]): Promise<ModalState[]> {
    return this._navigateReturningOnDialog(() => this.goBack(options));
  }

  private _firstRequestId(all: boolean, afterId: number) {
    return Math.max(afterId + 1, all ? 1 : this._navigationRequestId + 1);
  }

  requests(all = false, afterId = 0, limit = Infinity): Map<number, Request> {
    if (all && !afterId && limit === Infinity)
      return this._requests;
    const entries = new Map<number, Request>();
    if (!this._requests.size || afterId >= this._nextRequestId || limit <= 0)
      return entries;
    const first = this._firstRequestId(all, afterId);
    for (const [id, request] of this._requests) {
      if (id < first)
        continue;
      entries.set(id, request);
      if (entries.size >= limit)
        break;
    }
    return entries;
  }

  omittedRequests(all = false, afterId = 0, throughId?: number): number {
    const first = this._firstRequestId(all, afterId);
    const last = Math.min(throughId ?? this._nextRequestId, this._nextRequestId);
    if (first > last)
      return 0;
    let retained = 0;
    for (const id of this._requests.keys()) {
      if (id > last)
        break;
      if (id >= first)
        ++retained;
    }
    return last - first + 1 - retained;
  }

  withPageStateTimeout<T>(promise: Promise<T>, description: string, timeoutMs = this.operationTimeout()): Promise<T> {
    return rejectAfterTimeout(promise, timeoutMs, `Timed out after ${timeoutMs}ms while ${description}.`);
  }

  async captureSnapshot(boxes?: boolean): Promise<TabSnapshot> {
    let captured: [ariaSnapshot: string, title: string] | undefined;
    const capture = { valid: true };
    const pageGeneration = this._pageGeneration;
    const snapshotGeneration = this._ariaSnapshotGeneration;
    const modalStates = await this._raceAgainstModalStates(async () => {
      captured = await Promise.all([
        this.withPageStateTimeout(this._captureAriaSnapshot(capture, boxes), 'capturing page accessibility snapshot').catch(error => {
          if (!(error instanceof StaleAriaSnapshotError)) {
            capture.valid = false;
            logUnhandledError(error);
            if (snapshotGeneration === this._ariaSnapshotGeneration)
              this._invalidateAriaSnapshot();
          }
          return `# Page snapshot unavailable: ${errorMessage(error)}`;
        }),
        this.withPageStateTimeout(this.page.title(), 'reading page title').catch(error => { logUnhandledError(error); return this._lastTitle; }),
      ]);
    });
    if (!captured) {
      capture.valid = false;
      this._invalidateAriaSnapshot();
      return { url: this.page.url(), title: '', mainDocumentStatus: this._mainDocumentStatus, ariaSnapshot: '', modalStates, consoleMessages: [], downloads: [] };
    }
    // The main frame can navigate after ARIA resolves while the title is pending.
    const stale = pageGeneration !== this._pageGeneration;
    const [ariaSnapshot, title] = captured;
    if (!stale)
      this._lastTitle = title;
    const tabSnapshot: TabSnapshot = {
      url: this.page.url(), title: stale ? '' : title, mainDocumentStatus: this._mainDocumentStatus,
      ariaSnapshot: stale ? `# Page snapshot unavailable: ${staleSnapshotMessage}` : ariaSnapshot,
      modalStates: [], consoleMessages: this._recentConsoleMessages, omittedConsoleMessages: this._omittedRecentConsoleMessages,
      downloads: this._downloads.slice(), omittedDownloads: this._omittedDownloads,
    };
    this._recentConsoleMessages = [];
    this._omittedRecentConsoleMessages = 0;
    return tabSnapshot;
  }

  private _javaScriptBlocked(): boolean { return this._modalStates.some(state => state.type === 'dialog'); }
  private _raceAgainstModalStates(action: () => Promise<unknown>): Promise<ModalState[]> {
    return this._modalStates.length ? Promise.resolve(this.modalStates()) : this._raceAgainstNewModalState(action);
  }

  private async _raceAgainstNewModalState(action: () => Promise<unknown>): Promise<ModalState[]> {
    const { promise, resolve } = Promise.withResolvers<ModalState[]>();
    const listener = (modalState: ModalState) => resolve([modalState]);
    this.once('modalState', listener);
    try {
      return await Promise.race([action().then(() => []), promise]);
    } finally {
      this.off('modalState', listener);
    }
  }

  async waitForCompletion(callback: () => Promise<unknown>, settleMs?: number) {
    await this._raceAgainstModalStates(() => waitForCompletion(this, callback, settleMs));
  }

  async waitForCompletionWithModalOpen(callback: () => Promise<unknown>) {
    await this._raceAgainstNewModalState(() => waitForCompletion(this, callback));
  }

  async refLocator(params: { element: string; ref: string }): Promise<Locator> {
    return (await this.refLocators([params]))[0];
  }

  async refLocators(params: { element: string; ref: string }[]): Promise<Locator[]> {
    const cached = this._lastAriaSnapshot;
    const snapshot = cached && await this._refsMatchSnapshot(params, cached) ? cached : await this._captureAriaSnapshot();
    return params.map(param => {
      if (!snapshot.includes(`[ref=${param.ref}]`))
        throw new StaleRefError(`Ref ${param.ref} not found in the current page snapshot. The page may have changed since that ref was shown. Use the new ref from the snapshot below right away: taking another snapshot first only gives the page time to change again.`);
      return this.page.locator(`aria-ref=${param.ref}`).describe(param.element);
    });
  }

  private async _refsMatchSnapshot(params: { ref: string }[], snapshot: string): Promise<boolean> {
    const pageGeneration = this._pageGeneration;
    const lines = snapshot.split('\n');
    const timeout = Math.min(this.operationTimeout(), 1000);
    const matches = await Promise.all(params.map(async param => {
      const cached = lines.find(line => line.includes(`[ref=${param.ref}]`));
      if (!cached)
        return false;
      const current = await this.page.locator(`aria-ref=${param.ref}`).ariaSnapshot({ mode: 'ai', depth: 1, timeout }).catch(() => '');
      return withoutSnapshotBox(current.split('\n', 1)[0].trim()) === withoutSnapshotBox(cached.trim());
    }));
    return pageGeneration === this._pageGeneration && matches.every(Boolean);
  }

  private async _captureAriaSnapshot(capture = { valid: true }, boxes?: boolean): Promise<string> {
    const pageGeneration = this._pageGeneration;
    // A lazy iframe that has not started loading blocks Playwright 1.66 until its timeout, which then returns the rest of the page.
    // Time out before captureSnapshot() gives up, so that this partial snapshot is not lost.
    const budgetMs = this.operationTimeout();
    const timeout = budgetMs - Math.min(maxSnapshotTimeoutReserveMs, budgetMs / 10);
    const snapshot = await this.page.ariaSnapshot({ mode: 'ai', boxes, timeout });
    if (!capture.valid || pageGeneration !== this._pageGeneration)
      throw new StaleAriaSnapshotError(staleSnapshotMessage);
    ++this._ariaSnapshotGeneration;
    this._lastAriaSnapshot = snapshot;
    return snapshot;
  }

  async trackPendingWork() {
    await installSettleTracker(this.page).catch(logUnhandledError);
  }

  async waitForIdle(budgetMs: number) {
    const deadline = performance.now() + budgetMs;
    if (await isPageIdle(this.page, budgetMs))
      return;
    const remaining = deadline - performance.now();
    if (remaining > 0)
      await this.waitForTimeout(remaining);
  }

  async waitForTimeout(time: number) {
    if (this._javaScriptBlocked())
      await sleep(time);
    else
      await callOnPageNoTrace(this.page, page => page.waitForTimeout(time));
  }
}

export function renderModalStates(context: Pick<TabOwner, 'config' | 'modalStateTools'>, modalStates: ModalState[]): string[] {
  const result = ['### Modal state'];
  if (!modalStates.length)
    result.push('- There is no modal state present');
  for (const state of modalStates) {
    const tool = context.modalStateTools.find(candidate => candidate.clearsModalState === state.type);
    const description = truncateDataUrls(state.description);
    result.push(tool && isToolBlocked(context.config, tool.schema.name)
      ? `- [${description}]: would be handled by the "${tool.schema.name}" tool, but this server blocks it (blockedTools)`
      : `- [${description}]: can be handled by the "${tool?.schema.name}" tool`);
  }
  return result;
}

export async function waitForCompletion<R>(tab: Tab, callback: () => Promise<R>, requestedSettleMs?: number): Promise<R> {
  const settleMs = requestedSettleMs ?? tab.context.config.timeouts.settle ?? 500;
  const inFlight = new Set<Request>();
  let sawActivity = false;
  let mainFrameNavigated = false;
  let waitingForIdle = false;
  const idle = Promise.withResolvers<void>();
  const firstActivity = Promise.withResolvers<void>();
  const onActivity = () => {
    sawActivity = true;
    firstActivity.resolve();
  };
  const onSettled = (request: Request) => {
    inFlight.delete(request);
    if (waitingForIdle && !inFlight.size)
      idle.resolve();
  };
  let disposed = false;
  const dispose = () => {
    if (disposed)
      return;
    disposed = true;
    unlisten();
    clearTimeout(timeout);
  };
  const unlisten = listenAll(tab.page, [
    ['request', (request: Request) => { inFlight.add(request); onActivity(); }],
    ['requestfinished', onSettled],
    ['requestfailed', onSettled],
    ['framenavigated', (frame: Frame) => {
      onActivity();
      if (frame.parentFrame())
        return;
      mainFrameNavigated = true;
      dispose();
      void tab.waitForLoadState('load').then(idle.resolve);
    }],
  ]);
  const timeout = setTimeout(() => { dispose(); idle.resolve(); }, 10_000);
  // A delay the caller asked for is a promise, not a maximum.
  const smartSettle = requestedSettleMs === undefined && settleMs > 0 && !!tab.context.config.timeouts.smartSettle;
  let quiet = false;
  try {
    const result = await callback();
    const firstWindowMs = Math.min(100, settleMs);
    if (firstWindowMs <= 0) {
      await setImmediate();
      if (!sawActivity && !tab.page.isClosed()) {
        // A renderer round trip lets queued action events (e.g. a fetch on
        // keyup) arrive. Keep the delivery grace for a busy or navigating page.
        const flushed = callOnPageNoTrace(tab.page, page => page.evaluate(() => undefined)).catch(() => firstActivity.promise);
        await settleWithin(Promise.race([firstActivity.promise, flushed]), 2);
      }
    } else if (!sawActivity) {
      const firstWindow = settleWithin(firstActivity.promise, firstWindowMs);
      if (smartSettle)
        quiet = await Promise.race([firstWindow.then(() => false), isPageIdle(tab.page, settleMs)]);
      if (!quiet)
        await firstWindow;
    }
    waitingForIdle = true;
    if (!inFlight.size && !mainFrameNavigated)
      idle.resolve();
    await idle.promise;
    // Only a quiet fixed wait has already spent part of its delay watching
    // for activity. A request or frame navigation gets the full delay afterwards.
    const remaining = sawActivity || smartSettle ? settleMs : settleMs - firstWindowMs;
    if (remaining > 0 && (sawActivity || !quiet) && !tab.page.isClosed()) {
      try {
        const delay = tab.waitForTimeout(remaining);
        if (!smartSettle || !await Promise.race([delay.then(() => false), isPageIdle(tab.page, settleMs)]) || inFlight.size)
          await delay;
        else
          delay.catch(logUnhandledError);
      } catch (error) {
        if (!(tab.page.isClosed() && error instanceof Error && error.message.includes('Target page, context or browser has been closed')))
          throw error;
      }
    }
    return result;
  } finally {
    dispose();
  }
}

/** @public */
export async function callOnPageNoTrace<T>(page: Page, callback: (page: Page) => Promise<T>): Promise<T> {
  const internalPage = page as Page & { _wrapApiCall: (callback: () => Promise<T>, options: { internal: boolean }) => Promise<T> };
  return await internalPage._wrapApiCall(() => callback(page), { internal: true });
}
