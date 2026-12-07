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

export const VERSION = 2;
const SUPPORTED_VERSIONS = [2, 3] as const;
export type ProtocolVersion = (typeof SUPPORTED_VERSIONS)[number];
export const EXTENSION_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm';

export function parseExtensionProtocolVersion(raw: string | undefined): ProtocolVersion | undefined {
  if (raw === undefined)
    return undefined;
  const trimmed = raw.trim();
  if (!trimmed)
    return undefined;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (parsed === 2 || parsed === 3)
      return parsed;
  }
  throw new Error(`Invalid PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION ${JSON.stringify(raw)}: supported versions are ${SUPPORTED_VERSIONS.join(' and ')}.`);
}

export function assertSupportedProtocolVersion(version: number): ProtocolVersion {
  if (version === 2 || version === 3)
    return version;
  throw new Error(`Unsupported extension protocol version ${String(version)}: supported versions are ${SUPPORTED_VERSIONS.join(' and ')}.`);
}

export type Debuggee = { tabId?: number; extensionId?: string; targetId?: string };
export type DebuggerSession = Debuggee & { sessionId?: string };
type TabCreateProperties = {
  active?: boolean;
  index?: number;
  openerTabId?: number;
  pinned?: boolean;
  url?: string;
  windowId?: number;
};
export type Tab = {
  id?: number;
  index: number;
  windowId: number;
  openerTabId?: number;
  url?: string;
  title?: string;
  active: boolean;
  pinned: boolean;
};
type TabRemoveInfo = { windowId: number; isWindowClosing: boolean };

export type ExtensionCommandV2 = {
  'chrome.debugger.attach': {
    params: [target: Debuggee, requiredVersion: string];
    result: void;
  };
  'chrome.debugger.detach': {
    params: [target: Debuggee];
    result: void;
  };
  'chrome.debugger.sendCommand': {
    params: [target: DebuggerSession, method: string, commandParams?: object];
    result: any;
  };
  'chrome.tabs.create': {
    params: [createProperties: TabCreateProperties];
    result: Tab;
  };
  'chrome.tabs.remove': {
    params: [tabIds: number | number[]];
    result: void;
  };
};

export type ExtensionEventsV2 = {
  'chrome.debugger.onEvent': {
    params: [source: DebuggerSession, method: string, eventParams?: object];
  };
  'chrome.debugger.onDetach': {
    params: [source: Debuggee, reason: string];
  };
  'chrome.tabs.onCreated': {
    params: [tab: Tab];
  };
  'chrome.tabs.onRemoved': {
    params: [tabId: number, removeInfo: TabRemoveInfo];
  };
  'extension.initialized': {
    params: [];
  };
};
