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
import type * as playwright from 'playwright';
import type { Request, Response } from 'playwright';
import { callOnPageNoTrace, waitForCompletion } from './tools/utils.js';
import { logUnhandledError } from './utils/log.js';
import { errorMessage } from './utils/errors.js';
import { ManualPromise } from './mcp/manualPromise.js';
import { isToolBlocked } from './mcp/toolPolicy.js';
import { truncateDataUrls } from './utils/dataUrl.js';
import { safeIsoTimestampForFileName, truncateToUtf8Bytes, truncateWithMarker } from './utils/fileUtils.js';
import { rejectAfterTimeout, rejectOnAbort } from './utils/timeout.js';
import type { ModalState } from './tools/tool.js';

import type { Context } from './context.js';

export const TabEvents = {
  modalState: 'modalState'
};

export type TabEventsInterface = {
  [TabEvents.modalState]: [modalState: ModalState];
};

export type TabSnapshot = {
  url: string;
  title: string;
  mainDocumentStatus?: { status: number, statusText: string };
  ariaSnapshot: string;
  captureOrder: number;
  pageGeneration: number;
  modalStates: ModalState[];
  consoleMessages: ConsoleMessage[];
  /** Console messages since the previous snapshot that were dropped to keep `consoleMessages` bounded. */
  omittedConsoleMessages?: number;
  downloads: { download: playwright.Download, finished: boolean, outputFile: string, error?: string }[];
};

/** How an explicit navigation ended: a committed document, or a confirmed download that left the previous document in place. */
type NavigationOutcome = 'document' | 'download';

class StaleAriaSnapshotError extends Error {}

type MainFrameNavigation = { url: string, newDocument?: unknown, error?: string };
type FrameWithNavigationEvents = playwright.Frame & { _eventEmitter?: EventEmitter<{ navigated: [MainFrameNavigation] }> };

const defaultActionTimeoutMs = 5000;
const defaultNavigationTimeoutMs = 60000;
const fallbackOperationTimeoutMs = 5000;
const pageDefaultTimeouts = new WeakMap<playwright.Page, number>();
// Requests kept from earlier explicit navigations, requests kept for the
// current page, and console messages kept since the last explicit navigation
// and between snapshots.
// The oldest entries are dropped first and reported as omitted.
const maxRetainedRequests = 200;
const maxCurrentPageRequests = 200;
const maxRetainedConsoleMessages = 200;
const maxDownloadErrorBytes = 2000;
const maxFileNameBytes = 255;
export const unavailableSnapshotPrefix = '# Page snapshot unavailable:';

function uniqueDownloadFileName(suggestedFilename: string): string {
  const suggested = suggestedFilename.replace(/[. ]+$/, '') || 'download';
  const separator = suggested.lastIndexOf('.');
  const uniqueSuffix = `-${safeIsoTimestampForFileName()}`;
  const suffixBytes = Buffer.byteLength(uniqueSuffix, 'utf8');
  const base = separator > 0 ? suggested.slice(0, separator) : suggested;
  const extension = separator > 0 ? suggested.slice(separator) : '';
  const baseBudget = maxFileNameBytes - suffixBytes - Buffer.byteLength(extension, 'utf8');
  if (baseBudget < 1)
    return `${truncateToUtf8Bytes(suggested, maxFileNameBytes - suffixBytes)}${uniqueSuffix}`;
  return `${truncateToUtf8Bytes(base, baseBudget)}${uniqueSuffix}${extension}`;
}

export class Tab extends EventEmitter<TabEventsInterface> {
  readonly context: Context;
  readonly page: playwright.Page;
  private _lastTitle = 'about:blank';
  private _consoleMessages: ConsoleMessage[] = [];
  private _recentConsoleMessages: ConsoleMessage[] = [];
  private _omittedConsoleMessages = 0;
  private _omittedRecentConsoleMessages = 0;
  private _requests = new Map<number, Request>();
  private _requestIds = new WeakMap<Request, number>();
  private _nextRequestId = 0;
  private _navigationRequestId = 0;
  private _mainDocumentStatus: { status: number, statusText: string } | undefined;
  private _onPageClose: (tab: Tab) => void;
  private _modalStates: ModalState[] = [];
  private _downloads: TabSnapshot['downloads'] = [];
  private _lastAriaSnapshot: string | undefined;
  private _ariaSnapshotGeneration = 0;
  private _treeRead: Promise<void> = Promise.resolve();
  private _pageGeneration = 0;
  private _deliveredTrees = new WeakMap<object, string>();
  private _openWebSockets = new Set<playwright.WebSocket>();
  private _openRequests = new Set<Request>();
  private _openRequestsScanSize = 0;
  private _documentResponse: { response: Response, earlierWebSockets: Set<playwright.WebSocket> } | undefined;
  private _committedDocumentWebSockets: Set<playwright.WebSocket> | undefined;
  private _documentLoadObserved = false;
  private _mainFrameEvents: FrameWithNavigationEvents['_eventEmitter'] | undefined;
  private _settleWaits = new Map<Promise<void>, () => void>();

  private _pageListeners: { event: string, listener: (...args: any[]) => void }[] = [];

  constructor(context: Context, page: playwright.Page, onPageClose: (tab: Tab) => void) {
    super();
    this.context = context;
    this.page = page;
    this._onPageClose = onPageClose;
    const listen = (event: string, listener: (...args: any[]) => void) => {
      page.on(event as any, listener);
      this._pageListeners.push({ event, listener });
    };
    listen('framenavigated', (frame: playwright.Frame) => {
      if (!frame.parentFrame()) {
        this._replaceDocument();
        this._documentResponse = undefined;
      }
    });
    listen('domcontentloaded', () => {
      if (!this._committedDocumentWebSockets)
        return;
      for (const socket of this._committedDocumentWebSockets)
        this._forgetWebSocket(socket);
      this._committedDocumentWebSockets = undefined;
      this._documentLoadObserved = true;
    });
    listen('console', event => this._handleConsoleMessage(messageToConsoleMessage(event)));
    listen('pageerror', error => this._handleConsoleMessage(pageErrorToConsoleMessage(error)));
    listen('request', (request: Request) => {
      if (this._openRequests.size >= this._openRequestsScanSize)
        this._forgetSettledRequests();
      this._openRequests.add(request);
      this._addRequest(request);
    });
    listen('response', response => this._handleResponse(response));
    listen('requestfinished', this._onRequestSettled);
    listen('requestfailed', this._onRequestSettled);
    listen('websocket', (socket: playwright.WebSocket) => {
      this._openWebSockets.add(socket);
      socket.once('close', this._onWebSocketClose);
    });
    listen('close', () => this._onClose());
    listen('filechooser', chooser => {
      this.setModalState({
        type: 'fileChooser',
        description: 'File chooser',
        fileChooser: chooser,
      });
    });
    listen('dialog', dialog => this._dialogShown(dialog));
    listen('dialogclosed', dialog => this._dialogClosed(dialog));
    listen('download', download => {
      this.context.trackPendingDownload(this._downloadStarted(download), download.suggestedFilename());
    });
    if (!pageDefaultTimeouts.has(page)) {
      const defaultTimeout = context.config.timeouts.defaultTimeout ?? defaultActionTimeoutMs;
      page.setDefaultNavigationTimeout(context.config.timeouts.navigationTimeout ?? defaultNavigationTimeoutMs);
      page.setDefaultTimeout(defaultTimeout);
      pageDefaultTimeouts.set(page, defaultTimeout);
    }
  }

  dispose() {
    for (const { event, listener } of this._pageListeners)
      this.page.off(event as any, listener);
    this._pageListeners = [];
    this._mainFrameEvents?.off('navigated', this._onMainFrameNavigated);
    this._requests.clear();
    this._openRequests.clear();
    this._forgetWebSockets();
    this._endSettleWaits();
  }

  continueSettleWait(wait: Promise<void>, end: () => void) {
    this._settleWaits.set(wait, end);
    void wait.finally(() => this._settleWaits.delete(wait));
  }

  hasSettleWaits(): boolean {
    return this._settleWaits.size > 0;
  }

  async settleWaitsEnded(signal?: AbortSignal): Promise<void> {
    while (this._settleWaits.size)
      await rejectOnAbort(() => Promise.all(this._settleWaits.keys()), signal);
  }

  private _endSettleWaits() {
    for (const end of this._settleWaits.values())
      end();
  }

  modalStates(): ModalState[] {
    return this._modalStates;
  }

  setModalState(modalState: ModalState) {
    this._modalStates.push(modalState);
    this.emit(TabEvents.modalState, modalState);
  }

  clearModalState(modalState: ModalState) {
    this._modalStates = this._modalStates.filter(state => state !== modalState);
  }

  modalStatesMarkdown(): string[] {
    return renderModalStates(this.context, this.modalStates());
  }

  private _dialogShown(dialog: playwright.Dialog) {
    this.setModalState({
      type: 'dialog',
      description: `"${dialog.type()}" dialog with message "${dialog.message()}"`,
      dialog,
    });
  }

  private _dialogClosed(dialog: playwright.Dialog) {
    const state = this._modalStates.find(state => state.type === 'dialog' && state.dialog === dialog);
    if (state)
      this.clearModalState(state);
  }

  private async _downloadStarted(download: playwright.Download) {
    const entry: TabSnapshot['downloads'][number] = {
      download,
      finished: false,
      outputFile: await this.context.outputFile(uniqueDownloadFileName(download.suggestedFilename())),
    };
    this._downloads.push(entry);
    try {
      await download.saveAs(entry.outputFile);
      entry.finished = true;
    } catch (error) {
      entry.error = truncateWithMarker(truncateDataUrls(errorMessage(error)), maxDownloadErrorBytes);
      throw error;
    }
  }

  private _clearCollectedArtifacts() {
    this._consoleMessages.length = 0;
    this._recentConsoleMessages.length = 0;
    this._omittedConsoleMessages = 0;
    this._omittedRecentConsoleMessages = 0;
    this._mainDocumentStatus = undefined;
    this._replaceDocument();
  }

  private _replaceDocument() {
    ++this._pageGeneration;
    this._invalidateAriaSnapshot();
    this._deliveredTrees = new WeakMap();
  }

  deliveredTree(client: object, pageGeneration: number): string | undefined {
    return pageGeneration === this._pageGeneration ? this._deliveredTrees.get(client) : undefined;
  }

  setDeliveredTree(client: object, pageGeneration: number, tree: string | undefined) {
    if (tree !== undefined && pageGeneration === this._pageGeneration)
      this._deliveredTrees.set(client, tree);
    else
      this._deliveredTrees.delete(client);
  }

  private _markRequestsNavigation() {
    for (const id of this._requests.keys()) {
      if (this._requests.size <= maxRetainedRequests)
        break;
      this._requests.delete(id);
    }
    this._navigationRequestId = this._nextRequestId;
  }

  private _invalidateAriaSnapshot() {
    ++this._ariaSnapshotGeneration;
    this._lastAriaSnapshot = undefined;
  }

  private _handleConsoleMessage(message: ConsoleMessage) {
    this._omittedConsoleMessages += retainRecent(this._consoleMessages, message, maxRetainedConsoleMessages);
    this._omittedRecentConsoleMessages += retainRecent(this._recentConsoleMessages, message, maxRetainedConsoleMessages);
  }

  private _addRequest(request: Request) {
    const id = ++this._nextRequestId;
    this._requestIds.set(request, id);
    this._requests.set(id, request);
    // Current-page IDs are contiguous and only ever dropped oldest first, so
    // the one that leaves the window is exactly maxCurrentPageRequests back.
    const evicted = id - maxCurrentPageRequests;
    if (evicted > this._navigationRequestId)
      this._requests.delete(evicted);
    return id;
  }

  private _handleResponse(response: Response) {
    if (this.page.isClosed())
      return;
    const request = response.request();
    const id = this._requestIds.get(request) ?? this._addRequest(request);
    if (id > this._navigationRequestId && request.isNavigationRequest() && response.frame() === this.page.mainFrame() && !request.redirectedTo()) {
      this._mainDocumentStatus = { status: response.status(), statusText: response.statusText() };
      this._documentResponse = { response, earlierWebSockets: new Set(this._openWebSockets) };
      if (!this._mainFrameEvents) {
        this._mainFrameEvents = (response.frame() as FrameWithNavigationEvents)._eventEmitter;
        this._mainFrameEvents?.on('navigated', this._onMainFrameNavigated);
      }
    }
  }

  private _onMainFrameNavigated = (navigation: MainFrameNavigation) => {
    if (!navigation.error && navigation.newDocument && this._documentResponse && navigation.url.split('#')[0] === this._documentResponse.response.url())
      this._committedDocumentWebSockets = this._documentResponse.earlierWebSockets;
  };

  private _onClose() {
    pageDefaultTimeouts.delete(this.page);
    this._endSettleWaits();
    this._mainFrameEvents?.off('navigated', this._onMainFrameNavigated);
    this.page.off('requestfinished', this._onRequestSettled);
    this.page.off('requestfailed', this._onRequestSettled);
    this._requests.clear();
    this._openRequests.clear();
    this._forgetWebSockets();
    this._clearCollectedArtifacts();
    this._onPageClose(this);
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

  lastTitle(): string {
    return this._lastTitle;
  }

  setDefaultTimeout(timeout: number) {
    this.page.setDefaultTimeout(timeout);
    pageDefaultTimeouts.set(this.page, timeout);
  }

  operationTimeout(): number {
    const defaultTimeout = pageDefaultTimeouts.get(this.page) ?? defaultActionTimeoutMs;
    return defaultTimeout > 0 ? defaultTimeout : fallbackOperationTimeoutMs;
  }

  isCurrentTab(): boolean {
    return this === this.context.currentTab();
  }

  async waitForLoadState(state: 'load', options?: { timeout?: number }): Promise<void> {
    await callOnPageNoTrace(this.page, page => page.waitForLoadState(state, options).catch(logUnhandledError));
  }

  /**
   * Without `returnOnDialog`, resolves to `'download'` when the URL started a
   * confirmed download instead of committing a document; the page then still
   * shows the previous document. With `returnOnDialog`, resolves `undefined`.
   */
  async navigate(url: string, options?: { returnOnDialog?: boolean }): Promise<NavigationOutcome | undefined> {
    if (options?.returnOnDialog && this.modalStates().length)
      throw new Error(`Cannot navigate while a modal state is present.\n${this.modalStatesMarkdown().join('\n')}`);
    this._markRequestsNavigation();
    this._clearCollectedArtifacts();
    if (!options?.returnOnDialog)
      return await this._navigate(url);
    await this._navigateReturningOnDialog(() => this._navigate(url));
    return undefined;
  }

  private async _navigateReturningOnDialog(start: () => Promise<unknown>): Promise<ModalState[]> {
    let navigation: Promise<unknown> | undefined;
    const modalStates = await this._raceAgainstModalStates(async () => {
      navigation = start();
      await navigation;
    });
    if (modalStates.length && navigation) {
      const pageGeneration = this._pageGeneration;
      void navigation.catch(error => {
        if (pageGeneration === this._pageGeneration)
          this._handleConsoleMessage(navigationFailureToConsoleMessage(error));
      });
    }
    return modalStates;
  }

  private async _navigate(url: string): Promise<NavigationOutcome> {
    const downloadEvent = new ManualPromise<playwright.Download>();
    const downloadListener = (download: playwright.Download) => downloadEvent.resolve(download);
    this.page.once('download', downloadListener);
    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded' });
    } catch (error) {
      if (!errorMessage(error).includes('Download is starting'))
        throw error;
      const download = await this.withPageStateTimeout(downloadEvent, 'waiting for download').catch(() => undefined);
      if (!download)
        throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
      return 'download';
    } finally {
      this.page.off('download', downloadListener);
    }

    await this.waitForLoadState('load', { timeout: fallbackOperationTimeoutMs });
    return 'document';
  }

  goBack(options?: Parameters<playwright.Page['goBack']>[0]) {
    this._mainDocumentStatus = undefined;
    return this.page.goBack(options);
  }

  goBackReturningOnDialog(options?: Parameters<playwright.Page['goBack']>[0]): Promise<ModalState[]> {
    return this._navigateReturningOnDialog(() => this.goBack(options));
  }

  consoleMessages(): ConsoleMessage[] {
    return this._consoleMessages;
  }

  /** Console messages since the last explicit navigation dropped from `consoleMessages()` to keep it bounded. */
  omittedConsoleMessages(): number {
    return this._omittedConsoleMessages;
  }

  requests(all = false, afterId = 0, limit = Infinity): Map<number, Request> {
    if (all && !afterId && limit === Infinity)
      return this._requests;
    const entries = new Map<number, Request>();
    if (!this._requests.size || afterId >= this._nextRequestId || limit <= 0)
      return entries;
    const first = Math.max(afterId + 1, all ? 1 : this._navigationRequestId + 1);
    // Iterate retained entries rather than ID ranges: prior-navigation and
    // current-window evictions can leave arbitrarily large gaps between IDs.
    for (const [id, request] of this._requests) {
      if (id < first)
        continue;
      entries.set(id, request);
      if (entries.size >= limit)
        break;
    }
    return entries;
  }

  hasOpenWebSocket(): boolean {
    return this._openWebSockets.size > 0;
  }

  hasOpenRequest(): boolean {
    this._forgetSettledRequests();
    return this._openRequests.size > 0;
  }

  private _forgetSettledRequests() {
    for (const request of this._openRequests) {
      if (request.timing().responseEnd >= 0 || request.failure())
        this._openRequests.delete(request);
    }
    this._openRequestsScanSize = 2 * this._openRequests.size;
  }

  private _onRequestSettled = (request: Request) => {
    this._openRequests.delete(request);
  };

  private _onWebSocketClose = (socket: playwright.WebSocket) => {
    this._forgetWebSocket(socket);
  };

  private _forgetWebSocket(socket: playwright.WebSocket) {
    socket.off('close', this._onWebSocketClose);
    this._openWebSockets.delete(socket);
    this._documentResponse?.earlierWebSockets.delete(socket);
    this._committedDocumentWebSockets?.delete(socket);
  }

  private _forgetWebSockets() {
    for (const socket of this._openWebSockets)
      this._forgetWebSocket(socket);
    this._documentResponse = undefined;
    this._committedDocumentWebSockets = undefined;
  }

  documentLoadObserved(): boolean {
    return this._documentLoadObserved;
  }

  /** Requests in `requests(all, afterId)` (up to `throughId`, if bounded) that were issued in this tab but are no longer retained. */
  omittedRequests(all = false, afterId = 0, throughId?: number): number {
    const first = Math.max(afterId + 1, all ? 1 : this._navigationRequestId + 1);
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

  request(id: number): Request | undefined {
    return this._requests.get(id);
  }

  async withPageStateTimeout<T>(promise: Promise<T>, description: string, timeoutMs = this.operationTimeout()): Promise<T> {
    return await rejectAfterTimeout(promise, timeoutMs, `Timed out after ${timeoutMs}ms while ${description}.`);
  }

  async captureSnapshot(boxes?: boolean): Promise<TabSnapshot> {
    let tabSnapshot: TabSnapshot | undefined;
    const capture = new AbortController();
    const snapshotGeneration = this._ariaSnapshotGeneration;
    const pageState = { url: this.page.url(), mainDocumentStatus: this._mainDocumentStatus, pageGeneration: this._pageGeneration };
    const modalStates = await this._raceAgainstModalStates(async () => {
      const [snapshot, title] = await Promise.all([
        this._captureAriaSnapshot(this._readTreeInTurn(boxes, capture.signal), pageState.pageGeneration).catch(error => {
          if (!(error instanceof StaleAriaSnapshotError)) {
            logUnhandledError(error);
            if (snapshotGeneration === this._ariaSnapshotGeneration)
              this._invalidateAriaSnapshot();
          }
          return { yaml: `${unavailableSnapshotPrefix} ${errorMessage(error)}`, order: this._ariaSnapshotGeneration };
        }),
        this.withPageStateTimeout(
            this.page.title(),
            'reading page title',
        ).catch(error => {
          logUnhandledError(error);
          return this._lastTitle;
        }),
      ]);
      this._lastTitle = title;
      tabSnapshot = {
        ...pageState,
        title,
        ariaSnapshot: snapshot.yaml,
        captureOrder: snapshot.order,
        modalStates: [],
        consoleMessages: [],
        downloads: this._downloads,
      };
    });
    if (!tabSnapshot) {
      capture.abort(new StaleAriaSnapshotError('A modal state interrupted the accessibility snapshot.'));
      this._invalidateAriaSnapshot();
      return {
        ...pageState,
        title: '',
        ariaSnapshot: '',
        captureOrder: 0,
        modalStates,
        consoleMessages: [],
        downloads: [],
      };
    }
    tabSnapshot.consoleMessages = this._recentConsoleMessages;
    tabSnapshot.omittedConsoleMessages = this._omittedRecentConsoleMessages;
    this._recentConsoleMessages = [];
    this._omittedRecentConsoleMessages = 0;
    return tabSnapshot;
  }

  private _javaScriptBlocked(): boolean {
    return this._modalStates.some(state => state.type === 'dialog');
  }

  private async _raceAgainstModalStates(action: () => Promise<unknown>): Promise<ModalState[]> {
    if (this.modalStates().length)
      return this.modalStates();

    const promise = new ManualPromise<ModalState[]>();
    const listener = (modalState: ModalState) => promise.resolve([modalState]);
    this.once(TabEvents.modalState, listener);

    try {
      return await Promise.race([
        action().then(() => []),
        promise,
      ]);
    } finally {
      this.off(TabEvents.modalState, listener);
    }
  }

  async waitForCompletion(callback: () => Promise<unknown>, settleMs?: number, audit?: boolean) {
    await this._raceAgainstModalStates(() => waitForCompletion(this, callback, settleMs, audit));
  }

  async refLocator(params: { element: string, ref: string }): Promise<playwright.Locator> {
    return (await this.refLocators([params]))[0];
  }

  async refLocators(params: { element: string, ref: string }[]): Promise<playwright.Locator[]> {
    const cached = this._lastAriaSnapshot;
    const snapshot = cached && await this._refsMatchSnapshot(params, cached)
      ? cached
      : (await this._captureAriaSnapshot(this.page.ariaSnapshot({ mode: 'ai' }))).yaml;
    return params.map(param => {
      if (!snapshot.includes(`[ref=${param.ref}]`))
        throw new Error(`Ref ${param.ref} not found in the current page snapshot. Try capturing new snapshot.`);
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
      const current = await this.page.locator(`aria-ref=${param.ref}`)
          .ariaSnapshot({ mode: 'ai', depth: 1, timeout })
          .catch(() => '');
      return withoutSnapshotBox(current.split('\n', 1)[0]?.trim() ?? '') === withoutSnapshotBox(cached.trim());
    }));
    return pageGeneration === this._pageGeneration && matches.every(Boolean);
  }

  private _readTreeInTurn(boxes: boolean | undefined, signal: AbortSignal): Promise<string> {
    const timeoutMs = this.operationTimeout();
    const deadline = Date.now() + timeoutMs;
    const message = `Timed out after ${timeoutMs}ms while capturing page accessibility snapshot.`;
    const read = rejectOnAbort(() => rejectAfterTimeout(this._treeRead.then(() => {
      signal.throwIfAborted();
      if (Date.now() >= deadline)
        throw new Error(message);
      return this.page.ariaSnapshot({ mode: 'ai', boxes });
    }), timeoutMs, message), signal);
    this._treeRead = read.then(() => {}, () => {});
    return read;
  }

  private async _captureAriaSnapshot(read: Promise<string>, pageGeneration = this._pageGeneration): Promise<{ yaml: string, order: number }> {
    const yaml = await read;
    if (pageGeneration !== this._pageGeneration)
      throw new StaleAriaSnapshotError('Page changed while capturing accessibility snapshot.');
    this._lastAriaSnapshot = yaml;
    return { yaml, order: ++this._ariaSnapshotGeneration };
  }

  async waitForTimeout(time: number) {
    if (this._javaScriptBlocked()) {
      await new Promise(f => setTimeout(f, time));
      return;
    }

    await callOnPageNoTrace(this.page, page => page.waitForTimeout(time));
  }
}

function retainRecent<T>(list: T[], item: T, limit: number): number {
  list.push(item);
  if (list.length <= limit)
    return 0;
  list.shift();
  return 1;
}

function withoutSnapshotBox(line: string): string {
  return line.replace(/ \[box=[^\]]+\](?='?(?::|$))/, '');
}

export type ConsoleMessage = {
  type: ReturnType<playwright.ConsoleMessage['type']> | undefined;
  text: string;
  toString(): string;
};

function messageToConsoleMessage(message: playwright.ConsoleMessage): ConsoleMessage {
  return {
    type: message.type(),
    text: message.text(),
    toString: () => `[${message.type().toUpperCase()}] ${message.text()} @ ${message.location().url}:${message.location().lineNumber + 1}`,
  };
}

function pageErrorToConsoleMessage(errorOrValue: unknown): ConsoleMessage {
  const text = errorMessage(errorOrValue);
  const details = (errorOrValue instanceof Error && errorOrValue.stack) || text;
  return { type: undefined, text, toString: () => details };
}

function navigationFailureToConsoleMessage(error: unknown): ConsoleMessage {
  const text = `Navigation failed after dialog interruption: ${errorMessage(error)}`;
  return { type: undefined, text, toString: () => `Error: ${text}` };
}

export function renderModalStates(context: Context, modalStates: ModalState[]): string[] {
  const result: string[] = ['### Modal state'];
  if (modalStates.length === 0)
    result.push('- There is no modal state present');
  for (const state of modalStates) {
    const tool = context.modalStateTools.find(tool => tool.clearsModalState === state.type);
    const description = truncateDataUrls(state.description);
    if (tool && isToolBlocked(context.config, tool.schema.name))
      result.push(`- [${description}]: would be handled by the "${tool.schema.name}" tool, but this server blocks it (blockedTools)`);
    else
      result.push(`- [${description}]: can be handled by the "${tool?.schema.name}" tool`);
  }
  return result;
}
