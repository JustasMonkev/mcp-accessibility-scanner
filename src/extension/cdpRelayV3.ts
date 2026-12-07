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

import type { CDPMessage } from './cdpRelayV2.js';

type SendToExtension = (message: CDPMessage) => void;
type SendToCDPClient = (message: CDPMessage) => void;

// Positive 32-bit integer reserved for the initial Browser.getVersion readiness probe
// so it never collides with Playwright's sequential 1..N command IDs.
const INIT_PROBE_ID = 2_147_483_647;

/**
 * Protocol v3 (upstream Playwright PR #44270): the extension WebSocket is a
 * plain flat-session CDP transport where the extension itself handles
 * Target.setAutoAttach, Target.createTarget, Target.closeTarget,
 * Browser.getVersion, and Browser.setDownloadBehavior.
 *
 * Unlike v2, v3 sends no `extension.initialized` event; instead the extension
 * holds incoming CDP commands until initial tab claiming finishes. Sending a
 * read-only `Browser.getVersion` probe on connect lets the relay wait for
 * initialization and surface immediate close reasons (e.g. a closed connect
 * page) before Playwright connects.
 */
export class ExtensionProtocolV3 {
  private readonly _sendToExtension: SendToExtension;
  private _sendToCDPClient: SendToCDPClient | null = null;
  private readonly _ready = new ManualPromise();
  private _waitingForInitProbe = false;

  constructor(sendToExtension: SendToExtension) {
    this._sendToExtension = sendToExtension;
    void this._ready.catch(logUnhandledError);
  }

  ready(): Promise<void> {
    return this._ready;
  }

  connectOverCDP(sendToCDPClient: SendToCDPClient): void {
    this._sendToCDPClient = sendToCDPClient;
  }

  onExtensionConnect(): void {
    if (this._waitingForInitProbe || this._ready.isDone())
      return;
    this._waitingForInitProbe = true;
    try {
      this._sendToExtension({ id: INIT_PROBE_ID, method: 'Browser.getVersion' });
    } catch (error) {
      this._waitingForInitProbe = false;
      if (!this._ready.isDone())
        this._ready.reject(error instanceof Error ? error : new Error(errorMessage(error)));
    }
  }

  onExtensionDisconnect(reason: string): void {
    this._waitingForInitProbe = false;
    if (!this._ready.isDone())
      this._ready.reject(new Error(`Extension disconnected before initialization: ${reason}`));
  }

  handleExtensionMessage(message: CDPMessage): void {
    if (this._waitingForInitProbe && message.id === INIT_PROBE_ID) {
      this._waitingForInitProbe = false;
      if (message.error)
        this._ready.reject(new Error(message.error.message || 'Extension failed to initialize'));
      else
        this._ready.resolve();
      return;
    }
    this._sendToCDPClient?.(message);
  }

  handlePlaywrightMessage(message: CDPMessage): void {
    try {
      this._sendToExtension(message);
    } catch (error) {
      if (message.id !== undefined) {
        this._sendToCDPClient?.({
          id: message.id,
          sessionId: message.sessionId,
          error: { message: errorMessage(error) },
        });
      }
    }
  }
}
