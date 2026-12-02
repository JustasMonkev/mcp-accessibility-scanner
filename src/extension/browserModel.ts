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

import { errorMessage } from '../utils/errors.js';
import { logUnhandledError } from '../utils/log.js';

import type { DebuggerSession, Debuggee, ExtensionCommandV2, Tab } from './protocol.js';

export type CDPMessage = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message: string };
};

export type SendCommand = <M extends keyof ExtensionCommandV2>(method: M, params: ExtensionCommandV2[M]['params']) => Promise<unknown>;
export type SendToCDPClient = (message: CDPMessage) => void;

type TabSession = {
  tabId: number;
  sessionId: string;
  targetInfo: Record<string, unknown> | undefined;
  childSessions: Set<string>;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  return typeof record?.[key] === 'string' ? record[key] : undefined;
}

class TabDetachedWhileAttachingError extends Error {}

export class BrowserModel {
  private _sendToCDPClient: SendToCDPClient | null = null;
  private _knownTabs = new Map<number, Tab>();
  private _tabSessions = new Map<number, TabSession>();
  private _tabAttachmentPromises = new Map<number, Promise<TabSession>>();
  private _inFlightAttachAttempts = new Set<Promise<TabSession>>();
  private _pendingStaleDetaches = new Map<number, number>();
  private _pendingUndoDetaches = new Set<Promise<unknown>>();
  private _autoAttachOperation = Promise.resolve();
  private _autoAttach = false;
  private _nextSessionId = 1;

  constructor(private _sendToExtension: SendCommand, private _connectPagePrefix?: string) {}

  connectOverCDP(sendToCDPClient: SendToCDPClient): void {
    this._sendToCDPClient = sendToCDPClient;
  }

  private _emit(message: CDPMessage): void {
    this._sendToCDPClient?.(message);
  }

  onTabCreated(tab: Tab): void {
    if (tab.id === undefined)
      return;
    this._knownTabs.set(tab.id, tab);
    if (this._autoAttach)
      void this._attachTab(tab.id).catch(logUnhandledError);
  }

  onTabRemoved(tabId: number): void {
    this._knownTabs.delete(tabId);
    this._pendingStaleDetaches.delete(tabId);
    this._detachTab(tabId);
  }

  onDebuggerEvent(source: DebuggerSession, method: string, params: unknown): void {
    if (source.tabId === undefined)
      return;
    const tabSession = this._tabSessions.get(source.tabId);
    if (!tabSession)
      return;
    const childSessionId = stringField(asRecord(params), 'sessionId');
    if (method === 'Target.attachedToTarget' && childSessionId)
      tabSession.childSessions.add(childSessionId);
    else if (method === 'Target.detachedFromTarget' && childSessionId)
      tabSession.childSessions.delete(childSessionId);
    this._emit({ sessionId: source.sessionId || tabSession.sessionId, method, params });
  }

  onDebuggerDetach(source: Debuggee): void {
    if (source.tabId === undefined)
      return;
    const staleDetaches = this._pendingStaleDetaches.get(source.tabId);
    if (staleDetaches) {
      if (staleDetaches === 1)
        this._pendingStaleDetaches.delete(source.tabId);
      else
        this._pendingStaleDetaches.set(source.tabId, staleDetaches - 1);
      return;
    }
    this._knownTabs.delete(source.tabId);
    this._detachTab(source.tabId);
  }

  enableAutoAttach(): Promise<void> {
    return this._runAutoAttachOperation(async () => {
      this._autoAttach = true;
      const attachIgnoringCancellation = async (tabId: number) => {
        try {
          await this._attachTab(tabId);
        } catch (error) {
          if (!(error instanceof TabDetachedWhileAttachingError))
            throw error;
        }
      };
      await Promise.all([...this._knownTabs.keys()].map(async tabId => {
        try {
          await attachIgnoringCancellation(tabId);
        } catch (firstError) {
          try {
            await attachIgnoringCancellation(tabId);
          } catch (retryError) {
            throw new Error(`Failed to attach tab ${tabId}: ${errorMessage(retryError)} (first attempt: ${errorMessage(firstError)})`, { cause: retryError });
          }
        }
      }));
    });
  }

  disableAutoAttach(): Promise<void> {
    return this._runAutoAttachOperation(async () => {
      this._autoAttach = false;
      while (this._inFlightAttachAttempts.size || this._pendingUndoDetaches.size)
        await Promise.allSettled([...this._inFlightAttachAttempts, ...this._pendingUndoDetaches]);
      await Promise.all([...this._tabSessions.keys()].map(async tabId => {
        await this._sendToExtension('chrome.debugger.detach', [{ tabId }]);
        this._detachTab(tabId);
      }));
    });
  }

  async createTarget(url: string | undefined): Promise<{ targetId: string | undefined }> {
    const tab = asRecord(await this._sendToExtension('chrome.tabs.create', [{ url }])) as Tab | undefined;
    if (typeof tab?.id !== 'number')
      throw new Error('Failed to create tab');
    const tabId = tab.id;
    this._knownTabs.set(tabId, tab);
    const tabSession = await this._attachTab(tabId).catch(async (firstError: unknown) => {
      try {
        return await this._attachTab(tabId);
      } catch (retryError) {
        throw new Error(`Failed to attach tab ${tabId}: ${errorMessage(retryError)} (first attempt: ${errorMessage(firstError)})`, { cause: retryError });
      }
    });
    if (this._connectPagePrefix) {
      const connectPagePrefix = this._connectPagePrefix;
      const connectTabIds = this._knownTabs.entries()
          .filter(([knownId, knownTab]) => knownId !== tabId && knownTab.url?.startsWith(connectPagePrefix))
          .map(([knownId]) => knownId).toArray();
      await Promise.allSettled(connectTabIds.map(async knownId => {
        const result = await this._sendDebuggerCommand({ tabId: knownId }, 'Target.getTargetInfo', undefined);
        if (stringField(asRecord(asRecord(result)?.targetInfo), 'url')?.startsWith(connectPagePrefix))
          await this._sendToExtension('chrome.tabs.remove', [knownId]);
      }));
    }
    return { targetId: stringField(tabSession.targetInfo, 'targetId') };
  }

  async closeTarget(targetId: string | undefined): Promise<{ success: boolean }> {
    const tabSession = targetId ? this._tabSessions.values().find(session => session.targetInfo?.targetId === targetId) : undefined;
    if (!tabSession)
      return { success: false };
    await this._sendToExtension('chrome.tabs.remove', [tabSession.tabId]);
    return { success: true };
  }

  getTargetInfo(sessionId: string | undefined): Record<string, unknown> | undefined {
    if (!sessionId)
      return undefined;
    return this._tabSessions.values().find(session => session.sessionId === sessionId)?.targetInfo;
  }

  async sendBrowserCommand(method: string, params: object | undefined): Promise<unknown> {
    const tabSession = this._tabSessions.values().next().value;
    if (!tabSession)
      throw new Error(`No attached tab to forward browser-level command: ${method}`);
    return this._sendDebuggerCommand({ tabId: tabSession.tabId }, method, params);
  }

  async sendCommand(sessionId: string, method: string, params: object | undefined): Promise<unknown> {
    let tabSession = this._tabSessions.values().find(session => session.sessionId === sessionId);
    let cdpSessionId: string | undefined;
    if (!tabSession) {
      tabSession = this._tabSessions.values().find(session => session.childSessions.has(sessionId));
      cdpSessionId = sessionId;
    }
    if (!tabSession)
      throw new Error(`No tab found for sessionId: ${sessionId}`);
    return this._sendDebuggerCommand({ tabId: tabSession.tabId, sessionId: cdpSessionId }, method, params);
  }

  private async _sendDebuggerCommand(target: DebuggerSession, method: string, params: object | undefined): Promise<unknown> {
    const command: [DebuggerSession, string, object?] = [target, method];
    if (params !== undefined)
      command.push(params);
    return this._sendToExtension('chrome.debugger.sendCommand', command);
  }

  private _attachTab(tabId: number): Promise<TabSession> {
    const existing = this._tabSessions.get(tabId);
    if (existing)
      return Promise.resolve(existing);
    const inFlight = this._tabAttachmentPromises.get(tabId);
    if (inFlight)
      return inFlight;
    const promise: Promise<TabSession> = Promise.resolve().then(() =>
      this._attachTabImpl(tabId, () => this._tabAttachmentPromises.get(tabId) === promise));
    this._tabAttachmentPromises.set(tabId, promise);
    const settled: Promise<TabSession> = promise.finally(() => {
      this._inFlightAttachAttempts.delete(settled);
      if (this._tabAttachmentPromises.get(tabId) === promise)
        this._tabAttachmentPromises.delete(tabId);
    });
    this._inFlightAttachAttempts.add(settled);
    return settled;
  }

  private _runAutoAttachOperation(operation: () => Promise<void>): Promise<void> {
    const result = this._autoAttachOperation.then(operation);
    this._autoAttachOperation = result.catch(() => {});
    return result;
  }

  private async _attachTabImpl(tabId: number, isCurrentAttempt: () => boolean): Promise<TabSession> {
    let debuggerAttached = false;
    let result: unknown;
    try {
      await this._sendToExtension('chrome.debugger.attach', [{ tabId }, '1.3']);
      debuggerAttached = true;
      result = await this._sendToExtension('chrome.debugger.sendCommand', [
        { tabId },
        'Target.getTargetInfo',
      ]);
    } catch (error) {
      if (!isCurrentAttempt())
        throw this._abandonAttachAttempt(tabId, debuggerAttached);
      if (debuggerAttached) {
        try {
          await this._sendToExtension('chrome.debugger.detach', [{ tabId }]);
        } catch {
          if (!isCurrentAttempt())
            throw this._abandonAttachAttempt(tabId, false);
          this._pendingStaleDetaches.set(tabId, (this._pendingStaleDetaches.get(tabId) ?? 0) + 1);
        }
      }
      if (!isCurrentAttempt())
        throw this._abandonAttachAttempt(tabId, false);
      throw error;
    }
    if (!isCurrentAttempt())
      throw this._abandonAttachAttempt(tabId, debuggerAttached);
    const targetInfo = asRecord(asRecord(result)?.targetInfo);
    const sessionId = `pw-tab-${this._nextSessionId++}`;
    const tabSession: TabSession = { tabId, sessionId, targetInfo, childSessions: new Set() };
    this._tabSessions.set(tabId, tabSession);
    this._emit({
      method: 'Target.attachedToTarget',
      params: {
        sessionId,
        targetInfo: { ...targetInfo, attached: true },
        waitingForDebugger: false,
      },
    });
    return tabSession;
  }

  private _abandonAttachAttempt(tabId: number, debuggerAttached: boolean): TabDetachedWhileAttachingError {
    const tabTakenOver = this._tabSessions.has(tabId) || this._tabAttachmentPromises.has(tabId);
    if (debuggerAttached && !tabTakenOver) {
      const undo = this._sendToExtension('chrome.debugger.detach', [{ tabId }]).catch(() => {
      });
      this._pendingUndoDetaches.add(undo);
      void undo.then(() => this._pendingUndoDetaches.delete(undo));
    }
    return new TabDetachedWhileAttachingError(`Tab ${tabId} was detached while attaching`);
  }

  private _detachTab(tabId: number): void {
    this._tabAttachmentPromises.delete(tabId);
    const tabSession = this._tabSessions.get(tabId);
    if (!tabSession)
      return;
    this._tabSessions.delete(tabId);
    this._emit({
      method: 'Target.detachedFromTarget',
      params: {
        sessionId: tabSession.sessionId,
        targetId: tabSession.targetInfo?.targetId,
      },
    });
  }
}
