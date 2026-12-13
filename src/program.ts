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

import { program, Option } from 'commander';
import { commaSeparatedList, semicolonSeparatedList, toolNameList, uploadDirectoryList } from './optionLists.js';
import { packageJSON } from './utils/package.js';

import type { ProgramOptions } from './programRuntime.js';

// Strict number parsing for numeric options: parseInt accepted "30s" as 30 and
// "1.5" as 1, and a blank value became NaN either way. Config resolution
// rejects anything that is not an in-range integer.
function cliNumber(value: string): number {
  return value.trim() ? Number(value) : NaN;
}

function appendCdpHeader(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function configureBaseProgram() {
  program
      .version('Version ' + packageJSON.version)
      .name(packageJSON.name)
      .option('--allowed-origins <origins>', 'semicolon-separated host patterns to allow for locally launched Chromium HTTP(S) requests and page WebSockets. Worker sockets are not filtered. Default is to allow all.', semicolonSeparatedList)
      .option('--allowed-upload-dirs <dirs>', 'semicolon-separated list of directories that browser_file_upload and browser_drop may read files from. An empty list denies all file uploads and drops.', uploadDirectoryList)
      .option('--blocked-origins <origins>', 'semicolon-separated host patterns to block for locally launched Chromium HTTP(S) requests and page WebSockets. Blocklist takes precedence over allowlist. Worker sockets are not filtered.', semicolonSeparatedList)
      .option('--block-service-workers', 'block service workers')
      .option('--browser <browser>', 'browser or chrome channel to use, possible values: chrome, firefox, webkit, msedge.')
      .option('--allowed-tools <tools>', 'comma-separated exact tool names to enable in addition to core and capability tools (not a whitelist).', toolNameList)
      .option('--blocked-tools <tools>', 'comma-separated exact tool names to hide and reject; takes precedence over --allowed-tools.', toolNameList)
      .option('--caps <caps>', 'comma-separated list of additional capabilities to enable, possible values: vision, pdf, verify, devtools, install (allows browser downloads).', commaSeparatedList)
      .option('--cdp-launch-command <command>', 'launch a desktop app command and connect to its CDP endpoint.')
      .option('--cdp-launch-args <args>', 'comma-separated arguments passed to the CDP launch command.', commaSeparatedList)
      .option('--cdp-launch-cwd <path>', 'working directory for the CDP launch command.')
      .option('--cdp-launch-port <port>', 'port to use for the launched app CDP endpoint.', cliNumber)
      .option('--cdp-launch-startup-timeout <ms>', 'maximum time in milliseconds to wait for a launched app CDP endpoint.', cliNumber)
      .option('--cdp-endpoint <endpoint>', 'CDP endpoint to connect to.')
      .option('--cdp-header <header>', 'CDP header to send with the connect request, in "Name: Value" form (for example "Authorization: Bearer <token>"). Repeat the flag to send multiple headers.', appendCdpHeader, [])
      .option('--cdp-timeout <ms>', 'maximum time in milliseconds to wait when connecting to the CDP endpoint. Defaults to 30000ms (30 seconds).', cliNumber)
      .option('--close-tabs-on-disconnect', 'close all tabs of the session when the client disconnects in extension mode. Requires Playwright Extension > 0.6.0.')
      .option('--config <path>', 'path to the configuration file.')
      .option('--device <device>', 'device to emulate, for example: "iPhone 15"')
      .option('--executable-path <path>', 'path to the browser executable.')
      .option('--extension', 'Connect to a running browser instance (Edge/Chrome only). Requires the "Playwright Extension" to be installed.')
      .option('--headless', 'run browser in headless mode, headed by default')
      .option('--host <host>', 'host to bind server to. Default is localhost. Use 0.0.0.0 to bind to all interfaces.')
      .option('--ignore-https-errors', 'ignore https errors')
      .option('--isolated', 'keep the browser profile in memory, do not save it to disk.')
      .option('--image-responses <mode>', 'image response policy: "allow" (default), "omit", or "only". "only" omits text from successful responses with images; errors, browser lifecycle notices, structured content and resource links are preserved. "auto" is an alias for "allow".')
      .option('--mobile', 'emulate a generic mobile device (Pixel 10 for Chromium, iPhone 17 for WebKit). Cannot be combined with --device, CDP attach/launch modes, remote browser endpoints, or --extension.')
      .option('--no-tab-group', 'do not group controlled tabs when using the extension browser provider.')
      .option('--no-sandbox', 'disable the sandbox for all process types that are normally sandboxed.')
      .option('--otel', 'enable local telemetry including audit screenshots; export only with an explicit OTLP endpoint.')
      .option('--otel-detail <level>', 'standard or detailed tool tracing.')
      .option('--otel-screenshots <mode>', 'off, failures, audits (default), or all. Images stay local and may contain sensitive data.')
      .option('--otel-max-screenshots <count>', 'maximum telemetry screenshots per run (100).', cliNumber)
      .option('--otel-max-storage-mb <mb>', 'screenshot budget per run (250 MiB).', cliNumber)
      .option('--otel-max-total-storage-mb <mb>', 'telemetry budget per output directory (2048 MiB).', cliNumber)
      .option('--otel-retention-days <days>', 'expire inactive local telemetry after this many days (off by default).', cliNumber)
      .option('--output-dir <path>', 'path to the directory for output files.')
      .option('--file-paths <relative|absolute>', 'render output paths relative to the server working directory or as absolute paths; omitted preserves legacy rendering.')
      .option('--port <port>', 'port to listen on for MCP Streamable HTTP transport.', cliNumber)
      .option('--profile-dir-name <name>', 'name of the Chrome profile directory to connect to with --extension, for example "Profile 1". Requires --user-data-dir. Defaults to the last-used profile that has the extension installed.')
      .option('--proxy-bypass <bypass>', 'comma-separated domains to bypass proxy, for example ".com,chromium.org,.domain.com"')
      .option('--proxy-server <proxy>', 'specify proxy server, for example "http://myproxy:3128", "http://user:password@myproxy:3128" or "socks5://myproxy:8080"')
      .option('--redact-url-params <names>', 'comma-separated URL parameter names to mask in response and saved session text (case-insensitive); an empty value clears the list. Does not change browser requests or binary artifacts.', toolNameList)
      .option('--save-session', 'Whether to save the Playwright MCP session into the output directory.')
      .option('--save-trace', 'Whether to save the Playwright Trace of the session into the output directory.')
      .option('--snapshot-boxes', 'include each element\'s bounding box as [box=x,y,width,height] in snapshots. Coordinates are viewport-relative, in CSS pixels.')
      .option('--storage-state <path>', 'path to the storage state file for a fresh context; existing CDP/VS Code contexts and --extension reject imports. Use --isolated with CDP.')
      .option('--user-agent <ua string>', 'specify user agent string')
      .option('--user-data-dir <path>', 'path to the user data directory. If not specified, a temporary directory will be created.')
      .option('--viewport-size <size>', 'specify browser viewport size in pixels, for example "1280, 720"')
      .option('--navigation-timeout <ms>', 'maximum time in milliseconds for page navigation. Defaults to 60000ms (60 seconds).', cliNumber)
      .option('--default-timeout <ms>', 'default timeout for all Playwright operations (clicks, fills, etc). Defaults to 5000ms (5 seconds).', cliNumber)
      .option('--timeout-settle <ms>', 'how long to wait after each action for triggered work to settle, in milliseconds. Defaults to 500ms.', cliNumber)
      .option('--timeout-idle <ms>', 'release the default browser context after inactivity, in milliseconds. Defaults to 0 (disabled).', cliNumber)
      .addOption(new Option('--connect-tool', 'Allow to switch between different browser connection methods.').hideHelp())
      .addOption(new Option('--vscode', 'VS Code tools.').hideHelp());

  return program;
}

// Parsing help, version and syntax errors needs neither a browser nor the MCP runtime.
configureBaseProgram()
    .action(async (options: ProgramOptions) => {
      const { runServer } = await import('./programRuntime.js');
      await runServer(options);
    });

program
    .command('list-tools')
    .description('List available MCP tools')
    .action(async () => {
      const { listTools } = await import('./programRuntime.js');
      await listTools(program.opts<ProgramOptions>());
    });

program
    .command('interactive')
    .description('Start an interactive REPL for manual tool execution')
    .action(async () => {
      const { runInteractive } = await import('./programRuntime.js');
      await runInteractive(program.opts<ProgramOptions>());
    });

void program.parseAsync(process.argv);
