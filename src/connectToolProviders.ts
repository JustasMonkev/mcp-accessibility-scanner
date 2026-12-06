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

import * as mcpServer from './mcp/server.js';
import { assertStorageStateSupported } from './browserContextFactory.js';
import { BrowserServerBackend } from './browserServerBackend.js';
import { BrowserSessionRegistry } from './browserSessions.js';
import { assertNetworkPolicySupported } from './networkPolicy.js';

import type { BrowserContextFactory } from './browserContextFactory.js';
import type { FullConfig } from './config.js';
import type { MCPProvider } from './mcp/proxyBackend.js';

export function connectToolProviders(config: FullConfig, browserContextFactory: BrowserContextFactory, extensionContextFactory: BrowserContextFactory) {
  const sessionRegistry = new BrowserSessionRegistry();
  return (ephemeralDefaultContext: boolean, sharedAcrossClients = false): MCPProvider[] => [
    {
      name: 'default',
      description: 'Starts standalone browser',
      connect: () => mcpServer.wrapInProcess(new BrowserServerBackend(config, browserContextFactory, sessionRegistry, { ephemeralDefaultContext, sharedAcrossClients })),
    },
    {
      name: 'extension',
      description: 'Connect to a browser using the Playwright MCP extension',
      validate: () => {
        assertNetworkPolicySupported(config, false);
        assertStorageStateSupported(config, extensionContextFactory, 'The "extension" method works through the browser you are already running and uses the context it already has. Stay on the "default" method, or restart without the storage state and sign in in that browser.');
      },
      connect: () => mcpServer.wrapInProcess(new BrowserServerBackend(config, extensionContextFactory, sessionRegistry, { ephemeralDefaultContext, sharedAcrossClients })),
    },
  ];
}
