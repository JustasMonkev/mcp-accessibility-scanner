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

import { isUrlAllowedByOriginPolicy } from './utils/url/originPolicy.js';
import type { Browser, BrowserContext, CDPSession } from 'playwright-core';
import type { Config } from '../config.js';

type PolicyConfig = Pick<Config, 'network'> & { browser: NonNullable<Config['browser']> & { browserName: 'chromium' | 'firefox' | 'webkit' } };

const policyInstallations = new WeakMap<BrowserContext, Promise<void>>();
const browserPolicies = new WeakMap<Browser, Promise<CDPSession>>();
const hasNetworkPolicy = (config: PolicyConfig) => !!(config.network?.allowedOrigins?.length || config.network?.blockedOrigins?.length);

export function assertNetworkPolicySupported(config: PolicyConfig, ownsBrowser = true): void {
  if (!hasNetworkPolicy(config))
    return;
  if (config.browser.browserName !== 'chromium' || !ownsBrowser || config.browser.cdpEndpoint || config.browser.cdpLaunch || config.browser.remoteEndpoint)
    throw new Error('Origin restrictions require a locally launched Chromium browser. Restricted Firefox/WebKit, CDP, remote, extension, VS Code and custom-context connections are unsupported; no network policy was installed on the external browser.');
}

function getOrInstall<K extends object, V>(cache: WeakMap<K, Promise<V>>, key: K, create: () => Promise<V>): Promise<V> {
  let installation = cache.get(key);
  if (!installation) {
    installation = create();
    cache.set(key, installation);
    installation.catch(() => cache.delete(key));
  }
  return installation;
}

export function ensureNetworkPolicyRoutes(config: PolicyConfig, context: BrowserContext): Promise<void> {
  return hasNetworkPolicy(config) ? getOrInstall(policyInstallations, context, () => installPolicy(config, context)) : Promise.resolve();
}

async function installPolicy(config: PolicyConfig, context: BrowserContext): Promise<void> {
  assertNetworkPolicySupported(config);
  const browser = context.browser();
  if (browser?.browserType().name() !== 'chromium')
    throw new Error('Origin restrictions require a locally launched Chromium browser.');
  await getOrInstall(browserPolicies, browser, async () => {
    const session = await browser.newBrowserCDPSession();
    session.on('Fetch.requestPaused', event => {
      const command = isUrlAllowedByOriginPolicy(config.network, event.request.url)
        ? session.send('Fetch.continueRequest', { requestId: event.requestId })
        : session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
      void command.catch(() => {});
    });
    try {
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      return session;
    } catch (error) {
      await session.detach().catch(() => {});
      throw error;
    }
  });
  await context.route('**', async route =>
    isUrlAllowedByOriginPolicy(config.network, route.request().url()) ? route.continue() : route.abort('blockedbyclient'));
  await context.routeWebSocket('**', async socket => {
    if (isUrlAllowedByOriginPolicy(config.network, socket.url()))
      socket.connectToServer();
    else
      await socket.close({ code: 1008, reason: 'Blocked by origin policy' });
  });
}
