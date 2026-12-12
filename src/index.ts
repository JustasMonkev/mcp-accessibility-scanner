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

import { assertNetworkPolicySupported } from './networkPolicy.js';
import { BrowserServerBackend } from './browserServerBackend.js';
import { resolveConfig } from './config.js';
import { contextFactory } from './browser/browserContextFactory.js';
import * as mcpServer from './mcp/server.js';
import { serverInstructions } from './tools.js';
import { packageJSON } from './utils/package.js';

import type { Config } from '../config.js';
import type { BrowserContext } from 'playwright-core';
import type { BrowserContextFactory } from './browser/browserContextFactory.js';
import type { Server } from '@modelcontextprotocol/server';

export async function createConnection(userConfig: Config = {}, contextGetter?: () => Promise<BrowserContext>): Promise<Server> {
  if (userConfig.browser?.profileDirName)
    throw new Error('browser.profileDirName is only applied by the CLI\'s extension mode (--extension or --connect-tool); createConnection launches no extension relay to consume it. Remove the field.');
  if (userConfig.closeTabsOnDisconnect === true)
    throw new Error('closeTabsOnDisconnect is only applied by the CLI\'s extension mode (--extension or --connect-tool); createConnection launches no extension relay to consume it. Remove the field or set it to false.');
  const config = await resolveConfig(userConfig);
  assertNetworkPolicySupported(config, !contextGetter);
  const factory: BrowserContextFactory = contextGetter ? {
    sharedContext: true,
    sessionsUnsupportedReason: 'this server was created with a custom browser context getter, which supplies a single browser context that every session would share.',
    async createContext() {
      const browserContext = await contextGetter();
      return { browserContext, close: () => browserContext.close() };
    },
  } : contextFactory(config);
  const telemetry = config.telemetry?.enabled ? await new (await import('./telemetry.js')).Telemetry(config).initialize(true) : undefined;
  const backend = new BrowserServerBackend(config, factory);
  const server = mcpServer.createServer('Playwright', packageJSON.version, backend, false, {
    title: 'Accessibility Scanner', instructions: serverInstructions(config), redactUrlParams: config.redactUrlParams,
    skills: await mcpServer.loadBundledSkills(), telemetry, telemetrySession: backend.peekSession,
  });
  if (telemetry) {
    const close = server.close.bind(server);
    server.close = async () => {
      try {
        await close();
      } finally {
        await telemetry.shutdown();
      }
    };
  }
  return server;
}
