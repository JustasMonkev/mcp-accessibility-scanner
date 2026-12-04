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

import { ManualPromise } from '../mcp/manualPromise.js';
import { logUnhandledError } from '../utils/log.js';

import type { DebuggerSession, Debuggee, ExtensionCommandV2, ExtensionEventsV2, Tab } from './protocol.js';

export type CDPMessage = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message: string };
};

type SendCommand = <M extends keyof ExtensionCommandV2>(method: M, params: ExtensionCommandV2[M]['params']) => Promise<unknown>;
type SendToCDPClient = (message: CDPMessage) => void;

type TabSession = {
  tabId: number;
  sessionId: string;
  targetInfo: Record<string, unknown> | undefined;
  childSessions: Set<string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTabWithId(value: unknown): value is Tab & { id: number } {
  return isRecord(value) && typeof value.id === 'number';
}

function isDebuggerSession(value: unknown): value is DebuggerSession {
  return isRecord(value)
    && (value.tabId === undefined || typeof value.tabId === 'number')
    && (value.sessionId === undefined || typeof value.sessionId === 'string')
    && (value.extensionId === undefined || typeof value.extensionId === 'string')
    && (value.targetId === undefined || typeof value.targetId === 'string');
}

function extractTargetInfo(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) && isRecord(value.targetInfo) ? value.targetInfo : undefined;
}

function isExtensionEventName(method: string): method is keyof ExtensionEventsV2 {
  return method === 'chrome.debugger.onEvent'
    || method === 'chrome.debugger.onDetach'
    || method === 'chrome.tabs.onCreated'
    || method === 'chrome.tabs.onRemoved'
    || method === 'extension.initialized';
}

class TabDetachedWhileAttachingError extends Error {}

export class ExtensionProtocolV2 {
  private _sendToExtension: SendCommand;
  private _sendToCDPClient: SendToCDPClient | null = null;
  private _ready = new ManualPromise();
  private _knownTabs = new Map<number, Tab>();
  private _tabSessions = new Map<number, TabSession>();
  private _tabAttachmentPromises = new Map<number, Promise<TabSession>>();
  private _inFlightAttachAttempts = new Set<Promise<TabSession>>();
  private _pendingStaleDetaches = new Map<number, number>();
  private _pendingUndoDetaches = new Set<Promise<unknown>>();
  private _autoAttachOperation = Promise.resolve();
  private _autoAttach = false;
  private _nextSessionId = 1;

  constructor(sendToExtension: SendCommand, private _connectPagePrefix?: string) {
    this._sendToExtension = sendToExtension;
    void this._ready.catch(logUnhandledError);
  }

  ready(): Promise<void> {
    return this._ready;
  }

  connectOverCDP(sendToCDPClient: SendToCDPClient): void {
    this._sendToCDPClient = sendToCDPClient;
  }

  onExtensionDisconnect(reason: string): void {
    if (!this._ready.isDone())
      this._ready.reject(new Error(`Extension disconnected before initialization: ${reason}`));
  }

  handleExtensionEvent(method: string, params: unknown): void {
    if (!isExtensionEventName(method))
      return;
    // A malformed event throws, so the relay closes the extension connection.
    const malformed = () => new Error(`Malformed ${method} event from extension`);
    if (method === 'extension.initialized') {
      this._ready.resolve();
      return;
    }
    if (!Array.isArray(params))
      throw malformed();
    switch (method) {
      case 'chrome.debugger.onEvent': {
        if (!isDebuggerSession(params[0]) || typeof params[1] !== 'string')
          throw malformed();
        this._onDebuggerEvent(params[0], params[1], isRecord(params[2]) ? params[2] : undefined);
        break;
      }
      case 'chrome.debugger.onDetach': {
        if (!isDebuggerSession(params[0]))
          throw malformed();
        this._onDebuggerDetach(params[0]);
        break;
      }
      case 'chrome.tabs.onCreated': {
        const tab: unknown = params[0];
        if (!isRecord(tab))
          throw malformed();
        // A tab without an id is valid and is not tracked.
        if (isTabWithId(tab)) {
          this._knownTabs.set(tab.id, tab);
          if (this._autoAttach)
            void this._attachTab(tab.id).catch(logUnhandledError);
        }
        break;
      }
      case 'chrome.tabs.onRemoved': {
        const tabId: unknown = params[0];
        if (typeof tabId !== 'number')
          throw malformed();
        this._knownTabs.delete(tabId);
        this._pendingStaleDetaches.delete(tabId);
        this._detachTab(tabId);
        break;
      }
    }
  }

  async handleCDPCommand(method: string, params: Record<string, unknown> | undefined, sessionId: string | undefined): Promise<{ result: unknown } | undefined> {
    switch (method) {
      case 'Target.setAutoAttach': {
        if (sessionId)
          return undefined;
        if (params?.autoAttach)
          await this._enableAutoAttach();
        else
          await this._disableAutoAttach();
        return { result: {} };
      }
      case 'Target.createTarget':
        return { result: await this._createTarget(typeof params?.url === 'string' ? params.url : undefined) };
      case 'Target.closeTarget':
        return { result: await this._closeTarget(typeof params?.targetId === 'string' ? params.targetId : undefined) };
      case 'Target.getTargetInfo':
        return { result: sessionId ? this._tabSessions.values().find(session => session.sessionId === sessionId)?.targetInfo : undefined };
    }
    return undefined;
  }

  async forwardToExtension(method: string, params: object | undefined, sessionId: string | undefined): Promise<unknown> {
    if (!sessionId) {
      const tabSession = this._tabSessions.values().next().value;
      if (!tabSession)
        throw new Error(`No attached tab to forward browser-level command: ${method}`);
      return await this._sendDebuggerCommand({ tabId: tabSession.tabId }, method, params);
    }
    let tabSession = this._tabSessions.values().find(session => session.sessionId === sessionId);
    let cdpSessionId: string | undefined;
    if (!tabSession) {
      tabSession = this._tabSessions.values().find(session => session.childSessions.has(sessionId));
      cdpSessionId = sessionId;
    }
    if (!tabSession)
      throw new Error(`No tab found for sessionId: ${sessionId}`);
    return await this._sendDebuggerCommand({ tabId: tabSession.tabId, sessionId: cdpSessionId }, method, params);
  }

  private _emit(message: CDPMessage): void {
    this._sendToCDPClient?.(message);
  }

  private _onDebuggerEvent(source: DebuggerSession, method: string, params: Record<string, unknown> | undefined): void {
    if (source.tabId === undefined)
      return;
    const tabSession = this._tabSessions.get(source.tabId);
    if (!tabSession)
      return;
    const childSessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined;
    if (method === 'Target.attachedToTarget' && childSessionId)
      tabSession.childSessions.add(childSessionId);
    else if (method === 'Target.detachedFromTarget' && childSessionId)
      tabSession.childSessions.delete(childSessionId);
    this._emit({ sessionId: source.sessionId || tabSession.sessionId, method, params });
  }

  private _onDebuggerDetach(source: Debuggee): void {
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

  private _enableAutoAttach(): Promise<void> {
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
            throw new Error(`Failed to attach tab ${tabId}: ${retryError} (first attempt: ${firstError})`, { cause: retryError });
          }
        }
      }));
    });
  }

  private _disableAutoAttach(): Promise<void> {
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

  private async _createTarget(url: string | undefined): Promise<{ targetId: string | undefined }> {
    const tab = await this._sendToExtension('chrome.tabs.create', [{ url }]);
    if (!isTabWithId(tab))
      throw new Error('Failed to create tab');
    this._knownTabs.set(tab.id, tab);
    const tabSession = await this._attachTab(tab.id).catch(async firstError => {
      try {
        return await this._attachTab(tab.id);
      } catch (retryError) {
        throw new Error(`Failed to attach tab ${tab.id}: ${retryError} (first attempt: ${firstError})`, { cause: retryError });
      }
    });
    if (this._connectPagePrefix) {
      const connectPagePrefix = this._connectPagePrefix;
      const connectTabIds = this._knownTabs.entries()
          .filter(([tabId, knownTab]) => tabId !== tab.id && knownTab.url?.startsWith(connectPagePrefix))
          .map(([tabId]) => tabId).toArray();
      await Promise.allSettled(connectTabIds.map(async tabId => {
        const result = await this._sendDebuggerCommand({ tabId }, 'Target.getTargetInfo', undefined);
        const targetInfo = extractTargetInfo(result);
        if (typeof targetInfo?.url === 'string' && targetInfo.url.startsWith(connectPagePrefix))
          await this._sendToExtension('chrome.tabs.remove', [tabId]);
      }));
    }
    const targetId = typeof tabSession.targetInfo?.targetId === 'string' ? tabSession.targetInfo.targetId : undefined;
    return { targetId };
  }

  private async _closeTarget(targetId: string | undefined): Promise<{ success: boolean }> {
    const tabSession = targetId ? this._tabSessions.values().find(session => session.targetInfo?.targetId === targetId) : undefined;
    if (!tabSession)
      return { success: false };
    await this._sendToExtension('chrome.tabs.remove', [tabSession.tabId]);
    return { success: true };
  }

  private async _sendDebuggerCommand(target: DebuggerSession, method: string, params: object | undefined): Promise<unknown> {
    const command: [DebuggerSession, string, object?] = [target, method];
    if (params !== undefined)
      command.push(params);
    return await this._sendToExtension('chrome.debugger.sendCommand', command);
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
    const targetInfo = extractTargetInfo(result);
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
