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
import { ToolRelay } from '@/mcp/toolRelay';
import { assertToolNotBlocked, isToolBlocked } from '@/mcp/server';
import { logUnhandledError } from '@/utils/log';
import { ProxyClientOwner, type SharedClientSlot } from '@/mcp/sharedClientSlot';
import type { CallToolRequestContext, ListToolsRequestContext, ServerBackend, ClientVersion, ServerBackendContext, Tool, CallToolResult, CallToolRequest, ToolPolicy } from '@/mcp/server';
import type { Client, Transport } from '@modelcontextprotocol/client';

export type MCPProvider = { name: string; description: string; validate?(): void; connect(): Promise<Transport> };
export type SharedProxySelection = { slot: SharedClientSlot; providers: MCPProvider[] };

export function contextSwitchTool(providers: Pick<MCPProvider, 'name' | 'description'>[]): Tool {
  return {
    name: 'browser_connect',
    description: ['Connect to a browser using one of the available methods:', ...providers.map(provider => `- "${provider.name}": ${provider.description}`)].join('\n'),
    inputSchema: z.toJSONSchema(z.object({
      name: z.enum(providers.map(provider => provider.name)).default(providers[0].name).describe('The method to use to connect to the browser'),
    })) as Tool['inputSchema'],
    annotations: { title: 'Connect to a browser context', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  };
}

export class ProxyBackend extends ProxyClientOwner implements ServerBackend {
  private _contextSwitchTool: Tool;
  private _backendContext: ServerBackendContext | undefined;
  private _relay = new ToolRelay(client =>
    this._currentSlot === this._ownedSlot && this._currentClient === client ? this._backendContext?.notifyToolListChanged() : undefined,
    logUnhandledError);

  constructor(private readonly _mcpProviders: MCPProvider[], private readonly _sharedSelection?: SharedProxySelection, private readonly _toolPolicy: ToolPolicy = {}) {
    super();
    this._contextSwitchTool = contextSwitchTool(_mcpProviders);
  }

  async initialize(context: ServerBackendContext, _clientVersion: ClientVersion): Promise<void> {
    this._backendContext = context;
    if (!this._acquireShared(this._sharedSelection?.slot))
      await this._setCurrentClient(() => this._connectClient(this._mcpProviders[0]), false);
  }

  async listTools(requestContext?: ListToolsRequestContext): Promise<Tool[]> {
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
    return await this._currentSlot.withLease(client, () => this._relay.callTool(client, name, args, requestContext));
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
      const factory = this._mcpProviders.find(provider => provider.name === params?.name);
      if (!factory)
        throw new Error('Unknown connection method: ' + params?.name);
      factory.validate?.();
      if (this._sharedSelection) {
        const { slot, providers } = this._sharedSelection;
        await this._queueSharedSwitch(async () => {
          const provider = providers.find(candidate => candidate.name === factory.name);
          if (!provider)
            throw new Error('Unknown connection method: ' + factory.name);
          const toDefault = provider === providers[0];
          await this._applySharedSwitch(slot, () => this._connectClient(toDefault ? this._mcpProviders[0] : provider), toDefault);
        });
      } else {
        await this._setCurrentClient(() => this._connectClient(factory), true);
      }
      return { content: [{ type: 'text', text: '### Result\nSuccessfully changed connection method.\n' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `### Result\nError: ${error}\n` }], isError: true };
    }
  }

  protected async _setCurrentClient(connect: () => Promise<Client>, notifyOnChange: boolean, isDefault = false) {
    await this._ownedSlot.replace(connect, { lease: false, publish: client => this._useClient(this._ownedSlot, client, isDefault) });
    if (notifyOnChange)
      await this._backendContext?.notifyToolListChanged().catch(logUnhandledError);
  }

  private async _connectClient(factory: MCPProvider): Promise<Client> {
    return await this._relay.connectClient({ name: 'Playwright MCP Proxy', version: '0.0.0' }, await factory.connect());
  }
}
