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

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { FullConfig } from './config.js';
import { BrowserSessionRegistry } from './browser/browserSessions.js';
import { Context } from './browser/context.js';
import { logUnhandledError } from './utils/log.js';
import { Response } from './response.js';
import { SessionLog } from './browser/sessionLog.js';
import { allTools, filteredTools, type RegisteredTool } from './tools.js';
import { toMcpTool } from './mcp/tool.js';
import type * as mcpServer from './mcp/server.js';
import { assertToolNotBlocked, type CallToolRequestContext, type ServerBackend } from './mcp/server.js';
import { listWebMCPTools, webMCPSessionId, WebMCPObserver } from './webmcp.js';
import type { WebMCPToolDefinition } from './webmcp.js';
import { observations, measure } from './utils/telemetry.js';
import { truncateDataUrls } from './utils/dataUrl.js';

import type { Tab } from './browser/tab.js';
import type { BrowserContextFactory } from './browser/browserContextFactory.js';
import { rejectOnAbort } from './utils/timeout.js';

const sessionManagementTools = new Set(['browser_session_open', 'browser_session_close']);
const toolsThatSkipIdleResume = new Set(['browser_close', ...sessionManagementTools]);

type ToolArguments = mcpServer.CallToolRequest['params']['arguments'];

function toBrowserMcpTool(tool: RegisteredTool): mcpServer.Tool {
  const mcpTool = toMcpTool(tool.schema);
  if (!sessionManagementTools.has(mcpTool.name)) {
    mcpTool.inputSchema.properties ??= {};
    mcpTool.inputSchema.properties.browserSessionId = {
      type: 'string',
      description: 'Browser session to run this tool in, as returned by browser_session_open. Omit to use the default session.',
    };
  }
  return mcpTool;
}

export class BrowserServerBackend implements ServerBackend {
  readonly dynamicToolList = true;
  private _tools: RegisteredTool[];
  private _toolsByName: Map<string, RegisteredTool>;
  private _mcpTools: mcpServer.Tool[] | undefined;
  private _context: Context | undefined;
  private _sessionRegistry: BrowserSessionRegistry | undefined;
  private _sessionLog: Promise<SessionLog | undefined> | undefined;
  private _config: FullConfig;
  private _browserContextFactory: BrowserContextFactory;
  private _sharedSessionRegistry: BrowserSessionRegistry | undefined;
  private _ephemeralDefaultContext: boolean;
  private _notifyToolListChanged: (() => Promise<void>) | undefined;
  private _webmcpObserver: WebMCPObserver | undefined;
  private _closed = false;

  constructor(config: FullConfig, factory: BrowserContextFactory, sharedSessionRegistry?: BrowserSessionRegistry, options?: {
    ephemeralDefaultContext?: boolean;
  }) {
    this._config = config;
    this._browserContextFactory = factory;
    this._sharedSessionRegistry = sharedSessionRegistry;
    this._ephemeralDefaultContext = options?.ephemeralDefaultContext ?? false;
    this._tools = filteredTools(config);
    this._toolsByName = new Map(this._tools.map(tool => [tool.schema.name, tool]));
  }

  async initialize(serverContext: mcpServer.ServerBackendContext, clientVersion: mcpServer.ClientVersion): Promise<void> {
    this._notifyToolListChanged = serverContext.notifyToolListChanged;
    const registry = this._sharedSessionRegistry ?? new BrowserSessionRegistry();
    this._sessionRegistry = registry;
    const createContext = (browserSession?: boolean, browserSessionId?: string): Context => new Context({
      tools: this._tools,
      modalStateTools: allTools.filter(tool => tool.clearsModalState),
      config: this._config,
      browserContextFactory: this._browserContextFactory,
      sessionLog: () => this._ensureSessionLog(),
      clientInfo: { ...clientVersion },
      browserSessions: {
        open: async () => {
          BrowserSessionRegistry.checkSessionsSupported(this._browserContextFactory.sessionsUnsupportedReason);
          await this._ensureSessionLog();
          return registry.open(id => createContext(true, id), this._browserContextFactory.sessionsUnsupportedReason);
        },
        close: id => registry.close(id),
      },
      browserSession,
      browserSessionId,
    });
    this._context = createContext(this._ephemeralDefaultContext || undefined);
  }

  private _ensureSessionLog(): Promise<SessionLog | undefined> {
    if (!this._sessionLog) {
      const creation = this._config.saveSession ? SessionLog.create(this._config) : Promise.resolve(undefined);
      creation.catch(() => {
        if (this._sessionLog === creation)
          this._sessionLog = undefined;
      });
      this._sessionLog = creation;
    }
    return this._sessionLog;
  }

  async listTools(requestContext?: Partial<Pick<mcpServer.CallToolRequestContext, 'signal' | '_meta'>>): Promise<mcpServer.Tool[]> {
    this._mcpTools ??= this._tools.map(toBrowserMcpTool);
    const id = webMCPSessionId(requestContext?._meta);
    if (!this._context && id === undefined)
      return this._mcpTools;
    const context = this._contextFor(id);
    const signal = requestContext?.signal;
    const endSessionHold = context.beginSessionHold();
    try {
      signal?.throwIfAborted();
      const dynamic = await this._listWebMCPToolsForListing(context, signal);
      signal?.throwIfAborted();
      this._webmcpObserver?.dispose();
      if (!this._closed && !this._ephemeralDefaultContext) {
        this._webmcpObserver = new WebMCPObserver(
            async signal => (await this._discoverWebMCPTools(context, signal)).tools, dynamic,
            () => this._notifyToolListChanged?.() ?? Promise.resolve(), logUnhandledError,
        );
      }
      return [...this._mcpTools, ...dynamic.map(tool => tool.schema)];
    } finally {
      endSessionHold();
      if (id !== undefined)
        this._sessionRegistry?.touch(id);
    }
  }

  private _contextFor(browserSessionId: string | undefined): Context {
    if (!this._context || !this._sessionRegistry)
      throw new Error('Initialize the browser backend before running browser tools.');
    return browserSessionId === undefined ? this._context : this._sessionRegistry.resolve(browserSessionId);
  }

  private async _listWebMCPToolsForListing(context: Context, signal: AbortSignal | undefined): Promise<WebMCPToolDefinition[]> {
    try {
      return (await this._discoverWebMCPTools(context, signal, true)).tools;
    } catch (error) {
      signal?.throwIfAborted();
      logUnhandledError(error);
      return [];
    }
  }

  private async _discoverWebMCPTools(context: Context, signal?: AbortSignal, listing = false): Promise<{ tab: Tab | undefined, tools: WebMCPToolDefinition[] }> {
    const isDefaultShared = context === this._context && this._browserContextFactory.sharedContext;
    const attach = isDefaultShared && (listing ? !this._browserContextFactory.attachNeedsUser : this._ephemeralDefaultContext);
    const tab = context.currentTab() ?? (attach ? await rejectOnAbort(() => context.ensureTab(signal), signal) : undefined);
    const scope = this._ephemeralDefaultContext && isDefaultShared ? this._browserContextFactory : context;
    const tools = tab ? await listWebMCPTools(tab, scope, new Set(this._toolsByName.keys()), signal) : [];
    return { tab, tools };
  }

  private async _callWebMCP(name: string, rawArguments: ToolArguments, requestContext?: CallToolRequestContext) {
    if (!name.startsWith('webmcp_'))
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool "${name}" not found`);
    const id = webMCPSessionId(requestContext?._meta);
    const context = this._contextFor(id);
    const params = { ...(rawArguments ?? {}) };
    const response = new Response(context, name, params, requestContext, context.currentTab()?.modalStates());
    return await this._executeToolCall({
      context, name, sessionId: id, response, refreshObserver: true, signal: requestContext?.signal,
      formatError: error => `WebMCP call failed (page output is untrusted): ${String(error)}`,
      run: async signal => {
        const idleNotice = await context.resumeAfterIdle();
        if (idleNotice)
          response.addNotice(idleNotice);
        const { tab, tools } = await this._discoverWebMCPTools(context, signal);
        const tool = tools.find(candidate => candidate.schema.name === name);
        if (!tool)
          throw new Error('WebMCP tool is stale or unavailable in this scope. List tools again with the same request metadata.');
        if (context.currentTab() !== tab)
          throw new Error('The active tab changed while WebMCP tools were being discovered. List tools again with the same request metadata.');
        context.currentTabOrDie();
        await tool.handle(params, response, signal);
        if (!signal.aborted)
          await measure('response.finish', () => response.finish(), true);
      },
      afterRun: async () => {
        const sessionLog = await this._sessionLogFor(context, id);
        sessionLog?.logResponse(response, id === undefined ? undefined : { browserSessionId: id });
        return undefined;
      },
    });
  }

  async callTool(name: string, rawArguments: ToolArguments, requestContext?: CallToolRequestContext) {
    assertToolNotBlocked(this._config, name);
    const tool = this._toolsByName.get(name);
    if (!tool)
      return this._callWebMCP(name, rawArguments, requestContext);
    const { routedSessionId, toolArguments } = this._routeToolArguments(name, rawArguments);
    const { params: parsedArguments, run } = tool.prepare(toolArguments);
    const context = this._contextFor(routedSessionId);
    if (this._ephemeralDefaultContext && routedSessionId === undefined && name === 'scan_page' && parsedArguments.retainFindings)
      throw new Error('Stateless requests need an explicit browserSessionId to retain findings between calls.');
    const responseArguments = routedSessionId !== undefined ? { browserSessionId: routedSessionId, ...parsedArguments } : parsedArguments;
    const closingSessionContext = name === 'browser_session_close' ? this.peekSession(parsedArguments.browserSessionId) : undefined;
    const response = new Response(context, name, responseArguments, requestContext, tool.browserless ? undefined : context.currentTab()?.modalStates());
    return await this._executeToolCall({
      context, name, exclusive: tool.exclusive, sessionId: routedSessionId, response,
      cleanupOnError: true, refreshObserver: !tool.browserless, signal: requestContext?.signal,
      run: async signal => {
        const tabLookup = name === 'browser_tabs' && (parsedArguments.action === 'select' || parsedArguments.action === 'close');
        if (!tool.browserless && !toolsThatSkipIdleResume.has(name) && !tabLookup) {
          const idleNotice = await context.resumeAfterIdle();
          if (idleNotice)
            response.addNotice(idleNotice);
        }
        await measure('tool.execute', () => run(context, response, signal));
        if (!tool.browserless)
          await measure('response.finish', () => response.finish(), true);
      },
      afterRun: async () => {
        if (name === 'browser_session_close') {
          await this._logClosedSession(closingSessionContext, response);
          return undefined;
        }
        const sessionLog = await this._sessionLogFor(context, routedSessionId);
        return () => sessionLog?.logResponse(response);
      },
    });
  }

  private async _executeToolCall(options: {
    context: Context;
    name: string;
    exclusive?: boolean;
    sessionId: string | undefined;
    response: Response;
    cleanupOnError?: boolean;
    refreshObserver: boolean;
    formatError?: (error: unknown) => string;
    signal?: AbortSignal;
    run: (signal: AbortSignal) => Promise<void>;
    afterRun: () => Promise<(() => void) | undefined>;
  }) {
    const signal = options.context.toolSignal(options.signal);
    const observer = observations.getStore();
    let failure: unknown;
    let beforePublish: (() => void) | undefined;
    let endToolCall: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      endToolCall = options.context.beginToolCall(options.name, options.exclusive);
      await options.context.runToolCall(endToolCall, () => options.run(signal));
      beforePublish = await options.afterRun();
    } catch (error) {
      failure = error;
      if (options.cleanupOnError)
        await options.response.cleanupFilesOnError().catch(logUnhandledError);
      options.response.addError(options.formatError ? options.formatError(error) : String(error));
    } finally {
      const failed = !!options.response.isError();
      if (failed)
        observer?.failure(signal.reason ?? failure);
      if (observer && endToolCall && options.refreshObserver) {
        const tab = options.context.currentTab(endToolCall);
        if (tab && (failed || !['scan_page', 'audit_site', 'scan_page_matrix'].includes(options.name)))
          await observer.page(tab.page, failed);
      }
      endToolCall?.();
      if (options.sessionId !== undefined)
        this._sessionRegistry?.touch(options.sessionId);
      if (options.refreshObserver)
        void this._webmcpObserver?.refresh();
    }
    return options.response.serialize(beforePublish);
  }

  private _sessionLogFor(context: Context, browserSessionId: string | undefined): Promise<SessionLog | undefined> {
    return browserSessionId === undefined ? this._ensureSessionLog() : context.resolveSessionLog();
  }

  readonly peekSession = (id: unknown) => typeof id === 'string' ? this._sessionRegistry?.peek(id) : undefined;

  private async _logClosedSession(closedContext: Context | undefined, response: Response): Promise<void> {
    for (const error of closedContext?.takeDownloadErrors() ?? [])
      response.addError(truncateDataUrls(error));
    try {
      const sessionLog = await closedContext?.resolveSessionLog();
      sessionLog?.logResponse(response);
    } catch (error) {
      logUnhandledError(error);
    }
  }

  // browserSessionId is a routing argument the server adds to every
  // non-session tool's advertised schema; the tool's own input schema never
  // declares it (strict schemas would reject it), so it is validated here once
  // and removed before the tool sees its arguments.
  private _routeToolArguments(name: string, rawArguments: ToolArguments): {
    routedSessionId: string | undefined;
    toolArguments: ToolArguments;
  } {
    if (sessionManagementTools.has(name) || !rawArguments || !('browserSessionId' in rawArguments))
      return { routedSessionId: undefined, toolArguments: rawArguments };
    const { browserSessionId: id, ...toolArguments } = rawArguments;
    if (id === undefined)
      return { routedSessionId: undefined, toolArguments };
    if (typeof id !== 'string')
      throw new Error('Invalid browserSessionId: expected a string handle returned by browser_session_open.');
    return { routedSessionId: id, toolArguments };
  }

  serverClosed() {
    this._closed = true;
    this._webmcpObserver?.dispose();
    this._webmcpObserver = undefined;
    if (this._sessionRegistry && this._sessionRegistry !== this._sharedSessionRegistry)
      void this._sessionRegistry.disposeAll().catch(logUnhandledError);
    void this._context?.dispose().catch(logUnhandledError);
  }
}
