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
import { errorMessage } from '../utils/errors.js';
import { logUnhandledError } from '../utils/log.js';

import type { DebuggerSession, Debuggee, ExtensionEventsV2, Tab } from './protocol.js';

function isUnsupportedDetachError(error: unknown): boolean {
  return /unknown method/i.test(errorMessage(error));
}

function isAlreadyDetachedError(error: unknown): boolean {
  return /not attached|already detached/i.test(errorMessage(error));
}

export type CDPMessage = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message: string };
};

type SendCommand = (method: string, params: any) => Promise<any>;
type SendToCDPClient = (message: CDPMessage) => void;

type TabSession = {
  tabId: number;
  sessionId: string;
  targetInfo: any;
  childSessions: Set<string>;
};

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
  private _detachSupported = true;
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

  handleExtensionEvent(method: string, params: any): void {
    switch (method) {
      case 'chrome.debugger.onEvent': {
        const [source, cdpMethod, cdpParams] = params as ExtensionEventsV2['chrome.debugger.onEvent']['params'];
        this._onDebuggerEvent(source, cdpMethod, cdpParams);
        break;
      }
      case 'chrome.debugger.onDetach': {
        const [source] = params as ExtensionEventsV2['chrome.debugger.onDetach']['params'];
        this._onDebuggerDetach(source);
        break;
      }
      case 'chrome.tabs.onCreated': {
        const [tab] = params as ExtensionEventsV2['chrome.tabs.onCreated']['params'];
        if (tab.id !== undefined) {
          this._knownTabs.set(tab.id, tab);
          if (this._autoAttach)
            void this._attachTab(tab.id).catch(logUnhandledError);
        }
        break;
      }
      case 'chrome.tabs.onRemoved': {
        const [tabId] = params as ExtensionEventsV2['chrome.tabs.onRemoved']['params'];
        this._knownTabs.delete(tabId);
        this._pendingStaleDetaches.delete(tabId);
        this._detachTab(tabId);
        break;
      }
      case 'extension.initialized': {
        this._ready.resolve();
        break;
      }
    }
  }

  async handleCDPCommand(method: string, params: any, sessionId: string | undefined): Promise<{ result: any } | undefined> {
    switch (method) {
      case 'Browser.getVersion':
        return {
          result: {
            protocolVersion: '1.3',
            product: 'Chrome/Extension-Bridge',
            userAgent: 'CDP-Bridge-Server/1.0.0',
          },
        };
      case 'Browser.setDownloadBehavior':
        return { result: {} };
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
        return { result: await this._createTarget(params?.url) };
      case 'Target.closeTarget':
        return { result: await this._closeTarget(params?.targetId) };
      case 'Target.getTargetInfo':
        return { result: sessionId ? this._tabSessions.values().find(session => session.sessionId === sessionId)?.targetInfo : undefined };
    }
    return undefined;
  }

  async forwardToExtension(method: string, params: any, sessionId: string | undefined): Promise<any> {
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

  private _onDebuggerEvent(source: DebuggerSession, method: string, params: any): void {
    if (source.tabId === undefined)
      return;
    const tabSession = this._tabSessions.get(source.tabId);
    if (!tabSession)
      return;
    const childSessionId = (params as { sessionId?: string } | undefined)?.sessionId;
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
        if (this._detachSupported) {
          try {
            await this._sendToExtension('chrome.debugger.detach', [{ tabId }]);
          } catch (error) {
            if (isUnsupportedDetachError(error))
              this._detachSupported = false;
            else if (!isAlreadyDetachedError(error))
              throw error;
          }
        }
        this._detachTab(tabId);
      }));
    });
  }

  private async _createTarget(url: string | undefined): Promise<{ targetId: string | undefined }> {
    const tab = await this._sendToExtension('chrome.tabs.create', [{ url }]);
    if (tab?.id === undefined)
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
        if (result?.targetInfo?.url?.startsWith(connectPagePrefix))
          await this._sendToExtension('chrome.tabs.remove', [tabId]);
      }));
    }
    return { targetId: tabSession.targetInfo?.targetId };
  }

  private async _closeTarget(targetId: string | undefined): Promise<{ success: boolean }> {
    const tabSession = targetId ? this._tabSessions.values().find(session => session.targetInfo?.targetId === targetId) : undefined;
    if (!tabSession)
      return { success: false };
    await this._sendToExtension('chrome.tabs.remove', [tabSession.tabId]);
    return { success: true };
  }

  private async _sendDebuggerCommand(target: DebuggerSession, method: string, params: any): Promise<any> {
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
    let result: any;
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
      if (debuggerAttached && this._detachSupported) {
        try {
          await this._sendToExtension('chrome.debugger.detach', [{ tabId }]);
        } catch (detachError) {
          if (!isCurrentAttempt())
            throw this._abandonAttachAttempt(tabId, false);
          if (isUnsupportedDetachError(detachError))
            this._detachSupported = false;
          else if (isAlreadyDetachedError(detachError))
            this._pendingStaleDetaches.set(tabId, (this._pendingStaleDetaches.get(tabId) ?? 0) + 1);
        }
      }
      if (!isCurrentAttempt())
        throw this._abandonAttachAttempt(tabId, false);
      throw error;
    }
    if (!isCurrentAttempt())
      throw this._abandonAttachAttempt(tabId, debuggerAttached);
    const targetInfo = result?.targetInfo;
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
    if (debuggerAttached && !tabTakenOver && this._detachSupported) {
      const undo = this._sendToExtension('chrome.debugger.detach', [{ tabId }]).catch(error => {
        if (isUnsupportedDetachError(error))
          this._detachSupported = false;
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
