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

import * as playwright from 'playwright-core';
import { startHttpServer } from '@/mcp/http';
import { CDPRelayServer } from '@/extension/cdpRelay';
import { debug } from '@/utils/log';

import type { ExtensionBrowserOptions } from '@/extension/cdpRelay';
import type { BrowserContextFactory, ClientInfo, ContextHandle } from '@/browser/browserContextFactory';

const debugLogger = debug('pw:mcp:relay');

export class ExtensionContextFactory implements BrowserContextFactory {
  readonly sharedContext = true;
  readonly disconnectsOnClose = true;
  readonly appliesStorageState = false;
  readonly sessionsUnsupportedReason = '--extension works through the browser you are already running and uses its existing context, which every session would share (same tabs, cookies and storage).';

  constructor(private readonly _browser: ExtensionBrowserOptions) {}

  get attachNeedsUser(): boolean {
    return !process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  }

  async createContext(clientInfo: ClientInfo, abortSignal: AbortSignal): Promise<ContextHandle> {
    abortSignal.throwIfAborted();
    const httpServer = await startHttpServer({}, abortSignal);
    const relay = new CDPRelayServer(httpServer, this._browser);
    const stop = () => relay.stop();
    abortSignal.addEventListener('abort', stop, { once: true });
    httpServer.once('close', () => abortSignal.removeEventListener('abort', stop));
    debugLogger(`CDP relay server started, extension endpoint: ${relay.extensionEndpoint()}.`);
    try {
      await relay.ensureExtensionConnectionForMCPContext(clientInfo, abortSignal);
      const browser = await playwright.chromium.connectOverCDP(relay.cdpEndpoint());
      browser.on('disconnected', stop);
      return {
        browserContext: browser.contexts()[0],
        close: async () => {
          debugLogger('close() called for browser context');
          await browser.close();
        },
      };
    } catch (error) {
      relay.stop();
      throw error;
    }
  }
}
