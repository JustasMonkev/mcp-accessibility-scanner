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

import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { connect } from './server.js';
import { httpAddressToString, installHttpTransport, startHttpServer } from './http.js';
import { printToStderr } from '../utils/terminal.js';

import type { ServerBackendFactory } from './server.js';

export async function start(serverBackendFactory: ServerBackendFactory, options: { host?: string; port?: number; authToken?: string }) {
  if (options.port === undefined) {
    await connect(serverBackendFactory, new StdioServerTransport(), false);
    return;
  }

  const httpServer = await startHttpServer(options);
  try {
    await installHttpTransport(httpServer, serverBackendFactory, { authToken: options.authToken });
  } catch (error) {
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
    throw error;
  }
  const url = httpAddressToString(httpServer.address());

  const clientConfig: { url: string; headers?: { Authorization: string } } = {
    url: `${url}/mcp`
  };
  if (options.authToken !== undefined)
    clientConfig.headers = { Authorization: 'Bearer <YOUR_AUTH_TOKEN>' };
  const mcpConfig = { mcpServers: { [serverBackendFactory.nameInConfig]: clientConfig } };
  const message = [
    `Listening on ${url}`,
    options.authToken !== undefined ? 'Put this in your client config and replace <YOUR_AUTH_TOKEN> locally with your configured token:' : 'Put this in your client config:',
    JSON.stringify(mcpConfig, undefined, 2),
  ].join('\n');
  printToStderr(message);
}
