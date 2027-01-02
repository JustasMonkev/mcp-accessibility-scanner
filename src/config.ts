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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContextOptions, LaunchOptions } from 'playwright-core';
import { devices } from 'playwright-core';
import { assertNetworkPolicySupported } from '@/networkPolicy';
import { commaSeparatedList, semicolonSeparatedList, toolNameList, uploadDirectoryList, smartSettleUnsupported } from '@/optionLists';
import { validateAuthToken } from '@/utils/authToken';
import { safeIsoTimestampForFileName, sanitizeForFilePath } from '@/utils/fileUtils';

import type { Config, ToolCapability } from '@root/config';

type StringCLIKey = 'authToken' | 'browser' | 'cdpLaunchCommand' | 'cdpLaunchCwd' | 'cdpEndpoint' | 'config' | 'device'
  | 'executablePath' | 'host' | 'otelDetail' | 'otelScreenshots' | 'outputDir' | 'filePaths' | 'profileDirName'
  | 'proxyBypass' | 'proxyServer' | 'storageState' | 'userAgent' | 'userDataDir' | 'viewportSize';
type ListCLIKey = 'allowedOrigins' | 'allowedUploadDirs' | 'blockedOrigins' | 'caps' | 'allowedTools' | 'blockedTools'
  | 'cdpLaunchArgs' | 'cdpHeader' | 'redactUrlParams';
type BoolCLIKey = 'blockServiceWorkers' | 'cdpIsLocal' | 'closeTabsOnDisconnect' | 'extension' | 'headless' | 'ignoreHttpsErrors'
  | 'isolated' | 'mobile' | 'sandbox' | 'tabGroup' | 'otel' | 'saveSession' | 'saveTrace' | 'smartSettle' | 'snapshotBoxes';
type NumberCLIKey = 'cdpLaunchPort' | 'cdpLaunchStartupTimeout' | 'cdpTimeout' | 'otelMaxScreenshots' | 'otelMaxStorageMb'
  | 'otelMaxTotalStorageMb' | 'otelRetentionDays' | 'port' | 'navigationTimeout' | 'defaultTimeout' | 'timeoutSettle' | 'timeoutIdle';

export type CLIOptions = Partial<Record<StringCLIKey, string>>
  & Partial<Record<ListCLIKey, string[]>>
  & Partial<Record<BoolCLIKey, boolean>>
  & Partial<Record<NumberCLIKey, number>>
  & { imageResponses?: Config['imageResponses'] };

type BrowserUserConfig = NonNullable<Config['browser']>;
type CdpLaunch = NonNullable<BrowserUserConfig['cdpLaunch']>;
type CdpLaunchSource = 'file' | 'env' | 'cli';
type ConfigLayers = { file: Config, env: Config, cli: Config, cdpLaunch: CdpLaunch | undefined };

export type FullConfig = Config & {
  browser: BrowserUserConfig & Required<Pick<BrowserUserConfig, 'browserName' | 'launchOptions' | 'contextOptions'>> & {
    chromiumSandboxDefaulted?: boolean;
  };
  network: NonNullable<Config['network']>;
  saveTrace: boolean;
  closeTabsOnDisconnect: boolean;
  server: NonNullable<Config['server']>;
  timeouts: Required<NonNullable<Config['timeouts']>>;
};

const defaultConfig: FullConfig = {
  browser: {
    browserName: 'chromium',
    cdpIsLocal: false,
    launchOptions: { channel: 'chrome', headless: os.platform() === 'linux' && !process.env.DISPLAY },
    contextOptions: { viewport: null },
  },
  network: {},
  server: {},
  saveTrace: false,
  tabGroup: true,
  closeTabsOnDisconnect: false,
  timeouts: { navigationTimeout: 60000, defaultTimeout: 5000, settle: 500, smartSettle: false, idle: 0 },
};

const maxTimerDelayMs = 2_147_483_647;
const maxPort = 65_535;
const plainBypassEntry = /^\.?[a-z0-9-]+(\.[a-z0-9-]+)*$/i;
const chromiumChannels = new Set(['chrome', 'chrome-beta', 'chrome-canary', 'chrome-dev', 'chromium', 'msedge', 'msedge-beta', 'msedge-canary', 'msedge-dev']);
const cdpLaunchSources: CdpLaunchSource[] = ['file', 'env', 'cli'];
const cdpLaunchSourceNames: Record<CdpLaunchSource, string> = { file: 'the config file', env: 'the environment', cli: 'the CLI' };
const defaultOutputDirs = new WeakMap<FullConfig, string>();
const windowsReservedFileName = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i;
const endsWithDotOrSpace = /[. ]$/;
const envBooleans = new Map<string, boolean>([['true', true], ['1', true], ['false', false], ['0', false]]);

export const resolveConfig = (config: Config): Promise<FullConfig> =>
  validateResolvedConfig(mergeConfig(defaultConfig, config));

export async function resolveCLIConfig(cliOptions: CLIOptions): Promise<FullConfig> {
  const envOptions = cliOptionsFromEnv();
  const configInFile = await loadConfig(cliOptions.config ?? envOptions.config);
  const device = cliOptions.device || envOptions.device;
  if (device && !Object.hasOwn(devices, device))
    throw new Error(`Unknown device "${device}"`);
  const envOverrides = configFromCLIOptions(cliOptions.device ? { ...envOptions, device: undefined } : envOptions, true);
  const noTabGroup = envToBoolean(process.env.PLAYWRIGHT_MCP_NO_TAB_GROUP);
  if (noTabGroup !== undefined)
    envOverrides.tabGroup = !noTabGroup;
  const cdpLaunch = mergeCdpLaunchLayers({ file: configInFile.browser?.cdpLaunch, env: cdpLaunchFromCLI(envOptions), cli: cdpLaunchFromCLI(cliOptions) });
  const layers: ConfigLayers = { file: configInFile, env: envOverrides, cli: configFromCLIOptions(cliOptions), cdpLaunch };
  const resolved = applyMobileConfig(mergeConfigLayers(layers), layers, envOptions, cliOptions);
  const { cdpEndpoint, isolated, launchOptions } = resolved.browser;
  if (device && !isolated && (cdpEndpoint || cdpLaunch))
    throw new Error('Device emulation is not supported with cdpEndpoint or cdpLaunch when reusing a browser context. Add --isolated to create a fresh context.');
  // Replacing a server replaces its credentials and bypass list as a unit.
  const bypass = cliOptions.proxyBypass ?? (cliOptions.proxyServer ? undefined : envOptions.proxyBypass);
  if (bypass && !launchOptions.proxy?.server)
    throw new Error('--proxy-bypass requires a proxy server. Set --proxy-server, PLAYWRIGHT_MCP_PROXY_SERVER or browser.launchOptions.proxy.server.');
  if (bypass !== undefined && launchOptions.proxy)
    launchOptions.proxy = { ...launchOptions.proxy, bypass };
  return validateResolvedConfig(resolved);
}

async function validateResolvedConfig(config: FullConfig): Promise<FullConfig> {
  const { telemetry, browser, server, timeouts } = config;
  if (!['chromium', 'firefox', 'webkit'].includes(browser.browserName))
    throw new Error(`Unknown browser ${JSON.stringify(browser.browserName)}. Set browserName to chromium, firefox or webkit. --browser also accepts Chromium channels: ${[...chromiumChannels].join(', ')}.`);
  assertNetworkPolicySupported(config);
  const checks: [unknown, string][] = [
    [browser.cdpEndpoint && browser.cdpLaunch, 'CDP launch is not supported with cdpEndpoint.'],
    [typeof browser.cdpIsLocal !== 'boolean', `browser.cdpIsLocal must be a boolean; got ${JSON.stringify(browser.cdpIsLocal)}.`],
    [browser.cdpIsLocal === true && !browser.cdpEndpoint && !browser.cdpLaunch, 'browser.cdpIsLocal (--cdp-is-local) requires cdpEndpoint or cdpLaunch.'],
    [browser.cdpLaunch && (typeof browser.cdpLaunch.command !== 'string' || !browser.cdpLaunch.command.trim()), 'browser.cdpLaunch.command must be a non-blank string.'],
    [config.imageResponses !== undefined && !['allow', 'omit', 'auto', 'only'].includes(config.imageResponses), 'imageResponses (--image-responses) must be allow, omit, auto or only.'],
    [telemetry?.enabled !== undefined && typeof telemetry.enabled !== 'boolean', 'telemetry.enabled must be a boolean.'],
    [telemetry?.detail !== undefined && !['standard', 'detailed'].includes(telemetry.detail), 'telemetry.detail must be standard or detailed.'],
    [telemetry?.screenshots !== undefined && !['off', 'failures', 'audits', 'all'].includes(telemetry.screenshots), 'telemetry.screenshots must be off, failures, audits or all.'],
    [config.filePaths !== undefined && config.filePaths !== 'relative' && config.filePaths !== 'absolute', 'filePaths must be "relative" or "absolute".'],
    [!Number.isInteger(timeouts.idle) || timeouts.idle < 0 || timeouts.idle > maxTimerDelayMs, `timeouts.idle must be an integer from 0 to ${maxTimerDelayMs} milliseconds. Use 0 to disable idle shutdown.`],
    [config.outputDir !== undefined && (typeof config.outputDir !== 'string' || !config.outputDir.trim()), 'outputDir must be a non-blank string: provide a directory path, or omit the option to use a temp directory.'],
    [browser.profileDirName !== undefined && (typeof browser.profileDirName !== 'string' || !/^(?:Default|Profile \d+)$/.test(browser.profileDirName)), `Invalid browser profile directory name ${JSON.stringify(browser.profileDirName)}: must be a Chrome profile directory name such as "Default" or "Profile 1" (see "Profile Path" at chrome://version).`],
    [typeof timeouts.smartSettle !== 'boolean', `timeouts.smartSettle must be a boolean; got ${JSON.stringify(timeouts.smartSettle)}.`],
    [timeouts.smartSettle && (browser.cdpEndpoint || browser.cdpLaunch || browser.remoteEndpoint), smartSettleUnsupported],
    [typeof config.closeTabsOnDisconnect !== 'boolean', `closeTabsOnDisconnect must be a boolean; got ${JSON.stringify(config.closeTabsOnDisconnect)}.`],
  ];
  if (config.redactUrlParams !== undefined) {
    if (!Array.isArray(config.redactUrlParams) || config.redactUrlParams.some(name => typeof name !== 'string' || !name.trim()))
      throw new Error('redactUrlParams must be an array of non-blank parameter names. Use [] to disable URL parameter redaction.');
    config.redactUrlParams = config.redactUrlParams.map(name => name.trim());
  }
  for (const [failed, message] of checks) {
    if (failed)
      throw new Error(message);
  }
  if (telemetry) {
    for (const key of ['maxScreenshots', 'maxStorageMb', 'maxTotalStorageMb', 'retentionDays'] as const)
      validateIntegerSetting(`telemetry.${key}`, telemetry[key], 1, maxTimerDelayMs);
  }
  if (config.allowedTools !== undefined || config.blockedTools !== undefined)
    (await import('@/tools')).validateToolPolicy(config);
  validateAuthToken(server.authToken);
  applyProxyToClientCertificates(config);
  const numericChecks: [string, string, unknown, number, number, string?][] = [
    ['browser.cdpTimeout', 'cdp-timeout', browser.cdpTimeout, 0, maxTimerDelayMs, ' Use 0 to disable the CDP connect timeout.'],
    ['browser.cdpLaunch.startupTimeoutMs', 'cdp-launch-startup-timeout', browser.cdpLaunch?.startupTimeoutMs, 1, maxTimerDelayMs],
    ['browser.cdpLaunch.port', 'cdp-launch-port', browser.cdpLaunch?.port, 1, maxPort],
    ['server.port', 'port', server.port, 0, maxPort],
    ['timeouts.navigationTimeout', 'navigation-timeout', timeouts.navigationTimeout, 0, maxTimerDelayMs],
    ['timeouts.defaultTimeout', 'default-timeout', timeouts.defaultTimeout, 0, maxTimerDelayMs],
    ['timeouts.settle', 'timeout-settle', timeouts.settle, 0, maxTimerDelayMs],
  ];
  for (const [field, flag, value, min, max, hint] of numericChecks)
    validateIntegerSetting(`${field} (--${flag}, PLAYWRIGHT_MCP_${flag.toUpperCase().replaceAll('-', '_')})`, value, min, max, hint);
  if (browser.allowedUploadDirs !== undefined) {
    if (!Array.isArray(browser.allowedUploadDirs))
      throw new Error('allowedUploadDirs must be an array of directory paths. Use [] to deny all uploads.');
    if (browser.allowedUploadDirs.some(dir => typeof dir !== 'string' || !dir.trim()))
      throw new Error('allowedUploadDirs must not contain blank directory entries. Use [] to deny all uploads.');
    browser.allowedUploadDirs = await Promise.all(browser.allowedUploadDirs.map(dir => fs.promises.realpath(dir)));
  }
  if (browser.browserName === 'chromium' && !browser.remoteEndpoint && browser.launchOptions.chromiumSandbox === undefined) {
    const { channel, executablePath } = browser.launchOptions;
    browser.launchOptions.chromiumSandbox = !(os.platform() === 'linux' && executablePath === undefined && (channel === undefined || channel === 'chromium' || channel === 'chrome-for-testing'));
    browser.chromiumSandboxDefaulted = true;
  }
  return config;
}

function applyProxyToClientCertificates(config: FullConfig): void {
  const { contextOptions, launchOptions } = config.browser;
  const proxy = contextOptions.clientCertificates?.length ? (contextOptions.proxy ?? launchOptions.proxy) : undefined;
  if (!proxy)
    return;
  const unsupported = proxy.bypass?.split(',').map(entry => entry.trim()).filter(entry => entry && !plainBypassEntry.test(entry));
  if (unsupported?.length)
    throw new Error(`clientCertificates supports only host and domain entries in proxy.bypass, such as "example.com" or ".example.com"; unsupported: ${unsupported.map(entry => JSON.stringify(entry)).join(', ')}. Wildcards, ports, IP ranges and <local> are not applied by Playwright's certificate interceptor. No browser was started.`);
  contextOptions.proxy = proxy.bypass ? { ...proxy, bypass: proxy.bypass.toLowerCase() } : proxy;
}

function validateIntegerSetting(name: string, value: unknown, min: number, max: number, hint = ''): void {
  if (value === undefined)
    return;
  if (value === null)
    throw new Error(`${name} must be an integer from ${min} to ${max}; got null. Omit the setting to use its default.`);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer from ${min} to ${max}; got ${typeof value === 'number' ? String(value) : JSON.stringify(value)}.${hint}`);
}

function mergeConfigLayers(layers: ConfigLayers, mobile?: { override: Config, source: 'env' | 'cli' }): FullConfig {
  let result = mergeConfig(defaultConfig, layers.file);
  for (const source of ['env', 'cli'] as const) {
    if (mobile?.source === source)
      result = mergeConfig(result, mobile.override);
    result = mergeConfig(result, layers[source]);
  }
  if (layers.cdpLaunch)
    result.browser.cdpLaunch = layers.cdpLaunch;
  else
    delete result.browser.cdpLaunch;
  return result;
}

function mergeCdpLaunchLayers(layers: Record<CdpLaunchSource, Partial<CdpLaunch> | undefined>): CdpLaunch | undefined {
  let app: { source: CdpLaunchSource, command: string, layer: Partial<CdpLaunch> } | undefined;
  for (const source of cdpLaunchSources) {
    if (layers[source]?.command !== undefined)
      app = { source, command: layers[source].command, layer: layers[source] };
  }
  if (!app) {
    const orphaned = cdpLaunchSources.filter(source => layers[source]);
    if (!orphaned.length)
      return undefined;
    const fields = [...new Set(orphaned.flatMap(source => Object.keys(layers[source] ?? {})))];
    throw new Error(`browser.cdpLaunch in ${orphaned.map(source => cdpLaunchSourceNames[source]).join(' and ')} needs a command${fields.length ? ` (found ${fields.join(', ')})` : ''}: set browser.cdpLaunch.command, --cdp-launch-command or PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND, or remove the CDP launch settings.`);
  }
  const merged: CdpLaunch = { command: app.command, ...pickDefined({ args: app.layer.args, cwd: app.layer.cwd, env: app.layer.env }) };
  for (const source of cdpLaunchSources) {
    const layer = layers[source];
    if (!layer)
      continue;
    const orphaned = layer.command === undefined ? (['args', 'cwd', 'env'] as const).filter(field => layer[field] !== undefined) : [];
    if (orphaned.length)
      throw new Error(`browser.cdpLaunch ${orphaned.join(', ')} from ${cdpLaunchSourceNames[source]} would be ignored: they apply only with the command from the same layer, and ${cdpLaunchSourceNames[app.source]} sets the command. Set the command alongside them, or remove them.`);
    if (layer.port !== undefined)
      merged.port = layer.port;
    if (layer.startupTimeoutMs !== undefined)
      merged.startupTimeoutMs = layer.startupTimeoutMs;
  }
  return merged;
}

function applyMobileConfig(resolved: FullConfig, layers: ConfigLayers, env: CLIOptions, cli: CLIOptions): FullConfig {
  if (!(cli.mobile ?? env.mobile))
    return resolved;
  const conflicts: [unknown, string][] = [
    [cli.device || env.device, 'Cannot use --mobile together with --device, pick one.'],
    [cli.extension, 'Mobile emulation is not supported with --extension.'],
    [resolved.browser.browserName === 'firefox', '--mobile is not supported with the Firefox browser.'],
    [resolved.browser.cdpEndpoint, 'Mobile emulation is not supported with cdpEndpoint.'],
    [resolved.browser.remoteEndpoint, 'Mobile emulation is not supported with remoteEndpoint.'],
    [resolved.browser.cdpLaunch, 'Mobile emulation is not supported with --cdp-launch-command.'],
  ];
  for (const [condition, message] of conflicts) {
    if (condition)
      throw new Error(message);
  }
  const device = resolved.browser.browserName === 'webkit' ? 'iPhone 17' : 'Pixel 10';
  return mergeConfigLayers(layers, { override: { browser: { contextOptions: devices[device] } }, source: cli.mobile ? 'cli' : 'env' });
}

function cdpLaunchFromCLI(options: CLIOptions): Partial<CdpLaunch> | undefined {
  const launch = pickDefined<Partial<CdpLaunch>>({
    command: options.cdpLaunchCommand || undefined, args: options.cdpLaunchArgs, cwd: options.cdpLaunchCwd, port: options.cdpLaunchPort, startupTimeoutMs: options.cdpLaunchStartupTimeout,
  });
  return Object.keys(launch).length ? launch : undefined;
}

function configFromCLIOptions(options: CLIOptions, sandboxTrueIsExplicit = false): Config {
  const channel = options.browser && chromiumChannels.has(options.browser) ? options.browser : undefined;
  const browserName = channel ? 'chromium' : options.browser as BrowserUserConfig['browserName'];
  const launchOptions: LaunchOptions = {
    channel, executablePath: options.executablePath, headless: options.headless,
  };
  if (options.sandbox === false || (sandboxTrueIsExplicit && options.sandbox === true))
    launchOptions.chromiumSandbox = options.sandbox;
  if (options.proxyServer)
    launchOptions.proxy = proxySettingsFromString(options.proxyServer);
  let viewport: { width: number, height: number } | undefined;
  if (options.viewportSize !== undefined) {
    const dimensions = options.viewportSize.split(',').map(Number);
    if (dimensions.length !== 2 || dimensions.some(size => !Number.isSafeInteger(size) || size <= 0))
      throw new Error('Invalid viewport size format: use "width,height", for example --viewport-size="800,600"');
    viewport = { width: dimensions[0], height: dimensions[1] };
  }
  return {
    browser: {
      browserName,
      isolated: options.isolated, userDataDir: options.userDataDir, profileDirName: options.profileDirName, allowedUploadDirs: options.allowedUploadDirs,
      launchOptions, cdpEndpoint: options.cdpEndpoint, cdpHeaders: parseCdpHeaders(options.cdpHeader), cdpIsLocal: options.cdpIsLocal, cdpTimeout: options.cdpTimeout,
      contextOptions: {
        ...(options.device ? devices[options.device] : undefined),
        ...pickDefined<BrowserContextOptions>({
          storageState: options.storageState || undefined, userAgent: options.userAgent || undefined, viewport,
          ignoreHTTPSErrors: options.ignoreHttpsErrors,
          ...(options.blockServiceWorkers !== undefined && { serviceWorkers: options.blockServiceWorkers ? 'block' : 'allow' }),
        }),
      },
    },
    server: { port: options.port, host: options.host, authToken: options.authToken },
    capabilities: options.caps as ToolCapability[],
    allowedTools: options.allowedTools, blockedTools: options.blockedTools, redactUrlParams: options.redactUrlParams,
    network: { allowedOrigins: options.allowedOrigins, blockedOrigins: options.blockedOrigins },
    tabGroup: options.tabGroup === false ? false : undefined,
    closeTabsOnDisconnect: options.closeTabsOnDisconnect, saveSession: options.saveSession, saveTrace: options.saveTrace,
    snapshot: options.snapshotBoxes !== undefined ? { boxes: options.snapshotBoxes } : undefined,
    telemetry: {
      enabled: options.otel, detail: options.otelDetail, screenshots: options.otelScreenshots, maxScreenshots: options.otelMaxScreenshots,
      maxStorageMb: options.otelMaxStorageMb, maxTotalStorageMb: options.otelMaxTotalStorageMb, retentionDays: options.otelRetentionDays,
    } as Config['telemetry'],
    outputDir: options.outputDir, filePaths: options.filePaths as Config['filePaths'], imageResponses: options.imageResponses,
    timeouts: { navigationTimeout: options.navigationTimeout, defaultTimeout: options.defaultTimeout, settle: options.timeoutSettle, smartSettle: options.smartSettle, idle: options.timeoutIdle },
  };
}

const envToNumber = (value: string | undefined): number | undefined => value?.trim() ? +value : undefined;
const envToString = (value: string | undefined): string | undefined => value ? value.trim() : undefined;
const envToBoolean = (value: string | undefined): boolean | undefined => value !== undefined ? envBooleans.get(value) : undefined;

const envParserGroups: [readonly (keyof CLIOptions)[], (value: string | undefined) => unknown][] = [
  [['browser', 'cdpLaunchCwd', 'cdpEndpoint', 'config', 'device', 'executablePath', 'host',
    'imageResponses', 'otelDetail', 'otelScreenshots', 'outputDir', 'filePaths', 'proxyBypass', 'proxyServer', 'storageState',
    'userAgent', 'userDataDir', 'viewportSize'], envToString],
  [['blockServiceWorkers', 'cdpIsLocal', 'closeTabsOnDisconnect', 'headless', 'ignoreHttpsErrors', 'isolated', 'mobile',
    'sandbox', 'otel', 'saveTrace', 'smartSettle', 'snapshotBoxes'], envToBoolean],
  [['cdpLaunchPort', 'cdpLaunchStartupTimeout', 'cdpTimeout', 'otelMaxScreenshots', 'otelMaxStorageMb',
    'otelMaxTotalStorageMb', 'otelRetentionDays', 'port', 'navigationTimeout', 'defaultTimeout', 'timeoutSettle', 'timeoutIdle'], envToNumber],
  [['allowedOrigins', 'blockedOrigins'], semicolonSeparatedList],
  [['caps', 'cdpLaunchArgs'], commaSeparatedList],
  [['allowedTools', 'blockedTools', 'redactUrlParams'], toolNameList],
];

function cliOptionsFromEnv(): CLIOptions {
  const cdpHeaders = process.env.PLAYWRIGHT_MCP_CDP_HEADERS?.split('\n').map(line => line.trim()).filter(Boolean);
  const launchCommand = process.env.PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND;
  const options: CLIOptions = {
    allowedUploadDirs: uploadDirectoryList(process.env.PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS),
    authToken: process.env.PLAYWRIGHT_MCP_AUTH_TOKEN,
    // Keep whitespace-only input for validation if this layer wins.
    cdpLaunchCommand: envToString(launchCommand) || launchCommand,
    cdpHeader: cdpHeaders?.length ? cdpHeaders : undefined,
    profileDirName: envToString(process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME) || undefined,
  };
  for (const [keys, parse] of envParserGroups) {
    for (const key of keys)
      (options as Record<string, unknown>)[key] = parse(process.env['PLAYWRIGHT_MCP_' + key.replace(/[A-Z]/g, char => '_' + char).toUpperCase()]);
  }
  return options;
}

async function loadConfig(configFile: string | undefined): Promise<Config> {
  if (!configFile)
    return {};
  try {
    const config: Config = JSON.parse(await fs.promises.readFile(configFile, 'utf8'));
    const configDir = path.dirname(path.resolve(configFile));
    const resolvePath = (value: string) => typeof value === 'string' && value.trim() && !path.isAbsolute(value) ? path.resolve(configDir, value) : value;
    const resolveFields = <T extends object>(obj: T | undefined, ...keys: (keyof T)[]) => {
      for (const key of obj ? keys : []) {
        if (typeof obj?.[key] === 'string')
          obj[key] = resolvePath(obj[key]) as T[keyof T];
      }
    };
    resolveFields(config, 'outputDir');
    const { browser } = config;
    if (browser) {
      if (Array.isArray(browser.allowedUploadDirs))
        browser.allowedUploadDirs = browser.allowedUploadDirs.map(resolvePath);
      resolveFields(browser, 'userDataDir');
      resolveFields(browser.cdpLaunch, 'cwd');
      resolveFields(browser.launchOptions, 'executablePath', 'downloadsPath', 'tracesDir', 'artifactsDir');
      resolveFields(browser.contextOptions, 'storageState');
      resolveFields(browser.contextOptions?.recordHar, 'path');
      resolveFields(browser.contextOptions?.recordVideo, 'dir');
      for (const cert of browser.contextOptions?.clientCertificates ?? [])
        resolveFields(cert, 'certPath', 'keyPath', 'pfxPath');
    }
    return config;
  } catch (error) {
    throw new Error(`Failed to load config file: ${configFile}, ${error}`, { cause: error });
  }
}

export function resolveOutputDir(config: FullConfig): string {
  if (config.outputDir)
    return config.outputDir;
  let outputDir = defaultOutputDirs.get(config);
  if (!outputDir)
    defaultOutputDirs.set(config, outputDir = path.join(os.tmpdir(), 'playwright-mcp-output', safeIsoTimestampForFileName()));
  return outputDir;
}

export async function outputFile(config: FullConfig, name: string, exclusive = false): Promise<string> {
  const fileName = name.trim() ? sanitizeForFilePath(name) : '';
  if (!fileName || fileName === '.' || fileName === '..' || endsWithDotOrSpace.test(name) || endsWithDotOrSpace.test(fileName) || windowsReservedFileName.test(fileName))
    throw new Error(`Invalid output filename "${name}": use a portable, non-reserved file name.`);
  const outputDir = resolveOutputDir(config);
  await fs.promises.mkdir(outputDir, { recursive: true });
  const filePath = path.join(outputDir, fileName);
  if (!exclusive)
    return filePath;
  try {
    await (await fs.promises.open(filePath, 'wx')).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error(`Output file already exists: ${filePath}. Choose a different filename.`, { cause: error });
    throw error;
  }
  return filePath;
}

const pickDefined = <T extends object>(obj: T | undefined): Partial<T> =>
  Object.fromEntries(Object.entries(obj ?? {}).filter(([, value]) => value !== undefined)) as Partial<T>;

function mergeConfig(base: FullConfig, overrides: Config): FullConfig {
  if (overrides.telemetry !== undefined && (!overrides.telemetry || typeof overrides.telemetry !== 'object' || Array.isArray(overrides.telemetry)))
    throw new Error('telemetry must be an object.');
  const browser: FullConfig['browser'] = {
    ...pickDefined(base.browser), ...pickDefined(overrides.browser),
    browserName: overrides.browser?.browserName === undefined ? base.browser.browserName : overrides.browser.browserName,
    isolated: overrides.browser?.isolated ?? base.browser.isolated ?? false,
    launchOptions: { ...pickDefined(base.browser.launchOptions), ...pickDefined(overrides.browser?.launchOptions), assistantMode: true } as LaunchOptions,
    contextOptions: { ...pickDefined(base.browser.contextOptions), ...pickDefined(overrides.browser?.contextOptions) },
  };
  if (browser.browserName !== 'chromium')
    delete browser.launchOptions.channel;
  return {
    ...pickDefined(base), ...pickDefined(overrides), browser,
    telemetry: { ...base.telemetry, ...pickDefined(overrides.telemetry) },
    network: { ...pickDefined(base.network), ...pickDefined(overrides.network) },
    server: { ...pickDefined(base.server), ...pickDefined(overrides.server) },
    timeouts: { ...base.timeouts, ...pickDefined(overrides.timeouts) },
  } as FullConfig;
}

/** @public */
export function parseCdpHeaders(entries: string[] | undefined): Record<string, string> | undefined {
  if (!entries?.length)
    return undefined;
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf(':');
    if (separator === -1)
      throw new Error(`Invalid CDP header "${entry}", expected "Name: Value" format.`);
    const name = entry.slice(0, separator).trim();
    if (!name)
      throw new Error(`Invalid CDP header "${entry}", header name is empty.`);
    headers[name] = entry.slice(separator + 1).trim();
  }
  return headers;
}

function proxySettingsFromString(proxy: string): NonNullable<LaunchOptions['proxy']> {
  const trimmed = proxy.trim();
  const url = URL.parse(/^\w+:\/\//.test(trimmed) ? trimmed : 'http://' + trimmed);
  if (!url || (!url.username && !url.password))
    return { server: proxy };
  const decode = (value: string) => value.replace(/(?:%[0-9a-fA-F]{2})+/g, escapes => {
    try { return decodeURIComponent(escapes); } catch { return escapes; }
  });
  return { server: url.protocol + '//' + url.host, username: decode(url.username), password: decode(url.password) };
}
