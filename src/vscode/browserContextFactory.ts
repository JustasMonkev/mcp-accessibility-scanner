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

import { assertStorageStateDoesNotResetUserProfile, existingOrNewBrowserContext, leaveOnAbort } from '@/browser/browserContextFactory';
import { rejectOnAbort } from '@/utils/timeout';
import type { BrowserContextFactory, ClientInfo, ContextHandle } from '@/browser/browserContextFactory';
import type { FullConfig } from '@/config';

const ALLOWED_LIBS = new Set(['playwright', 'playwright-core']);
const EXPECTED_LIB = 'expected one of "playwright", "playwright-core".';

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1')
    return true;
  const v4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  return !!v4Mapped && (((Number.parseInt(v4Mapped[1], 16) << 16) | Number.parseInt(v4Mapped[2], 16)) === 0x7f000001);
}

export function validateBrowserConnectLib(lib: unknown): string | undefined {
  if (!ALLOWED_LIBS.has(lib as string))
    return `Invalid \`lib\`: ${EXPECTED_LIB}`;
}

export function validateBrowserConnectConnectionString(connectionString: unknown): string | undefined {
  if (typeof connectionString !== 'string' || !connectionString)
    return 'Invalid `connectionString`: expected a ws: or wss: URL.';
  if (connectionString.includes('\0'))
    return 'Invalid `connectionString`: null bytes are not allowed.';
  const url = URL.parse(connectionString);
  if (!url)
    return 'Invalid `connectionString`: expected a ws: or wss: URL.';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:')
    return `Invalid \`connectionString\`: only ws: and wss: URLs are allowed (got "${url.protocol}").`;
  if (url.username || url.password)
    return 'Invalid `connectionString`: credentials (userinfo) are not allowed.';
  const loopback = isLoopbackHostname(url.hostname);
  const remoteAllowed = /^(1|true|yes)$/i.test(process.env.PLAYWRIGHT_MCP_VSCODE_ALLOW_REMOTE?.trim() ?? '');
  if (!remoteAllowed && !loopback)
    return 'Invalid `connectionString`: only loopback hosts (localhost, 127.0.0.1, ::1) are allowed. Set PLAYWRIGHT_MCP_VSCODE_ALLOW_REMOTE=1 to allow remote hosts.';
  if (!loopback && url.protocol !== 'wss:')
    return 'Invalid `connectionString`: remote hosts require wss: to protect connection credentials.';
}

export const vscodeProfileConflictRemedy = 'Drop --storage-state and sign in in the profile, or use a fresh isolated browser outside the VS Code provider.';

export class VSCodeBrowserContextFactory implements BrowserContextFactory {
  readonly sharedContext = true;
  readonly appliesStorageState = true;
  readonly sessionsUnsupportedReason = "the VS Code extension supplies the browser's existing context, which every session would share (same tabs, cookies and storage).";

  constructor(private _config: FullConfig, private _playwright: typeof import('playwright-core'), private _connectionString: string) {}

  createContext(_clientInfo: ClientInfo, abortSignal: AbortSignal): Promise<ContextHandle> {
    return leaveOnAbort(this._connect(abortSignal), abortSignal);
  }

  private async _connect(abortSignal: AbortSignal): Promise<ContextHandle> {
    assertStorageStateDoesNotResetUserProfile(this._config, vscodeProfileConflictRemedy);
    const { browser: browserCfg } = this._config;
    const launchOptions: Record<string, unknown> = { ...browserCfg.launchOptions };
    if (browserCfg.chromiumSandboxDefaulted)
      delete launchOptions.chromiumSandbox;
    if (browserCfg.userDataDir)
      Object.assign(launchOptions, browserCfg.contextOptions, { userDataDir: browserCfg.userDataDir });
    const connectionError = validateBrowserConnectConnectionString(this._connectionString);
    if (connectionError)
      throw new Error(connectionError);
    const connectionUrl = new URL(this._connectionString);
    connectionUrl.searchParams.set('launch-options', JSON.stringify(launchOptions));
    const browser = await this._playwright.chromium.connect(connectionUrl.toString());
    try {
      const browserContext = await rejectOnAbort(() => existingOrNewBrowserContext(browser, this._config), abortSignal);
      return { browserContext, close: () => browser.close() };
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }
}
