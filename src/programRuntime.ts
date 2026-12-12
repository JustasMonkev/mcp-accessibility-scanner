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

import readline from 'node:readline';

import * as mcpServer from './mcp/server.js';
import { start } from './mcp/start.js';
import { resolveCLIConfig } from './config.js';
import { packageJSON } from './utils/package.js';
import { Context } from './browser/context.js';
import { assertStorageStateDoesNotResetUserProfile, assertStorageStateSupported, contextFactory, PersistentContextFactory, persistentProfileConflictRemedy } from './browser/browserContextFactory.js';
import { ProxyBackend } from './mcp/proxyBackend.js';
import { SharedClientSlot } from './mcp/sharedClientSlot.js';
import { BrowserServerBackend } from './browserServerBackend.js';
import { SessionLog } from './browser/sessionLog.js';
import { BrowserSessionRegistry } from './browser/browserSessions.js';
import { assertNetworkPolicySupported } from './networkPolicy.js';
import { ExtensionContextFactory } from './extension/extensionContextFactory.js';
import { parseExtensionProtocolVersion } from './extension/protocol.js';
import { filteredTools, serverInstructions } from './tools.js';
import { logUnhandledError } from './utils/log.js';
import { createUrlRedactor, redactToolResult } from './utils/url/urlRedaction.js';
import { printToStderr, printToStdout } from './utils/terminal.js';
import { runVSCodeTools } from './vscode/host.js';

import type { MCPProvider, SharedProxySelection } from './mcp/proxyBackend.js';
import type { CLIOptions, FullConfig } from './config.js';
import type { BrowserContextFactory } from './browser/browserContextFactory.js';
import type { Telemetry } from './telemetry.js';

export type ProgramOptions = CLIOptions & { connectTool?: boolean; vscode?: boolean };

type ProgramContext = {
  config: FullConfig;
  browserContextFactory: BrowserContextFactory;
  extensionContextFactory: ExtensionContextFactory;
};

async function resolveProgramContext(options: ProgramOptions, extensionProviderReachable?: boolean): Promise<ProgramContext> {
  const config = await resolveCLIConfig(options);
  assertNetworkPolicySupported(config, !options.extension);
  const reachable = extensionProviderReachable ?? Boolean(options.extension || (options.connectTool && !options.vscode));
  const assertExtensionOptionReachable = (name: string) => {
    if (!reachable)
      throw new Error(`${name} is only supported in extension mode (--extension or --connect-tool).`);
    if (config.browser.contextOptions?.storageState && !options.extension)
      throw new Error(`${name} cannot reach the extension provider with a storage state: the --connect-tool extension provider refuses storage states at switch time. Drop the storage state, or run --extension without it.`);
    if ((config.network.allowedOrigins?.length || config.network.blockedOrigins?.length) && !options.extension)
      throw new Error(`${name} cannot reach the extension provider with origin restrictions: the --connect-tool extension provider refuses origin restrictions at switch time. Drop the origin restrictions, or run --extension without them.`);
  };
  if (config.browser.profileDirName) {
    assertExtensionOptionReachable('--profile-dir-name');
    if (!config.browser.userDataDir)
      throw new Error('--profile-dir-name requires --user-data-dir to name the profile directory inside it.');
  }
  if (config.closeTabsOnDisconnect)
    assertExtensionOptionReachable('--close-tabs-on-disconnect');
  const extensionProtocolVersion = parseExtensionProtocolVersion(process.env.PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION);
  if (extensionProtocolVersion !== undefined)
    assertExtensionOptionReachable('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION');
  const extensionContextFactory = new ExtensionContextFactory({
    browserChannel: config.browser.launchOptions.channel || 'chrome',
    userDataDir: config.browser.userDataDir,
    executablePath: config.browser.launchOptions.executablePath,
    profileDirName: config.browser.profileDirName,
    tabGroup: config.tabGroup,
    closeTabsOnDisconnect: config.closeTabsOnDisconnect,
    protocolVersion: extensionProtocolVersion,
  });
  if (options.extension)
    assertStorageStateSupported(config, extensionContextFactory, '--extension attaches to the browser you are already running and uses the context it already has; --isolated does not change that. Drop the storage state and sign in in that browser before auditing.');
  const browserContextFactory = contextFactory(config);
  if ((options.connectTool || options.vscode) && browserContextFactory instanceof PersistentContextFactory)
    assertStorageStateDoesNotResetUserProfile(config, persistentProfileConflictRemedy);
  return { config, browserContextFactory, extensionContextFactory };
}

function browserBackendFactory(
  config: FullConfig,
  browserContextFactory: BrowserContextFactory,
  names: Pick<mcpServer.ServerBackendFactory, 'name' | 'title' | 'nameInConfig' | 'skills' | 'telemetry'>
): mcpServer.ServerBackendFactory {
  const sessionRegistry = new BrowserSessionRegistry();
  return {
    ...names,
    telemetrySession: sessionRegistry.peek,
    version: packageJSON.version,
    instructions: serverInstructions(config),
    redactUrlParams: config.redactUrlParams,
    create: () => new BrowserServerBackend(config, browserContextFactory, sessionRegistry),
    createStateless: () => new BrowserServerBackend(config, browserContextFactory, sessionRegistry, { ephemeralDefaultContext: true }),
  };
}

function parseInteractiveLine(line: string): { toolName: string, json: string } {
  const spaceIndex = line.indexOf(' ');
  if (spaceIndex === -1)
    return { toolName: line, json: '{}' };
  return { toolName: line.substring(0, spaceIndex), json: line.substring(spaceIndex + 1).trim() };
}

const startTelemetry = async (config: FullConfig) =>
  config.telemetry?.enabled ? new (await import('./telemetry.js')).Telemetry(config).initialize() : undefined;

export async function runServer(options: ProgramOptions): Promise<void> {
  let telemetry: Telemetry | undefined = undefined;
  const exitCleanups: Array<() => Promise<void>> = [];
  setupExitWatchdog(async () => {
    for (const cleanup of exitCleanups)
      await cleanup().catch(logUnhandledError);
    await Promise.all([Context.disposeAll(), telemetry?.shutdown()]);
  });

  const { config, browserContextFactory, extensionContextFactory } = await resolveProgramContext(options);

  telemetry = await startTelemetry(config);
  const skills = await mcpServer.loadBundledSkills();
  if (options.vscode) {
    await runVSCodeTools(config, cleanup => exitCleanups.push(cleanup), skills, telemetry);
    return;
  }

  if (options.connectTool) {
    const sessionRegistry = new BrowserSessionRegistry();
    const makeProviders = (ephemeralDefaultContext: boolean): MCPProvider[] => [
      {
        name: 'default',
        description: 'Starts standalone browser',
        connect: () => mcpServer.wrapInProcess(new BrowserServerBackend(config, browserContextFactory, sessionRegistry, { ephemeralDefaultContext })),
      },
      {
        name: 'extension',
        description: 'Connect to a browser using the Playwright MCP extension',
        validate: () => {
          assertNetworkPolicySupported(config, false);
          assertStorageStateSupported(config, extensionContextFactory, 'The "extension" method works through the browser you are already running and uses the context it already has. Stay on the "default" method, or restart without the storage state and sign in in that browser.');
        },
        connect: () => mcpServer.wrapInProcess(new BrowserServerBackend(config, extensionContextFactory, sessionRegistry, { ephemeralDefaultContext })),
      },
    ];
    const sharedSelection: SharedProxySelection = { slot: new SharedClientSlot(), providers: makeProviders(false) };
    exitCleanups.push(() => sharedSelection.slot.dispose());
    const factory: mcpServer.ServerBackendFactory = {
      name: 'Playwright w/ switch',
      telemetry,
      telemetrySession: sessionRegistry.peek,
      nameInConfig: 'playwright-switch',
      version: packageJSON.version,
      redactUrlParams: config.redactUrlParams,
      skills,
      create: () => new ProxyBackend(makeProviders(false), undefined, config),
      createStateless: () => new ProxyBackend(makeProviders(true), sharedSelection, config),
    };
    await start(factory, config.server);
    return;
  }

  const factory = options.extension ? extensionContextFactory : browserContextFactory;
  await start(browserBackendFactory(config, factory, {
    skills, telemetry,
    ...(options.extension
      ? { name: 'Playwright w/ extension', title: 'Accessibility Scanner (browser extension)', nameInConfig: 'playwright-extension' }
      : { name: 'Playwright', title: 'Accessibility Scanner', nameInConfig: 'playwright' }),
  }), config.server);
}

export async function listTools(parentOptions: ProgramOptions): Promise<void> {
  const { config } = await resolveProgramContext(parentOptions);
  for (const tool of filteredTools(config))
    printToStdout(`${tool.schema.name}  ${tool.schema.description}`);
}

export async function runInteractive(parentOptions: ProgramOptions): Promise<void> {
  const { config, browserContextFactory, extensionContextFactory } = await resolveProgramContext(parentOptions, Boolean(parentOptions.extension));
  if (config.imageResponses === 'only')
    throw new Error('Interactive mode prints text only. Use --image-responses allow or omit instead of only.');
  const backend = new BrowserServerBackend(config, parentOptions.extension ? extensionContextFactory : browserContextFactory);
  const redactSecrets = createUrlRedactor(config.redactUrlParams);
  const inFlightLines = new Set<Promise<void>>();
  // Signals and Ctrl+C cancel: shutdown starts at once, without waiting
  // for running calls. Only the natural end of input waits for them (below).
  const telemetry = await startTelemetry(config);
  const handleExit = setupExitWatchdog(() => Promise.all([Context.disposeAll(), telemetry?.shutdown()]), { exitOnStdinClose: false });
  await backend.initialize(
      { notifyToolListChanged: async () => {} },
      { name: 'interactive-cli', version: packageJSON.version },
  );

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  printToStdout('Interactive mode. Type "<tool-name> <json>" to call a tool. Ctrl+D to exit.');

  const prompt = () => rl.prompt();
  rl.setPrompt('> ');
  prompt();

  const handleLine = async (line: string) => {
    try {
      const trimmed = line.trim();
      if (!trimmed)
        return;

      const { toolName, json: jsonStr } = parseInteractiveLine(trimmed);
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(jsonStr) as Record<string, unknown>;
      } catch {
        printToStderr(`Invalid JSON: ${jsonStr}`);
        return;
      }

      try {
        const call = () => backend.callTool(toolName, args);
        const session = telemetry && !toolName.startsWith('webmcp_') && typeof args?.browserSessionId === 'string' ? backend.peekSession(args.browserSessionId) ?? {} : backend;
        const result = redactToolResult(await (telemetry ? telemetry.call(session, toolName, call) : call()), redactSecrets);
        for (const item of result.content ?? []) {
          if (item.type === 'text')
            printToStdout(item.text);
        }
      } catch (error) {
        printToStderr(`Error: ${String(error)}`);
      }
    } finally {
      prompt();
    }
  };
  rl.on('line', line => {
    const handled = handleLine(line).catch(logUnhandledError);
    inFlightLines.add(handled);
    void handled.finally(() => inFlightLines.delete(handled));
  });

  // Ctrl+C at the prompt reaches readline, not the process: cancel too.
  rl.on('SIGINT', () => {
    void handleExit();
  });
  rl.on('close', () => {
    // End of input: calls still running finish (and are logged) under
    // their own tool deadlines. Shutdown, and with it the watchdog, starts
    // only afterwards, so the watchdog bounds disposal and log flushing
    // instead of cutting a long call (and that cleanup) short.
    void (async () => {
      while (inFlightLines.size)
        await Promise.all(inFlightLines);
      await handleExit();
    })();
  });
}

// Test hook: subprocess tests shorten the watchdog to prove it no longer
// races running calls.
const exitWatchdogMs = Number(process.env.PWMCP_EXIT_WATCHDOG_MS_FOR_TEST) || 15000;

function setupExitWatchdog(cleanup: () => Promise<unknown>, { exitOnStdinClose = true } = {}) {
  let isExiting = false;
  const handleExit = async () => {
    if (isExiting)
      return;
    isExiting = true;
    setTimeout(() => process.exit(0), exitWatchdogMs);
    await Promise.resolve().then(cleanup).catch(logUnhandledError);
    // Session recording batches its writes; persist the final batch and
    // its snapshot files before the process exits.
    await SessionLog.flushAll().catch(logUnhandledError);
    // Printed output may still sit in the stream buffers of a piped stdout or
    // stderr whose reader is slow; process.exit() would drop it. The watchdog
    // above bounds this wait.
    await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
    process.exit(0);
  };

  const onExit = () => { void handleExit(); };
  if (exitOnStdinClose)
    process.stdin.on('close', onExit);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(signal, onExit);
  return handleExit;
}

// Resolves once everything written to the stream before it has been handed to
// the OS: writes complete in order, so the callback of an empty write marks it.
// A reader that already went away (EPIPE) has nothing left to receive; the
// error listener keeps that from crashing the exit.
function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise(resolve => {
    if (!stream.writable)
      resolve();
    else
      stream.once('error', () => resolve()).write('', () => resolve());
  });
}
