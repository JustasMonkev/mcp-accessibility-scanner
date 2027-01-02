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

import * as mcpServer from '@/mcp/server';
import { start } from '@/mcp/start';
import { resolveCLIConfig } from '@/config';
import { packageJSON } from '@/utils/package';
import { Context } from '@/browser/context';
import { assertStorageStateDoesNotResetUserProfile, assertStorageStateSupported, contextFactory, PersistentContextFactory, persistentProfileConflictRemedy } from '@/browser/browserContextFactory';
import { SharedClientSlot } from '@/mcp/sharedClientSlot';
import { BrowserServerBackend } from '@/browserServerBackend';
import { SessionLog } from '@/browser/sessionLog';
import { BrowserSessionRegistry } from '@/browser/browserSessions';
import { assertNetworkPolicySupported } from '@/networkPolicy';
import { ExtensionContextFactory } from '@/extension/extensionContextFactory';
import { parseExtensionProtocolVersion } from '@/extension/protocol';
import { filteredTools, serverInstructions } from '@/tools';
import { logUnhandledError } from '@/utils/log';
import { createUrlRedactor, redactToolResult } from '@/utils/url/urlRedaction';
import { printToStderr, printToStdout, terminalSafeText } from '@/utils/terminal';

import type { MCPProvider, SharedProxySelection } from '@/mcp/proxyBackend';
import type { CLIOptions, FullConfig } from '@/config';

export type ProgramOptions = CLIOptions & { connectTool?: boolean; vscode?: boolean };

const defaultProvider = { name: 'default', description: 'Starts standalone browser' };
const extensionProvider = { name: 'extension', description: 'Connect to a browser using the Playwright MCP extension' };

async function resolveProgramContext(options: ProgramOptions, interactive = false) {
  if (!interactive && options.vscode && options.extension)
    throw new Error('--extension cannot be combined with --vscode. Choose one browser provider.');
  const config = await resolveCLIConfig(options);
  const canSwitchProviders = !interactive && options.connectTool && !options.vscode;
  if (options.extension && !canSwitchProviders && config.browser.cdpIsLocal)
    throw new Error('--extension cannot be combined with --cdp-is-local.');
  assertNetworkPolicySupported(config, !options.extension);
  const reachable = options.extension || canSwitchProviders;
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
    userDataDir: config.browser.userDataDir, executablePath: config.browser.launchOptions.executablePath,
    profileDirName: config.browser.profileDirName, tabGroup: config.tabGroup,
    closeTabsOnDisconnect: config.closeTabsOnDisconnect, protocolVersion: extensionProtocolVersion,
  });
  if (options.extension)
    assertStorageStateSupported(config, extensionContextFactory, '--extension attaches to the browser you are already running and uses the context it already has; --isolated does not change that. Drop the storage state and sign in in that browser before auditing.');
  const browserContextFactory = contextFactory(config);
  if ((options.connectTool || options.vscode) && browserContextFactory instanceof PersistentContextFactory)
    assertStorageStateDoesNotResetUserProfile(config, persistentProfileConflictRemedy);
  return { config, browserContextFactory, extensionContextFactory };
}

const startTelemetry = async (config: FullConfig) =>
  config.telemetry?.enabled ? new (await import('@/telemetry')).Telemetry(config).initialize() : undefined;

export async function runServer(options: ProgramOptions): Promise<void> {
  const exitCleanups: Array<() => Promise<void>> = [];
  setupExitWatchdog(exitCleanups);
  const { config, browserContextFactory, extensionContextFactory } = await resolveProgramContext(options);
  const telemetry = await startTelemetry(config);
  if (telemetry)
    exitCleanups.push(() => telemetry.shutdown());
  const skills = await mcpServer.loadBundledSkills();
  if (!skills)
    printToStderr('Starting without the bundled skills, because the skills folder next to lib is missing.');
  if (options.vscode) {
    const { runVSCodeTools } = await import('@/vscode/host');
    return await runVSCodeTools(config, cleanup => exitCleanups.push(cleanup), skills, telemetry);
  }

  const sessionRegistry = new BrowserSessionRegistry();
  const baseFactory = { telemetry, skills, telemetrySession: sessionRegistry.peek, version: packageJSON.version, redactUrlParams: config.redactUrlParams };
  if (options.connectTool) {
    const { ProxyBackend } = await import('@/mcp/proxyBackend');
    const makeProviders = (ephemeralDefaultContext: boolean): MCPProvider[] => {
      const connect = (contextFactory: typeof browserContextFactory | typeof extensionContextFactory) =>
        () => mcpServer.wrapInProcess(new BrowserServerBackend(config, contextFactory, sessionRegistry, { ephemeralDefaultContext }));
      return [
        { ...defaultProvider, connect: connect(browserContextFactory) },
        {
          ...extensionProvider,
          validate: () => {
            assertNetworkPolicySupported(config, false);
            assertStorageStateSupported(config, extensionContextFactory, 'The "extension" method works through the browser you are already running and uses the context it already has. Stay on the "default" method, or restart without the storage state and sign in in that browser.');
          },
          connect: connect(extensionContextFactory),
        },
      ];
    };
    const sharedSelection: SharedProxySelection = { slot: new SharedClientSlot(), providers: makeProviders(false) };
    exitCleanups.push(() => sharedSelection.slot.dispose());
    return await start({
      ...baseFactory, name: 'Playwright w/ switch', nameInConfig: 'playwright-switch',
      create: () => new ProxyBackend(makeProviders(false), undefined, config),
      createStateless: () => new ProxyBackend(makeProviders(true), sharedSelection, config),
    }, config.server);
  }

  const factory = options.extension ? extensionContextFactory : browserContextFactory;
  await start({
    ...baseFactory, instructions: serverInstructions(config),
    ...(options.extension
      ? { name: 'Playwright w/ extension', title: 'Accessibility Scanner (browser extension)', nameInConfig: 'playwright-extension' }
      : { name: 'Playwright', title: 'Accessibility Scanner', nameInConfig: 'playwright' }),
    create: () => new BrowserServerBackend(config, factory, sessionRegistry),
    createStateless: () => new BrowserServerBackend(config, factory, sessionRegistry, { ephemeralDefaultContext: true }),
  }, config.server);
}

export async function listTools(parentOptions: ProgramOptions): Promise<void> {
  const { config } = await resolveProgramContext(parentOptions);
  for (const tool of filteredTools(config))
    printToStdout(`${tool.schema.name}  ${tool.schema.description}`);
  let switchTool: mcpServer.Tool | undefined;
  if (parentOptions.vscode)
    switchTool = (await import('@/vscode/host')).contextSwitchTool;
  else if (parentOptions.connectTool)
    switchTool = (await import('@/mcp/proxyBackend')).contextSwitchTool([defaultProvider, extensionProvider]);
  if (switchTool && !mcpServer.isToolBlocked(config, switchTool.name))
    printToStdout(`${switchTool.name}  ${switchTool.description}`);
}

export async function runInteractive(parentOptions: ProgramOptions): Promise<void> {
  const { config, browserContextFactory, extensionContextFactory } = await resolveProgramContext(parentOptions, true);
  if (config.imageResponses === 'only')
    throw new Error('Interactive mode prints text only. Use --image-responses allow or omit instead of only.');
  const backend = new BrowserServerBackend(config, parentOptions.extension ? extensionContextFactory : browserContextFactory);
  const redactSecrets = createUrlRedactor(config.redactUrlParams);
  const inFlightLines = new Set<Promise<void>>();
  const exitCleanups: Array<() => Promise<unknown>> = [];
  const handleExit = setupExitWatchdog(exitCleanups, { exitOnStdinClose: false });
  const telemetry = await startTelemetry(config);
  if (telemetry)
    exitCleanups.push(() => telemetry.shutdown());
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'interactive-cli', version: packageJSON.version });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  printToStdout('Interactive mode. Type "<tool-name> <json>" to call a tool. Ctrl+D to exit.');
  rl.setPrompt('> ');
  rl.prompt();

  const handleLine = async (line: string) => {
    try {
      const trimmed = line.trim();
      if (!trimmed)
        return;
      const spaceIndex = trimmed.indexOf(' ');
      const toolName = spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
      const jsonStr = spaceIndex === -1 ? '{}' : trimmed.slice(spaceIndex + 1).trim();
      let args: Record<string, unknown>;
      try { args = JSON.parse(jsonStr) as Record<string, unknown>; } catch { return printToStderr(terminalSafeText(`Invalid JSON: ${jsonStr}`)); }
      if (!args || typeof args !== 'object' || Array.isArray(args))
        return printToStderr('Invalid arguments: expected a JSON object.');
      try {
        const call = () => backend.callTool(toolName, args);
        const session = telemetry && !toolName.startsWith('webmcp_') && typeof args.browserSessionId === 'string' ? backend.peekSession(args.browserSessionId) ?? {} : backend;
        const result = redactToolResult(await (telemetry ? telemetry.call(session, toolName, call) : call()), redactSecrets);
        for (const item of result.content ?? []) {
          if (item.type === 'text')
            printToStdout(terminalSafeText(item.text));
        }
      } catch (error) {
        printToStderr(terminalSafeText(`Error: ${String(error)}`));
      }
    } finally {
      rl.prompt();
    }
  };
  rl.on('line', line => {
    const handled = handleLine(line).catch(logUnhandledError);
    inFlightLines.add(handled);
    void handled.finally(() => inFlightLines.delete(handled));
  }).on('SIGINT', () => { void handleExit(); }).on('close', () => {
    void (async () => {
      while (inFlightLines.size)
        await Promise.all(inFlightLines);
      await handleExit();
    })();
  });
}

const exitWatchdogMs = Number(process.env.PWMCP_EXIT_WATCHDOG_MS_FOR_TEST) || 15000;

function setupExitWatchdog(cleanups: Array<() => Promise<unknown>>, { exitOnStdinClose = true } = {}) {
  let isExiting = false;
  const brokenStreams = new WeakSet<NodeJS.WriteStream>();
  for (const stream of [process.stdout, process.stderr])
    stream.on('error', () => { brokenStreams.add(stream); });
  // end(), not an empty write: Bun calls an empty write back at once, before earlier output has drained.
  const flushed = (stream: NodeJS.WriteStream) => new Promise<void>(resolve => {
    if (brokenStreams.has(stream) || !stream.writable || stream.writableEnded || stream.destroyed || stream.errored)
      return resolve();
    stream.once('error', () => resolve());
    stream.once('close', () => resolve());
    stream.end(() => resolve());
  });
  const handleExit = async () => {
    if (isExiting)
      return;
    isExiting = true;
    setTimeout(() => process.exit(0), exitWatchdogMs);
    process.stdin.pause();
    const disposing = Context.disposeAll().catch(logUnhandledError);
    await Promise.all(cleanups.map(cleanup => cleanup().catch(logUnhandledError)));
    await disposing;
    await SessionLog.flushAll().catch(logUnhandledError);
    await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
    process.exit(0);
  };
  const onExit = () => { void handleExit(); };
  if (exitOnStdinClose)
    process.stdin.on('close', onExit);
  (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).forEach(signal => process.on(signal, onExit));
  return handleExit;
}
