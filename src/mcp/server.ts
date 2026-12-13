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
import debug from 'debug';

import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';
import { InProcessTransport } from './inProcessTransport.js';
import { createUrlRedactor, redactToolResult } from '../utils/url/urlRedaction.js';
import { logUnhandledError } from '../utils/log.js';
import { observations } from '../utils/telemetry.js';

import type { CacheHint, Server, Tool, CallToolResult, CallToolRequest, RequestId, RequestMeta, ServerNotification, Transport } from '@modelcontextprotocol/server';
import type { SkillCatalog, SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import type { Config } from '../../config.js';
import type { Telemetry } from '../telemetry.js';
export type { Server, Tool, CallToolResult, CallToolRequest } from '@modelcontextprotocol/server';

export type ToolPolicy = Pick<Config, 'allowedTools' | 'blockedTools'>;
export const isToolBlocked = (config: ToolPolicy, name: string): boolean => config.blockedTools?.includes(name) ?? false;

export function assertToolNotBlocked(config: ToolPolicy, name: string): void {
  if (isToolBlocked(config, name))
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool "${name}" not found`);
}

const bundledSkillsRoot = path.join(import.meta.dirname, '..', '..', 'skills');
const serverDebug = debug('pw:mcp:server');
let bundledSkills: Promise<SkillCatalog> | undefined;

export function loadBundledSkills(): Promise<SkillCatalog> {
  if (!bundledSkills) {
    bundledSkills = loadSkills(bundledSkillsRoot, { strict: true });
    bundledSkills.catch(() => { bundledSkills = undefined; });
  }
  return bundledSkills;
}

export type ClientVersion = { name: string, version: string };
export type CallToolRequestContext = {
  signal: AbortSignal; requestId: RequestId; _meta?: RequestMeta;
  sendNotification: (notification: ServerNotification) => Promise<void>;
};
export type ServerBackendContext = { notifyToolListChanged(): Promise<void> };

export interface ServerBackend {
  readonly dynamicToolList?: boolean;
  initialize?(context: ServerBackendContext, clientVersion: ClientVersion): Promise<void>;
  listTools(requestContext?: Partial<Pick<CallToolRequestContext, 'signal' | '_meta'>>): Promise<Tool[]>;
  callTool(name: string, args: CallToolRequest['params']['arguments'], requestContext?: CallToolRequestContext): Promise<CallToolResult>;
  serverClosed?(): void;
}

type ServerMetadata = {
  telemetry?: Telemetry; telemetrySession?: (id: string) => object | undefined;
  title?: string; instructions?: string; redactUrlParams?: readonly string[];
  toolListCacheHint?: CacheHint; skills?: SkillsExtension;
};

export type ServerBackendFactory = ServerMetadata & {
  name: string; nameInConfig: string; version: string;
  create: () => ServerBackend; createStateless?: () => ServerBackend;
};

export async function connect(factory: ServerBackendFactory, transport: Transport, runHeartbeat: boolean, heartbeatReady: Promise<void> = Promise.resolve()) {
  await createServer(factory.name, factory.version, factory.create(), runHeartbeat, { ...factory, heartbeatReady }).connect(transport);
}

export async function wrapInProcess(backend: ServerBackend): Promise<Transport> {
  return new InProcessTransport(createServer('Internal', '0.0.0', backend, false));
}

export function createServer(name: string, version: string, backend: ServerBackend, runHeartbeat: boolean, options?: ServerMetadata & { heartbeatReady?: Promise<void> }): Server {
  const redactSecrets = createUrlRedactor(options?.redactUrlParams);
  const mcp = new McpServer({ name, version, title: options?.title }, {
    instructions: options?.instructions,
    cacheHints: !backend.dynamicToolList && options?.toolListCacheHint ? { 'tools/list': options.toolListCacheHint } : undefined,
  });
  const server = mcp.server;
  server.registerCapabilities({ tools: { listChanged: true } });
  options?.skills?.attach(mcp);
  options?.telemetry?.attach(mcp, options.telemetrySession);

  let initialized: Promise<void> | undefined;
  const ensureInitialized = () => {
    if (initialized)
      return initialized;
    const init = (async () => {
      await backend.initialize?.({ notifyToolListChanged: () => server.sendToolListChanged() }, server.getClientVersion() ?? { name: 'unknown', version: 'unknown' });
    })();
    init.catch(() => {
      if (initialized === init)
        initialized = undefined;
    });
    return initialized = init;
  };

  server.setRequestHandler('tools/list', async (_request, ctx) => {
    serverDebug('listTools');
    await ensureInitialized();
    const tools = await backend.listTools({ _meta: ctx.mcpReq._meta, signal: ctx.mcpReq.signal });
    return {
      tools: redactSecrets ? tools.map(tool => ({
        ...tool,
        ...(typeof tool.title === 'string' ? { title: redactSecrets(tool.title) } : undefined),
        ...(typeof tool.description === 'string' ? { description: redactSecrets(tool.description) } : undefined),
        ...(typeof tool.annotations?.title === 'string' ? { annotations: { ...tool.annotations, title: redactSecrets(tool.annotations.title) } } : undefined),
      })) : tools,
    };
  });

  let heartbeatRunning = false;
  server.setRequestHandler('tools/call', async (request, ctx) => {
    serverDebug('callTool', request);
    await ensureInitialized();
    if (runHeartbeat && !heartbeatRunning) {
      heartbeatRunning = true;
      void (options?.heartbeatReady ?? Promise.resolve()).then(() => startHeartbeat(server)).catch(logUnhandledError);
    }
    const requestContext: CallToolRequestContext = {
      signal: ctx.mcpReq.signal, requestId: ctx.mcpReq.id, _meta: ctx.mcpReq._meta,
      sendNotification: notification => ctx.mcpReq.notify(
          redactSecrets && notification.method === 'notifications/progress' && typeof notification.params?.message === 'string'
            ? { ...notification, params: { ...notification.params, message: redactSecrets(notification.params.message) } }
            : notification
      ),
    };
    try {
      return redactToolResult(await backend.callTool(request.params.name, request.params.arguments || {}, requestContext), redactSecrets);
    } catch (error) {
      if (ProtocolError.isInstance(error))
        throw error;
      observations.getStore()?.failure(error);
      return redactToolResult({ content: [{ type: 'text', text: `### Result\n${String(error)}` }], isError: true }, redactSecrets);
    }
  });
  for (const [event, listener] of [['initialized', () => { ensureInitialized().catch(logUnhandledError); }], ['close', () => backend.serverClosed?.()]] as const) {
    const prev = server[`on${event}`];
    server[`on${event}`] = () => { prev?.(); listener(); };
  }
  return server;
}

function startHeartbeat(server: Server) {
  const trimmed = process.env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS?.trim();
  const parsed = trimmed ? Number(trimmed) : NaN;
  const timeout = Number.isFinite(parsed) ? parsed : 5000;
  if (timeout <= 0)
    return;
  const beat = () => {
    server.request({ method: 'ping' }, { timeout }).then(() => setTimeout(beat, 3000)).catch(error => {
      if (!ProtocolError.isInstance(error) || error.code !== ProtocolErrorCode.MethodNotFound)
        void server.close();
    });
  };
  beat();
}
