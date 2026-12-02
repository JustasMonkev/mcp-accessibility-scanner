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

import { z } from 'zod';

import { Client } from '@modelcontextprotocol/client';

import { ToolRelay } from './toolRelay.js';
import { assertToolNotBlocked, isToolBlocked } from './toolPolicy.js';
import { logUnhandledError } from '../utils/log.js';
import type { ToolPolicy } from './toolPolicy.js';
import type { CallToolRequestContext, ServerBackend, ClientVersion, ServerBackendContext, Tool, CallToolResult, CallToolRequest } from './server.js';
import { ProxyClientOwner, type SharedClientSlot } from './sharedClientSlot.js';
import type { Transport } from '@modelcontextprotocol/client';

export type MCPProvider = {
  name: string;
  description: string;
  validate?(): void;
  connect(): Promise<Transport>;
};

export type SharedProxySelection = {
  slot: SharedClientSlot;
  providers: MCPProvider[];
};

export class ProxyBackend extends ProxyClientOwner implements ServerBackend {
  readonly dynamicToolList = true;
  private _contextSwitchTool: Tool;
  private _backendContext: ServerBackendContext | undefined;
  private _relay = new ToolRelay(client => {
    if (this._currentSlot === this._ownedSlot && this._currentClient === client)
      return this._backendContext?.notifyToolListChanged();
  }, logUnhandledError);

  constructor(private readonly _mcpProviders: MCPProvider[], private readonly _sharedSelection?: SharedProxySelection, private readonly _toolPolicy: ToolPolicy = {}) {
    super();
    this._contextSwitchTool = this._defineContextSwitchTool();
  }

  async initialize(context: ServerBackendContext, _clientVersion: ClientVersion): Promise<void> {
    this._backendContext = context;
    if (this._acquireShared(this._sharedSelection?.slot))
      return;
    await this._setCurrentClient(() => this._connectClient(this._mcpProviders[0]), false);
  }

  async listTools(requestContext?: Partial<Pick<CallToolRequestContext, 'signal' | '_meta'>>): Promise<Tool[]> {
    const client = this._client();
    const downstreamTools = await this._currentSlot.withLease(client, () => this._relay.listTools(client, requestContext));
    const tools = this._mcpProviders.length === 1 ? downstreamTools : [...downstreamTools, this._contextSwitchTool];
    return tools.filter(tool => !isToolBlocked(this._toolPolicy, tool.name));
  }

  async callTool(name: string, args: CallToolRequest['params']['arguments'], requestContext?: CallToolRequestContext): Promise<CallToolResult> {
    assertToolNotBlocked(this._toolPolicy, name);
    if (name === this._contextSwitchTool.name)
      return this._callContextSwitchTool(args);
    const client = this._client();
    return this._currentSlot.withLease(client, () => this._relay.callTool(client, name, args, requestContext));
  }

  private _client(): Client {
    if (!this._currentClient)
      throw new Error('Initialize the proxy backend before running tools.');
    return this._currentClient;
  }

  serverClosed?(): void {
    if (this._closed)
      return;
    this._relay.close();
    this._backendContext = undefined;
    this._closeClients();
  }

  private async _callContextSwitchTool(params: CallToolRequest['params']['arguments']): Promise<CallToolResult> {
    try {
      const factory = this._mcpProviders.find(factory => factory.name === params?.name);
      if (!factory)
        throw new Error('Unknown connection method: ' + params?.name);

      factory.validate?.();
      if (this._sharedSelection)
        await this._switchSharedClient(this._sharedSelection, factory.name);
      else
        await this._setCurrentClient(() => this._connectClient(factory), true);
      return {
        content: [{ type: 'text', text: '### Result\nSuccessfully changed connection method.\n' }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `### Result\nError: ${String(error)}\n` }],
        isError: true,
      };
    }
  }

  private _switchSharedClient(selection: SharedProxySelection, name: string): Promise<void> {
    return this._queueSharedSwitch(async () => {
      const { slot, providers } = selection;
      const provider = providers.find(factory => factory.name === name);
      if (!provider)
        throw new Error('Unknown connection method: ' + name);
      const toDefault = provider === providers[0];
      await this._applySharedSwitch(slot, () => this._connectClient(toDefault ? this._mcpProviders[0] : provider), toDefault);
    });
  }

  private _defineContextSwitchTool(): Tool {
    return {
      name: 'browser_connect',
      description: [
        'Connect to a browser using one of the available methods:',
        ...this._mcpProviders.map(factory => `- "${factory.name}": ${factory.description}`),
      ].join('\n'),
      inputSchema: z.toJSONSchema(z.object({
        name: z.enum(this._mcpProviders.map(factory => factory.name) as [string, ...string[]]).default(this._mcpProviders[0].name).describe('The method to use to connect to the browser'),
      })) as Tool['inputSchema'],
      annotations: {
        title: 'Connect to a browser context',
        readOnlyHint: true,
        openWorldHint: false,
      },
    };
  }

  // The replacement is connected before it is published, and the client it
  // replaces is closed only afterwards: a failed handshake keeps the working
  // client, and overlapping switches apply in call order. Once serverClosed()
  // has disposed the owned slot, a replacement still queued is not connected,
  // and one that finishes connecting afterwards is closed, not published.
  protected async _setCurrentClient(connect: () => Promise<Client>, notifyOnChange: boolean, isDefault = false) {
    await this._ownedSlot.replace(connect, {
      lease: false,
      publish: client => this._useClient(this._ownedSlot, client, isDefault),
    });
    if (notifyOnChange)
      await this._backendContext?.notifyToolListChanged().catch(logUnhandledError);
  }

  private async _connectClient(factory: MCPProvider): Promise<Client> {
    const client = new Client({ name: 'Playwright MCP Proxy', version: '0.0.0' });
    client.setRequestHandler('ping', () => ({}));
    this._relay.observe(client);

    const transport = await factory.connect();
    await client.connect(transport);
    return client;
  }
}
