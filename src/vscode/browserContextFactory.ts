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

import { assertStorageStateDoesNotResetUserProfile, existingOrNewBrowserContext } from '../browser/browserContextFactory.js';
import type { BrowserContextFactory, ClientInfo, ContextHandle } from '../browser/browserContextFactory.js';
import type { FullConfig } from '../config.js';
import type { BrowserContext } from 'playwright-core';

const allowedBrowserConnectLibs = new Set(['playwright', 'playwright-core']);

function isRemoteBrowserConnectAllowed(): boolean {
  const value = process.env.PLAYWRIGHT_MCP_VSCODE_ALLOW_REMOTE?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1')
    return true;
  const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  return !!v4Mapped && (((Number.parseInt(v4Mapped[1], 16) << 16) | Number.parseInt(v4Mapped[2], 16)) === 0x7f000001);
}

export function validateBrowserConnectLib(lib: unknown): string | undefined {
  if (typeof lib !== 'string' || !lib)
    return 'Invalid `lib`: expected one of "playwright", "playwright-core".';
  if (lib.includes('\0'))
    return 'Invalid `lib`: null bytes are not allowed.';
  if (lib.includes('/') || lib.includes('\\'))
    return 'Invalid `lib`: path separators are not allowed, expected one of "playwright", "playwright-core".';
  if (lib.includes(':'))
    return 'Invalid `lib`: URL schemes are not allowed, expected one of "playwright", "playwright-core".';
  if (lib.startsWith('.'))
    return 'Invalid `lib`: relative paths are not allowed, expected one of "playwright", "playwright-core".';
  if (!allowedBrowserConnectLibs.has(lib))
    return 'Invalid `lib`: expected one of "playwright", "playwright-core".';
  return undefined;
}

export function validateBrowserConnectConnectionString(connectionString: unknown): string | undefined {
  if (typeof connectionString !== 'string' || !connectionString)
    return 'Invalid `connectionString`: expected a ws: or wss: URL.';
  if (connectionString.includes('\0'))
    return 'Invalid `connectionString`: null bytes are not allowed.';
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return 'Invalid `connectionString`: expected a ws: or wss: URL.';
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:')
    return `Invalid \`connectionString\`: only ws: and wss: URLs are allowed (got "${url.protocol}").`;
  if (url.username || url.password)
    return 'Invalid `connectionString`: credentials (userinfo) are not allowed.';
  if (!url.hostname)
    return 'Invalid `connectionString`: missing hostname.';
  const loopback = isLoopbackHostname(url.hostname);
  if (!isRemoteBrowserConnectAllowed() && !loopback)
    return 'Invalid `connectionString`: only loopback hosts (localhost, 127.0.0.1, ::1) are allowed. Set PLAYWRIGHT_MCP_VSCODE_ALLOW_REMOTE=1 to allow remote hosts.';
  if (!loopback && url.protocol !== 'wss:')
    return 'Invalid `connectionString`: remote hosts require wss: to protect connection credentials.';
  return undefined;
}

export const vscodeProfileConflictRemedy = 'Drop --storage-state and sign in in the profile, or use a fresh isolated browser outside the VS Code provider.';

export class VSCodeBrowserContextFactory implements BrowserContextFactory {
  name = 'vscode';
  readonly sharedContext = true;
  readonly appliesStorageState = true;
  readonly sessionsUnsupportedReason = 'the VS Code extension supplies the browser\'s existing context, which every session would share (same tabs, cookies and storage).';

  constructor(private _config: FullConfig, private _playwright: typeof import('playwright-core'), private _connectionString: string) {}

  async createContext(clientInfo: ClientInfo, abortSignal: AbortSignal): Promise<ContextHandle> {
    assertStorageStateDoesNotResetUserProfile(this._config, vscodeProfileConflictRemedy);
    let launchOptions: Record<string, unknown> = { ...this._config.browser.launchOptions };
    if (this._config.browser.chromiumSandboxDefaulted)
      delete launchOptions.chromiumSandbox;
    if (this._config.browser.userDataDir) {
      launchOptions = {
        ...launchOptions,
        ...this._config.browser.contextOptions,
        userDataDir: this._config.browser.userDataDir,
      };
    }
    const connectionError = validateBrowserConnectConnectionString(this._connectionString);
    if (connectionError)
      throw new Error(connectionError);
    const connectionString = new URL(this._connectionString);
    connectionString.searchParams.set('launch-options', JSON.stringify(launchOptions));

    const browserType = this._playwright.chromium;
    const browser = await browserType.connect(connectionString.toString());

    let context: BrowserContext;
    try {
      context = await existingOrNewBrowserContext(browser, this._config);
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }

    return { browserContext: context, close: () => browser.close() };
  }
}
