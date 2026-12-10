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

import path from 'node:path';
import { z } from 'zod';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import * as mcpServer from '../mcp/server.js';
import { start } from '../mcp/start.js';
import { ToolRelay } from '../mcp/toolRelay.js';
import { ProxyClientOwner, SharedClientSlot } from '../mcp/sharedClientSlot.js';
import { assertToolNotBlocked, isToolBlocked } from '../mcp/toolPolicy.js';
import { logUnhandledError } from '../utils/log.js';
import { errorMessage } from '../utils/errors.js';
import { packageJSON } from '../utils/package.js';

import { resolveOutputDir } from '../config.js';
import type { FullConfig } from '../config.js';
import { BrowserServerBackend } from '../browserServerBackend.js';
import { BrowserSessionRegistry } from '../browser/browserSessions.js';
import { assertStorageStateDoesNotResetUserProfile, contextFactory } from '../browser/browserContextFactory.js';
import { vscodeProfileConflictRemedy } from './browserContextFactory.js';
import { assertNetworkPolicySupported } from '../networkPolicy.js';
import { validateBrowserConnectConnectionString, validateBrowserConnectLib } from './validation.js';
import type { Transport } from '@modelcontextprotocol/client';
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import type { ClientVersion, ServerBackend, ServerBackendContext, Tool, CallToolResult, CallToolRequest } from '../mcp/server.js';

const contextSwitchOptions = z.object({
  connectionString: z.string().optional().describe('The connection string to use to connect to the browser'),
  lib: z.string().optional().describe('The library to use for the connection'),
});

function connectError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: `### Result\n${message}\n` }], isError: true };
}

/** @public */
export class VSCodeProxyBackend extends ProxyClientOwner implements ServerBackend {
  readonly dynamicToolList = true;

  private _sessionClient: Promise<Client> | undefined;
  private _contextSwitchTool: Tool;
  private _clientVersion?: ClientVersion;
  private _backendContext: ServerBackendContext | undefined;
  private _listedClient: Client | undefined;
  private _providerGeneration = 0;
  private _relay = new ToolRelay(client => {
    if (!this._sharedSlot && this._listedClient === client)
      return this._backendContext?.notifyToolListChanged();
  }, logUnhandledError);

  constructor(private readonly _config: FullConfig, private readonly _defaultTransportFactory: () => Promise<Transport>, private readonly _sharedSlot?: SharedClientSlot) {
    super();
    this._contextSwitchTool = this._defineContextSwitchTool();
  }

  async initialize(context: ServerBackendContext, clientVersion: ClientVersion): Promise<void> {
    this._backendContext = context;
    this._clientVersion = clientVersion;
    if (this._acquireShared(this._sharedSlot))
      return;
    await this._setCurrentClient(() => this._connectDefaultClient(), false, true);
  }

  async listTools(requestContext?: Partial<Pick<mcpServer.CallToolRequestContext, 'signal' | '_meta'>>): Promise<Tool[]> {
    const providerClient = this._currentClient;
    const generation = this._providerGeneration;
    const tools = await this._withToolClient('webmcp_', undefined, requestContext, async client => {
      const tools = await this._relay.listTools(client, requestContext);
      const currentProvider = generation === this._providerGeneration && client === this._currentClient;
      const activeHostSession = client !== providerClient && !this._currentClientIsDefault;
      if (currentProvider || activeHostSession)
        this._listedClient = client;
      return tools;
    });
    return [...tools, this._contextSwitchTool].filter(tool => !isToolBlocked(this._config, tool.name));
  }

  async callTool(name: string, args: CallToolRequest['params']['arguments'], requestContext?: mcpServer.CallToolRequestContext): Promise<CallToolResult> {
    assertToolNotBlocked(this._config, name);
    if (name === this._contextSwitchTool.name) {
      const parsed = contextSwitchOptions.safeParse(args ?? {});
      if (!parsed.success)
        throw new Error(`Invalid input for tool "${name}":\n${z.prettifyError(parsed.error)}`);
      // Parsing strips unknown keys; keep them so a request carrying only
      // unknown fields is not mistaken for an empty (disconnect) request.
      const unknownFields = Object.keys(args ?? {}).filter(key => !Object.hasOwn(contextSwitchOptions.shape, key));
      return this._callContextSwitchTool(parsed.data, unknownFields);
    }
    return await this._withToolClient(name, args, requestContext, client => this._relay.callTool(client, name, args, requestContext));
  }

  // Runs `use` against the client that serves `name`. A provider client is
  // leased for the duration, so a switch that publishes a replacement while
  // the request is still awaiting it closes it only once `use` settles. The
  // lease is taken in the same tick that reads the current provider.
  private async _withToolClient<T>(name: string, args: CallToolRequest['params']['arguments'], requestContext: Pick<mcpServer.CallToolRequestContext, '_meta'> | undefined, use: (client: Client) => Promise<T>): Promise<T> {
    const sessionTraffic = name.startsWith('webmcp_')
      ? requestContext?._meta?.browserSessionId !== undefined
      : name === 'browser_session_open' || name === 'browser_session_close' || typeof args?.browserSessionId === 'string';
    if (!sessionTraffic || this._currentClientIsDefault) {
      const client = this._currentClient;
      if (!client)
        throw new Error('Initialize the VS Code backend before running tools.');
      return await this._currentSlot.withLease(client, () => use(client));
    }
    return await use(await this._sessionClientForTool());
  }

  private async _sessionClientForTool(): Promise<Client> {
    if (!this._sessionClient) {
      const creation = this._connectDefaultClient();
      creation.catch(() => {
        if (this._sessionClient === creation)
          this._sessionClient = undefined;
      });
      this._sessionClient = creation;
    }
    return await this._sessionClient;
  }

  serverClosed?(): void {
    if (this._closed)
      return;
    this._relay.close();
    this._backendContext = undefined;
    this._listedClient = undefined;
    this._closeClients();
    void this._sessionClient?.then(client => client.close()).catch(logUnhandledError);
  }

  private async _callContextSwitchTool(params: z.infer<typeof contextSwitchOptions>, unknownFields: string[]): Promise<CallToolResult> {
    // Only an empty request disconnects. A request naming either field is a
    // switch and needs both as non-blank strings; anything partial, or any
    // other field in place of both, is an error that keeps the current
    // provider.
    if (params.connectionString === undefined && params.lib === undefined) {
      if (unknownFields.length)
        return connectError(`Invalid input: unknown field(s) ${unknownFields.map(field => `\`${field}\``).join(', ')}. Pass both \`connectionString\` and \`lib\` to switch providers, or omit all fields to disconnect.`);
      if (this._sharedSlot)
        await this._switchSharedClient(this._sharedSlot, undefined);
      else
        await this._setCurrentClient(() => this._connectDefaultClient(), true, true);
      return {
        content: [{ type: 'text', text: '### Result\nSuccessfully disconnected.\n' }],
      };
    }
    if (!params.connectionString?.trim() || !params.lib?.trim())
      return connectError('Invalid input: switching providers needs both `connectionString` and `lib` as non-blank strings. Omit both to disconnect.');

    const validationError = validateBrowserConnectLib(params.lib) || validateBrowserConnectConnectionString(params.connectionString);
    if (validationError)
      return connectError(validationError);

    try {
      assertNetworkPolicySupported(this._config, false);
      assertStorageStateDoesNotResetUserProfile(this._config, vscodeProfileConflictRemedy);
    } catch (error) {
      return connectError(errorMessage(error));
    }

    const { connectionString, lib } = params;
    if (this._sharedSlot)
      await this._switchSharedClient(this._sharedSlot, () => this._createSwitchTransport(connectionString, lib));
    else
      await this._setCurrentClient(async () => this._connectClient(await this._createSwitchTransport(connectionString, lib)), true, false);
    return {
      content: [{ type: 'text', text: '### Result\nSuccessfully connected.\n' }],
    };
  }

  private async _createSwitchTransport(connectionString: string, lib: string): Promise<Transport> {
    return new StdioClientTransport({
      command: process.execPath,
      cwd: process.cwd(),
      env: { PLAYWRIGHT_MCP_VSCODE_ALLOW_REMOTE: process.env.PLAYWRIGHT_MCP_VSCODE_ALLOW_REMOTE ?? '' },
      args: [
        path.join(import.meta.dirname, 'main.js'),
        JSON.stringify({ ...this._config, server: { ...this._config.server, authToken: undefined }, outputDir: resolveOutputDir(this._config) }),
        connectionString,
        lib,
      ],
    });
  }

  private _switchSharedClient(slot: SharedClientSlot, createTransport: (() => Promise<Transport>) | undefined): Promise<void> {
    return this._queueSharedSwitch(() => this._applySharedSwitch(slot, async () => {
      if (createTransport)
        return await this._connectClient(await createTransport());
      const transport = await this._defaultTransportFactory();
      this._assertOpen();
      return await this._connectClient(transport);
    }, !createTransport));
  }

  private _defineContextSwitchTool(): Tool {
    return {
      name: 'browser_connect',
      description: 'Do not call, this tool is used in the integration with the Playwright VS Code Extension and meant for programmatic usage only.',
      inputSchema: z.toJSONSchema(contextSwitchOptions) as Tool['inputSchema'],
      annotations: {
        title: 'Connect to a browser running in VS Code.',
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
    };
  }

  // The replacement is connected before it is published, and the client it
  // replaces is closed only afterwards: a failed handshake keeps the working
  // provider, and overlapping switches apply in call order. The transport is
  // created inside `connect`, in turn: once serverClosed() has disposed the
  // owned slot, a replacement still queued is neither created nor published,
  // and one that finishes connecting afterwards is closed.
  protected async _setCurrentClient(connect: () => Promise<Client>, notifyOnChange: boolean, isDefault = false) {
    await this._ownedSlot.replace(connect, {
      lease: false,
      publish: client => {
        ++this._providerGeneration;
        if (isDefault || this._listedClient === this._currentClient)
          this._listedClient = undefined;
        this._useClient(this._ownedSlot, client, isDefault);
      },
    });
    if (notifyOnChange)
      await this._backendContext?.notifyToolListChanged();
  }

  private async _connectDefaultClient(): Promise<Client> {
    return await this._connectClient(await this._defaultTransportFactory());
  }

  private async _connectClient(transport: Transport): Promise<Client> {
    if (!this._clientVersion)
      throw new Error('Initialize the VS Code backend before connecting a client.');
    const client = new Client(this._clientVersion);
    client.setRequestHandler('ping', () => ({}));
    this._relay.observe(client);

    await client.connect(transport);
    return client;
  }
}

export async function runVSCodeTools(config: FullConfig, registerExitCleanup?: (cleanup: () => Promise<void>) => void, skills?: SkillsExtension) {
  const browserContextFactory = contextFactory(config);
  const sessionRegistry = new BrowserSessionRegistry();
  const sharedSlot = new SharedClientSlot();
  registerExitCleanup?.(async () => {
    await sharedSlot.dispose();
  });
  const createBackend = (ephemeralDefaultContext: boolean, slot?: SharedClientSlot) =>
    new VSCodeProxyBackend(config, () => mcpServer.wrapInProcess(new BrowserServerBackend(config, browserContextFactory, sessionRegistry, { ephemeralDefaultContext })), slot);
  const serverBackendFactory: mcpServer.ServerBackendFactory = {
    name: 'Playwright w/ vscode',
    nameInConfig: 'playwright-vscode',
    version: packageJSON.version,
    redactUrlParams: config.redactUrlParams,
    skills,
    create: () => createBackend(false),
    createStateless: () => createBackend(true, sharedSlot),
  };
  await start(serverBackendFactory, config.server);
}
