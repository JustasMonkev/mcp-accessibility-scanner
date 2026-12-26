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

import { errorMessage, logUnhandledError } from '@/utils/log';
import { ExtensionProtocolBase, type Debuggee, type DebuggerSession, type ExtensionCommandV2, type Tab } from '@/extension/protocol';

type SendCommand = <M extends keyof ExtensionCommandV2>(method: M, params: ExtensionCommandV2[M]['params']) => Promise<any>;
type TabSession = { tabId: number; sessionId: string; targetInfo: any; childSessions: Set<string> };
class TabDetachedWhileAttachingError extends Error {}

export class ExtensionProtocolV2 extends ExtensionProtocolBase {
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

  constructor(private readonly _sendToExtension: SendCommand, private _connectPagePrefix?: string) {
    super();
  }

  handleExtensionEvent(method: string, params: any): void {
    if (method === 'chrome.debugger.onEvent') {
      const [source, cdpMethod, cdpParams] = params as [DebuggerSession, string, any];
      const tabSession = source.tabId !== undefined ? this._tabSessions.get(source.tabId) : undefined;
      if (!tabSession)
        return;
      const childId = (cdpParams as { sessionId?: string } | undefined)?.sessionId;
      if (childId && cdpMethod === 'Target.attachedToTarget')
        tabSession.childSessions.add(childId);
      else if (childId && cdpMethod === 'Target.detachedFromTarget')
        tabSession.childSessions.delete(childId);
      this._emit({ sessionId: source.sessionId || tabSession.sessionId, method: cdpMethod, params: cdpParams });
    } else if (method === 'chrome.debugger.onDetach') {
      const { tabId } = params[0] as Debuggee;
      if (tabId === undefined)
        return;
      const stale = this._pendingStaleDetaches.get(tabId);
      if (stale) {
        if (stale === 1)
          this._pendingStaleDetaches.delete(tabId);
        else
          this._pendingStaleDetaches.set(tabId, stale - 1);
        return;
      }
      this._knownTabs.delete(tabId);
      this._detachTab(tabId);
    } else if (method === 'chrome.tabs.onCreated') {
      const tab: Tab = params[0];
      if (tab.id !== undefined) {
        this._knownTabs.set(tab.id, tab);
        if (this._autoAttach)
          void this._attachTab(tab.id).catch(logUnhandledError);
      }
    } else if (method === 'chrome.tabs.onRemoved') {
      const tabId: number = params[0];
      this._knownTabs.delete(tabId);
      this._pendingStaleDetaches.delete(tabId);
      this._detachTab(tabId);
    } else if (method === 'extension.initialized') {
      this._ready.resolve();
    }
  }

  async handleCDPCommand(method: string, params: any, sessionId: string | undefined): Promise<{ result: any } | undefined> {
    if (method === 'Browser.getVersion')
      return { result: { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'CDP-Bridge-Server/1.0.0' } };
    if (method === 'Browser.setDownloadBehavior')
      return { result: {} };
    if (method === 'Target.setAutoAttach' && !sessionId) {
      await this._setAutoAttach(Boolean(params?.autoAttach));
      return { result: {} };
    }
    if (method === 'Target.createTarget')
      return { result: await this._createTarget(params?.url) };
    if (method === 'Target.closeTarget') {
      const tabSession = params?.targetId ? this._tabSessions.values().find(session => session.targetInfo?.targetId === params.targetId) : undefined;
      if (!tabSession)
        return { result: { success: false } };
      await this._sendToExtension('chrome.tabs.remove', [tabSession.tabId]);
      return { result: { success: true } };
    }
    if (method === 'Target.getTargetInfo')
      return { result: sessionId ? this._tabSessions.values().find(session => session.sessionId === sessionId)?.targetInfo : undefined };
    return undefined;
  }

  async forwardToExtension(method: string, params: any, sessionId: string | undefined): Promise<any> {
    if (!sessionId) {
      const tabSession = this._tabSessions.values().next().value;
      if (!tabSession)
        throw new Error(`No attached tab to forward browser-level command: ${method}`);
      return await this._sendDebuggerCommand({ tabId: tabSession.tabId }, method, params);
    }
    const direct = this._tabSessions.values().find(session => session.sessionId === sessionId);
    const tabSession = direct ?? this._tabSessions.values().find(session => session.childSessions.has(sessionId));
    if (!tabSession)
      throw new Error(`No tab found for sessionId: ${sessionId}`);
    return await this._sendDebuggerCommand({ tabId: tabSession.tabId, sessionId: direct ? undefined : sessionId }, method, params);
  }

  private _setAutoAttach(enabled: boolean): Promise<void> {
    const result = this._autoAttachOperation.then(async () => {
      this._autoAttach = enabled;
      if (enabled) {
        await Promise.all([...this._knownTabs.keys()].map(tabId => this._attachTabWithRetry(tabId, true)));
        return;
      }
      while (this._inFlightAttachAttempts.size || this._pendingUndoDetaches.size)
        await Promise.allSettled([...this._inFlightAttachAttempts, ...this._pendingUndoDetaches]);
      const detaches = await Promise.allSettled([...this._tabSessions.keys()].map(async tabId => {
        const outcome = await this._tryDetachDebugger(tabId);
        if (outcome instanceof Error)
          throw outcome;
        this._detachTab(tabId);
      }));
      const failure = detaches.find(detach => detach.status === 'rejected');
      if (failure)
        throw failure.reason;
    });
    this._autoAttachOperation = result.catch(() => {});
    return result;
  }

  private async _createTarget(url: string | undefined): Promise<{ targetId: string | undefined }> {
    const tab = await this._sendToExtension('chrome.tabs.create', [{ url }]);
    if (tab?.id === undefined)
      throw new Error('Failed to create tab');
    this._knownTabs.set(tab.id, tab);
    const tabSession = await this._attachTabWithRetry(tab.id, false);
    const prefix = this._connectPagePrefix;
    if (prefix) {
      const connectTabIds = this._knownTabs.entries()
          .filter(([tabId, knownTab]) => tabId !== tab.id && knownTab.url?.startsWith(prefix))
          .map(([tabId]) => tabId).toArray();
      await Promise.allSettled(connectTabIds.map(async tabId => {
        const info = await this._sendDebuggerCommand({ tabId }, 'Target.getTargetInfo', undefined);
        if (info?.targetInfo?.url?.startsWith(prefix))
          await this._sendToExtension('chrome.tabs.remove', [tabId]);
      }));
    }
    return { targetId: tabSession?.targetInfo?.targetId };
  }

  private async _attachTabWithRetry(tabId: number, ignoreCancellation: boolean): Promise<TabSession | undefined> {
    const attempt = () => this._attachTab(tabId).catch(error => {
      if (ignoreCancellation && error instanceof TabDetachedWhileAttachingError)
        return undefined;
      throw error;
    });
    try {
      return await attempt();
    } catch (firstError) {
      try {
        return await attempt();
      } catch (retryError) {
        throw new Error(`Failed to attach tab ${tabId}: ${retryError} (first attempt: ${firstError})`, { cause: retryError });
      }
    }
  }

  private async _tryDetachDebugger(tabId: number): Promise<'detached' | 'unsupported' | 'already-detached' | Error> {
    if (!this._detachSupported)
      return 'unsupported';
    try {
      await this._sendToExtension('chrome.debugger.detach', [{ tabId }]);
      return 'detached';
    } catch (error) {
      const msg = errorMessage(error);
      if (/unknown method/i.test(msg)) {
        this._detachSupported = false;
        return 'unsupported';
      }
      if (/not attached|already detached/i.test(msg))
        return 'already-detached';
      return error instanceof Error ? error : new Error(msg);
    }
  }

  private _sendDebuggerCommand(target: DebuggerSession, method: string, params: any): Promise<any> {
    return this._sendToExtension('chrome.debugger.sendCommand', params !== undefined ? [target, method, params] : [target, method]);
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
    const settled = promise.finally(() => {
      this._inFlightAttachAttempts.delete(settled);
      if (this._tabAttachmentPromises.get(tabId) === promise)
        this._tabAttachmentPromises.delete(tabId);
    });
    this._inFlightAttachAttempts.add(settled);
    return settled;
  }

  private async _attachTabImpl(tabId: number, isCurrentAttempt: () => boolean): Promise<TabSession> {
    let debuggerAttached = false;
    let result: any;
    try {
      await this._sendToExtension('chrome.debugger.attach', [{ tabId }, '1.3']);
      debuggerAttached = true;
      result = await this._sendDebuggerCommand({ tabId }, 'Target.getTargetInfo', undefined);
    } catch (error) {
      if (!isCurrentAttempt())
        throw this._abandonAttachAttempt(tabId, debuggerAttached);
      if (debuggerAttached) {
        const outcome = await this._tryDetachDebugger(tabId);
        if (!isCurrentAttempt())
          throw this._abandonAttachAttempt(tabId, false);
        if (outcome === 'already-detached')
          this._pendingStaleDetaches.set(tabId, (this._pendingStaleDetaches.get(tabId) ?? 0) + 1);
      }
      throw error;
    }
    if (!isCurrentAttempt())
      throw this._abandonAttachAttempt(tabId, debuggerAttached);
    const targetInfo = result?.targetInfo;
    const sessionId = `pw-tab-${this._nextSessionId++}`;
    const tabSession: TabSession = { tabId, sessionId, targetInfo, childSessions: new Set() };
    this._tabSessions.set(tabId, tabSession);
    this._emit({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { ...targetInfo, attached: true }, waitingForDebugger: false } });
    return tabSession;
  }

  private _abandonAttachAttempt(tabId: number, debuggerAttached: boolean): TabDetachedWhileAttachingError {
    if (debuggerAttached && this._detachSupported && !this._tabSessions.has(tabId) && !this._tabAttachmentPromises.has(tabId)) {
      const undo = this._tryDetachDebugger(tabId);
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
    this._emit({ method: 'Target.detachedFromTarget', params: { sessionId: tabSession.sessionId, targetId: tabSession.targetInfo?.targetId } });
  }
}
