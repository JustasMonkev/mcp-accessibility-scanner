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

import fc from 'fast-check';
import { beforeAll, describe, it, expect, vi, type TestContext } from 'vitest';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createConnection } from '../../src/index.js';
import { descendants } from '../helpers/processes.js';
import { importGuard, startupFlags } from '../helpers/runtime.js';

const rootDir = path.resolve(__dirname, '../..');
const cliArgs = [path.join(rootDir, 'cli.js')];

beforeAll(() => {
  execFileSync(process.execPath, [path.join(rootDir, 'node_modules/typescript/bin/tsc'), '--project', path.join(rootDir, 'tsconfig.json')]);
});

function makeTempDir(ctx: TestContext, prefix = 'mcp-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  ctx.onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runProcess(args: string[], options?: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string; timeout?: number }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options?.cwd,
      env: options?.env ? { ...process.env, ...options.env } : undefined,
      stdio: 'pipe',
      timeout: options?.timeout ?? 15_000,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.once('error', reject);
    child.once('close', code => resolve({ status: code, stdout, stderr }));
    if (options?.input !== undefined)
      child.stdin.end(options.input);
    else
      child.stdin.end();
  });
}

function runCLI(args: string | string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const argv = Array.isArray(args) ? args : args.split(' ').filter(Boolean);
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...cliArgs, ...argv], {
      encoding: 'utf-8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      env: env ? { ...process.env, ...env } : undefined,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`CLI exited with ${error.code ?? error.message}\n${stderr}`, { cause: error }));
        return;
      }
      resolve(stdout);
    });
  });
}

function collectFailure(args: string[], environment?: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [...cliArgs, ...args], {
      encoding: 'utf-8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      env: environment ? { ...process.env, ...environment } : undefined,
    }, (error, stdout, stderr) => {
      if (error?.code !== 1) {
        reject(error ?? new Error('Expected CLI to exit with code 1'));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function collectOutput(args: string[], timeoutMs = 3000, options?: { env: NodeJS.ProcessEnv, untilStderr: string }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...cliArgs, ...args], {
      stdio: 'pipe',
      env: options ? { ...process.env, ...options.env } : undefined,
      timeout: timeoutMs,
      killSignal: options ? 'SIGKILL' : 'SIGTERM',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
      if (options && !child.killed && stderr.includes(options.untilStderr))
        child.kill('SIGTERM');
    });
    child.once('error', reject);
    child.once('close', () => resolve({ stdout, stderr }));
  });
}

async function connectStdioClient(ctx: TestContext, args: string[], env?: Record<string, string>) {
  const client = new Client({ name: 'cli-test-client', version: '1' });
  ctx.onTestFinished(() => client.close().catch(() => {}));
  const options: ConstructorParameters<typeof StdioClientTransport>[0] = { command: process.execPath, args: [...cliArgs, ...args], stderr: 'pipe' };
  if (env)
    options.env = env;
  await client.connect(new StdioClientTransport(options));
  return client;
}

describe.concurrent('CLI startup validation', () => {
  it.each<{ label: string; args: string[]; env?: NodeJS.ProcessEnv; error: string; notListening?: boolean }>([
    { label: 'origin restrictions with --extension', args: ['--blocked-origins', 'example.com', '--extension'], error: 'Origin restrictions require a locally launched Chromium browser' },
    { label: 'origin restrictions with firefox', args: ['--blocked-origins', 'example.com', '--browser', 'firefox'], error: 'Origin restrictions require a locally launched Chromium browser' },
    { label: 'origin restrictions with --cdp-endpoint', args: ['--blocked-origins', 'example.com', '--cdp-endpoint', 'http://127.0.0.1:9'], error: 'Origin restrictions require a locally launched Chromium browser' },
    { label: 'non-numeric --cdp-launch-startup-timeout', args: ['--cdp-launch-command', 'app', '--cdp-launch-startup-timeout', '30s'], error: 'browser.cdpLaunch.startupTimeoutMs (--cdp-launch-startup-timeout, PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT) must be an integer from 1 to 2147483647; got NaN.' },
    { label: 'non-numeric --port', args: ['--port', 'abc'], error: 'server.port (--port, PLAYWRIGHT_MCP_PORT) must be an integer from 0 to 65535; got NaN.' },
    { label: 'fractional --timeout-settle', args: ['--timeout-settle', '1.5'], error: 'timeouts.settle (--timeout-settle, PLAYWRIGHT_MCP_TIMEOUT_SETTLE) must be an integer from 0 to 2147483647; got 1.5.' },
    { label: 'orphaned --cdp-launch-port', args: ['--cdp-launch-port', '99999', 'list-tools'], error: 'browser.cdpLaunch in the CLI needs a command (found port)' },
    { label: 'orphaned --cdp-launch-startup-timeout', args: ['--cdp-launch-startup-timeout', '-1', 'list-tools'], error: 'browser.cdpLaunch in the CLI needs a command (found startupTimeoutMs)' },
    { label: 'mistyped env startup timeout', args: [], env: { PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND: 'app', PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT: 'thirty' }, error: 'browser.cdpLaunch.startupTimeoutMs' },
    { label: 'unknown blocked tool (default)', args: ['--port', '0', '--blocked-tools', 'browser_nav'], error: 'Unknown tool in blockedTools: browser_nav', notListening: true },
    { label: 'unknown blocked tool (--connect-tool)', args: ['--connect-tool', '--port', '0', '--blocked-tools', 'browser_nav'], error: 'Unknown tool in blockedTools: browser_nav', notListening: true },
    { label: 'blank --redact-url-params entry (default)', args: ['--port', '0', '--redact-url-params', 'token,,code'], error: 'redactUrlParams must be an array of non-blank parameter names', notListening: true },
    { label: 'blank --redact-url-params entry (--connect-tool)', args: ['--connect-tool', '--port', '0', '--redact-url-params', 'token,,code'], error: 'redactUrlParams must be an array of non-blank parameter names', notListening: true },
    { label: 'invalid --file-paths mode', args: ['--file-paths', 'invalid'], error: 'filePaths must be' },
    { label: '--profile-dir-name outside extension mode', args: ['--profile-dir-name', 'Profile 1'], error: '--profile-dir-name is only supported in extension mode' },
    { label: '--profile-dir-name without --user-data-dir', args: ['--extension', '--profile-dir-name', 'Profile 1'], error: '--profile-dir-name requires --user-data-dir' },
    { label: 'invalid EXTENSION_PROTOCOL_VERSION', args: ['--extension', 'list-tools'], env: { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '4' }, error: 'Invalid PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION' },
    { label: 'EXTENSION_PROTOCOL_VERSION outside extension mode', args: ['list-tools'], env: { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3' }, error: 'PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION is only supported in extension mode' },
    { label: 'EXTENSION_PROTOCOL_VERSION in --connect-tool interactive', args: ['--connect-tool', 'interactive'], env: { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3' }, error: 'PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION is only supported in extension mode' },
    { label: 'EXTENSION_PROTOCOL_VERSION with --connect-tool --vscode', args: ['--connect-tool', '--vscode', 'list-tools'], env: { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3' }, error: 'PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION is only supported in extension mode' },
    { label: 'EXTENSION_PROTOCOL_VERSION with --connect-tool + origins', args: ['--connect-tool', '--allowed-origins', 'https://example.com', 'list-tools'], env: { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3' }, error: 'PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION cannot reach the extension provider with origin restrictions' },
    { label: '--close-tabs-on-disconnect persistent', args: ['--close-tabs-on-disconnect'], error: '--close-tabs-on-disconnect is only supported in extension mode' },
    { label: '--close-tabs-on-disconnect --connect-tool --vscode', args: ['--connect-tool', '--vscode', '--close-tabs-on-disconnect'], error: '--close-tabs-on-disconnect is only supported in extension mode' },
    { label: '--close-tabs-on-disconnect --connect-tool interactive', args: ['--connect-tool', '--close-tabs-on-disconnect', 'interactive'], error: '--close-tabs-on-disconnect is only supported in extension mode' },
    { label: '--close-tabs-on-disconnect list-tools', args: ['--close-tabs-on-disconnect', 'list-tools'], error: '--close-tabs-on-disconnect is only supported in extension mode' },
    { label: 'PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT=1', args: [], env: { PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT: '1' }, error: '--close-tabs-on-disconnect is only supported in extension mode' },
    { label: '--close-tabs-on-disconnect with --connect-tool + origins', args: ['--connect-tool', '--allowed-origins', 'example.com', '--close-tabs-on-disconnect'], error: '--close-tabs-on-disconnect cannot reach the extension provider with origin restrictions' },
  ])('rejects $label at startup', async ({ args, env, error, notListening }) => {
    const { stderr } = await collectFailure(args, env);
    expect(stderr).toContain(error);
    if (notListening)
      expect(stderr).not.toContain('Listening on');
  });

  it('rejects conflicting storage-state, profile-dir and config-file combinations at startup', async ctx => {
    const dir = makeTempDir(ctx, 'mcp-startup-files-');
    const stateFile = path.join(dir, 'auth.json');
    const profileDir = path.join(dir, 'profile');
    const closeTabsFile = path.join(dir, 'close-tabs.json');
    fs.writeFileSync(stateFile, JSON.stringify({ cookies: [], origins: [] }));
    fs.writeFileSync(closeTabsFile, JSON.stringify({ closeTabsOnDisconnect: true }));

    const cases: [string[], NodeJS.ProcessEnv | undefined, string][] = [
      [['--connect-tool', '--storage-state', stateFile, '--user-data-dir', profileDir], undefined, '--storage-state and --user-data-dir contradict each other'],
      [['--connect-tool', '--profile-dir-name', 'Profile 1', '--user-data-dir', profileDir, 'interactive'], undefined, '--profile-dir-name is only supported in extension mode'],
      [['--connect-tool', '--storage-state', stateFile, '--profile-dir-name', 'Profile 1', '--user-data-dir', profileDir], undefined, '--profile-dir-name cannot reach the extension provider with a storage state'],
      [['--connect-tool', '--storage-state', stateFile, 'list-tools'], { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3' }, 'PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION cannot reach the extension provider with a storage state'],
      [['--connect-tool', '--storage-state', stateFile, '--close-tabs-on-disconnect'], undefined, '--close-tabs-on-disconnect cannot reach the extension provider with a storage state'],
      [['--config', closeTabsFile], undefined, '--close-tabs-on-disconnect is only supported in extension mode'],
    ];
    await Promise.all([
      ...cases.map(async ([args, env, message]) => {
        expect((await collectFailure(args, env)).stderr).toContain(message);
      }),
      // Overriding the config file via env to false allows non-extension mode.
      runCLI(['--config', closeTabsFile, 'list-tools'], { PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT: '0' }).then(output => {
        expect(output).toContain('browser_navigate');
      }),
    ]);
  });

  it('rejects partially numeric CLI values in list-tools rather than truncating them', async () => {
    const option = fc.constantFrom('--port', '--cdp-timeout', '--navigation-timeout', '--timeout-settle', '--cdp-launch-startup-timeout');
    await fc.assert(fc.asyncProperty(option, fc.integer({ min: 0, max: 9999 }), fc.constantFrom('s', 'ms', 'px'), async (flag, value, unit) => {
      const { stderr } = await collectFailure(['--cdp-launch-command', 'unused', flag, `${value}${unit}`, 'list-tools']);
      expect(stderr).toContain(flag);
      expect(stderr).toContain('got NaN');
    }), { numRuns: 6, examples: [['--cdp-launch-startup-timeout', 30, 's']] });
  });

  it('waits for invalid VS Code configuration to exit after startup exceeds three seconds', async ctx => {
    const startupDir = makeTempDir(ctx, 'mcp-slow-startup-');
    const preload = path.join(startupDir, 'delay.mjs');
    fs.writeFileSync(preload, 'await new Promise(resolve => setTimeout(resolve, 3100));');
    const result = await collectFailure(['--vscode', '--port', '0', '--redact-url-params', 'token,,code'],
        startupFlags(`--import=${pathToFileURL(preload).href}`));
    expect(result.stderr).toContain('redactUrlParams must be an array of non-blank parameter names');
    expect(result.stderr).not.toContain('Listening on');
  });

  it('guards CLI-only extension options in createConnection', async () => {
    await expect(createConnection({ browser: { profileDirName: 'Profile 1' } }))
        .rejects.toThrow(/browser\.profileDirName is only applied by the CLI's extension mode/);
    await expect(createConnection({ closeTabsOnDisconnect: true }))
        .rejects.toThrow(/closeTabsOnDisconnect is only applied by the CLI's extension mode/);
    const server = await createConnection({ closeTabsOnDisconnect: false });
    await server.close();
  });
});

describe.concurrent('CLI help, version and list-tools contracts', () => {
  it.each(['--help', '--version'])('prints %s without loading the scanner runtime', async flag => {
    const { status, stdout, stderr } = await runProcess([
      importGuard(/^(playwright(-core)?|axe-core|@modelcontextprotocol)(\/|$)/), ...cliArgs, flag,
    ]);
    expect(status, stderr).toBe(0);
    expect(stdout).toMatch(flag === '--help' ? /^Usage:/ : /^Version /);
  });

  it('advertises expected commands, global options and subcommand help', async () => {
    const [help, listHelp, interactiveHelp] = await Promise.all([
      runCLI('--help'),
      runCLI('list-tools --help'),
      runCLI('interactive --help'),
    ]);
    for (const token of [
      'list-tools', 'interactive', '--browser', '--config', '--headless', '--mobile',
      '--no-tab-group', '--close-tabs-on-disconnect', '--snapshot-boxes', '--timeout-settle', '--timeout-idle',
      '--profile-dir-name <name>', '--allowed-tools <tools>', '--blocked-tools <tools>',
      '--redact-url-params <names>', '--file-paths <relative|absolute>', '"only" omits text',
    ])
      expect(help).toContain(token);
    expect(help).not.toMatch(/\bserve\b/);
    expect(listHelp).toContain('List available MCP tools');
    expect(interactiveHelp).toContain('Start an interactive REPL');
  });

  it.each<{ label: string; args: string[]; env?: NodeJS.ProcessEnv; expected: string[] }>([
    { label: 'default list-tools catalog', args: ['list-tools'], expected: ['browser_navigate', 'browser_snapshot', 'browser_click', 'scan_page'] },
    { label: '--image-responses only before subcommand', args: ['--image-responses', 'only', 'list-tools'], expected: ['browser_take_screenshot'] },
    { label: '--cdp-header does not swallow subcommand', args: ['--cdp-header', 'X-Test:1', 'list-tools'], expected: ['browser_navigate'] },
    { label: '--redact-url-params CSV list', args: ['--redact-url-params', 'token,code', 'list-tools'], expected: ['browser_navigate'] },
    { label: '--redact-url-params explicit empty list', args: ['--redact-url-params=', 'list-tools'], expected: ['browser_navigate'] },
    { label: '--blocked-tools= clears env blocklist', args: ['--blocked-tools=', 'list-tools'], env: { PLAYWRIGHT_MCP_BLOCKED_TOOLS: 'browser_navigate' }, expected: ['browser_navigate'] },
    { label: 'EXTENSION_PROTOCOL_VERSION=3 in extension mode', args: ['--extension', 'list-tools'], env: { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3' }, expected: ['browser_navigate'] },
    { label: 'blank EXTENSION_PROTOCOL_VERSION treated as unset', args: ['list-tools'], env: { PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '   ' }, expected: ['browser_navigate'] },
    { label: '--close-tabs-on-disconnect with --extension', args: ['--extension', '--close-tabs-on-disconnect', 'list-tools'], expected: ['browser_navigate'] },
    { label: '--close-tabs-on-disconnect with --connect-tool', args: ['--connect-tool', '--close-tabs-on-disconnect', 'list-tools'], expected: ['browser_navigate'] },
  ])('accepts $label', async ({ args, env, expected }) => {
    const output = await runCLI(args, env);
    for (const token of expected)
      expect(output).toContain(token);
  });

  it('applies additive allow / block precedence in list-tools', async () => {
    const output = await runCLI('--allowed-tools browser_pdf_save,browser_install --blocked-tools browser_navigate,browser_install list-tools');
    expect(output).toMatch(/^browser_pdf_save  /m);
    expect(output).toMatch(/^browser_snapshot  /m);
    expect(output).not.toMatch(/^browser_navigate  /m);
    expect(output).not.toMatch(/^browser_install  /m);
  });
});

describe.concurrent('CLI server startup, stdio clients and process lifecycle', () => {
  it('serves default stdio without loading the MCP client or unminified axe', async ctx => {
    const client = await connectStdioClient(ctx, [], startupFlags(importGuard(/^(axe-core|@modelcontextprotocol\/client(\/.*)?)$/)));
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('scan_page');
  });

  it.for(['--connect-tool', '--vscode'])('rejects %s provider switches under origin restrictions', async (mode, ctx) => {
    const client = await connectStdioClient(ctx, [mode, '--blocked-origins', 'example.com']);
    const before = await client.listTools();
    const result = await client.callTool({
      name: 'browser_connect',
      arguments: mode === '--connect-tool' ? { name: 'extension' } : { connectionString: 'ws://127.0.0.1:9/', lib: 'playwright' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('Origin restrictions require a locally launched Chromium browser');
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(before.tools.map(tool => tool.name));
  });

  it.for([
    ['an automatically allocated port', []],
    ['a pinned port', ['--cdp-launch-port', '9']],
  ] as const)('fails tool call and stays alive on missing CDP launch application (%s)', async ([_label, portArgs], ctx) => {
    const client = await connectStdioClient(ctx, [
      '--cdp-launch-command', path.join(os.tmpdir(), 'mcp-a11y-missing-app-does-not-exist'),
      '--cdp-launch-startup-timeout', '60000', ...portArgs,
    ]);
    const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'about:blank' } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/Failed to start CDP launch command .*mcp-a11y-missing-app-does-not-exist.*ENOENT/);
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('browser_navigate');
  });

  it.for(['environment', 'flag'])('loads the config file selected by %s for MCP calls', async (source, ctx) => {
    const dir = makeTempDir(ctx, 'mcp-config-selection-');
    const configFile = path.join(dir, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ capabilities: ['pdf'] }));
    const client = await connectStdioClient(
        ctx,
        source === 'flag' ? ['--config', configFile] : [],
        { PLAYWRIGHT_MCP_CONFIG: source === 'flag' ? path.join(dir, 'missing.json') : configFile },
    );
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('browser_pdf_save');
    // Reaching the tool's input validator proves dispatch without launching a browser.
    const result = await client.callTool({ name: 'browser_pdf_save', arguments: { filename: 42 } });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Invalid input for tool "browser_pdf_save"') });
  });

  it.each([
    ['default stdio mode', []],
    ['--file-paths relative', ['--file-paths', 'relative']],
    ['--file-paths absolute', ['--file-paths', 'absolute']],
    ['authenticated proxy without leaking settings', ['--proxy-server', 'http://private-user:private-password@private-proxy.test:3128']],
  ])('starts cleanly in %s', async (_label, args) => {
    const result = await collectOutput(args, 2000);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(result.stderr).not.toContain('private-');
  });

  it('prints usable auth setup without exposing the configured token', async () => {
    const secret = 'startup-secret-do-not-print';
    const { stderr } = await collectOutput(['--port', '0'], 25_000, {
      env: { PLAYWRIGHT_MCP_AUTH_TOKEN: secret },
      untilStderr: 'Listening on',
    });
    expect(stderr).toContain('Listening on');
    expect(stderr).not.toContain(secret);
    expect(stderr).toContain('replace <YOUR_AUTH_TOKEN> locally');
    expect(stderr).toContain('"Authorization": "Bearer <YOUR_AUTH_TOKEN>"');
  });

  it('survives a telemetry warning when the stderr reader is already gone', async () => {
    const child = spawn(process.execPath, [...cliArgs, '--otel', 'interactive'], {
      env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: 'invalid', OTEL_SDK_DISABLED: 'false' },
      timeout: 15_000,
    });
    child.stderr.destroy();
    child.stdin.end();
    expect(await new Promise(resolve => child.once('exit', resolve))).toBe(0);
  });

  it('exits cleanly on SIGTERM when the stdout reader is already gone', async () => {
    // Flushing stdout at exit must not turn a closed pipe (EPIPE) into a crash.
    const child = spawn(process.execPath, [...cliArgs, '--host', '127.0.0.1', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.destroy();
    let stderr = '';
    const exitCode = new Promise<number | null>(resolve => child.on('exit', resolve));
    await new Promise<void>(resolve => child.stderr.on('data', chunk => {
      stderr += String(chunk);
      if (stderr.includes('Listening on'))
        resolve();
    }));
    child.kill('SIGTERM');
    expect(await exitCode, stderr).toBe(0);
  });

  it.for([{ optional: false, install: false }, { optional: true, install: true }])(
      'direct MCP harness matches exposed tools with optional=$optional and install=$install', async ({ optional, install }, ctx) => {
    const tool = install ? 'browser_session_close' : 'browser_install';
    const args = [...(optional ? ['--include-optional'] : []), ...(install ? ['--include-install'] : []), '--only', tool];
    const resultsDir = makeTempDir(ctx, 'mcp-install-harness-');
    const { status, stdout, stderr } = await runProcess([path.join(rootDir, '.codex/run-mcp-direct-harness.mjs'), ...args], {
      cwd: rootDir,
      env: { MCP_HARNESS_RESULTS_DIR: resultsDir },
      timeout: 15_000,
    });
    expect(status, stderr).toBe(0);
    expect(stdout).toContain(install ? 'Passed: 1' : 'Skipped: 1');
    expect(stdout).toContain('Failed: 0');
  });
});

describe.concurrent('interactive session recording', () => {
  it('starts the text REPL exactly when the effective output policy permits text', async ctx => {
    const configDir = makeTempDir(ctx, 'mcp-image-only-');
    const configFile = path.join(configDir, 'config.json');
    const policy = fc.option(fc.constantFrom('allow', 'auto', 'omit', 'only'), { nil: undefined });
    await fc.assert(fc.asyncProperty(policy, policy, policy, async (file, env, cli) => {
      fs.writeFileSync(configFile, JSON.stringify({ imageResponses: file }));
      const args = [...cliArgs, '--config', configFile, ...(cli ? ['--image-responses', cli] : []), 'interactive'];
      const run = await runProcess(args, { input: '', timeout: 10_000, env: { PLAYWRIGHT_MCP_IMAGE_RESPONSES: env ?? '' } });
      const rejected = (cli ?? env ?? file) === 'only';
      expect(run.status, run.stderr).toBe(rejected ? 1 : 0);
      expect(run.stdout.includes('Interactive mode. Type')).toBe(!rejected);
      if (rejected) {
        expect(run.stderr).toContain('Interactive mode prints text only');
        expect(run.stderr).toContain('--image-responses allow or omit');
      }
    }), { numRuns: 4, examples: [['only', undefined, undefined], [undefined, 'only', undefined], ['omit', 'auto', 'only'], ['only', 'only', 'allow']] });
  }, 30_000);

  it('flushes every completed session open to the log before exiting on piped EOF', async ctx => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.boolean(), async (count, trailingNewline) => {
      const outputDir = makeTempDir(ctx, 'mcp-repl-eof-');
      const child = execFile(process.execPath, [...cliArgs, '--isolated', '--save-session', '--output-dir', outputDir, 'interactive'], { timeout: 15_000 });
      const exit = new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`interactive CLI exited with ${code}`)));
      });
      child.stdin!.end(Array.from({ length: count }, () => 'browser_session_open {}').join('\n') + (trailingNewline ? '\n' : ''));
      await exit;
      const dirs = fs.readdirSync(outputDir).filter(name => name.startsWith('session-'));
      expect(dirs).toHaveLength(1);
      const log = fs.readFileSync(path.join(outputDir, dirs[0], 'session.md'), 'utf8');
      expect(log.match(/### Tool call: browser_session_open/g)).toHaveLength(count);
    }), { numRuns: 4, examples: [[1, true], [3, false]] });
  });

  // Starts the REPL, navigates, and resolves once the navigation printed.
  async function startNavigatedRepl(ctx: TestContext, outputDir: string, env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [...cliArgs, '--browser', 'chromium', '--headless', '--isolated', '--save-session', '--output-dir', outputDir, 'interactive'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    ctx.onTestFinished(() => { child.kill('SIGKILL'); });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const exited = new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => resolve());
    });
    child.stdin.write('browser_navigate {"url":"data:text/html,<p>ready</p>"}\n');
    await new Promise<void>((resolve, reject) => {
      const fail = (reason: string) => {
        child.kill('SIGKILL');
        reject(new Error(`${reason}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
      };
      const check = () => {
        if (stdout.includes('Page URL'))
          resolve();
        else if (/^Error:/m.test(stdout) || /^Error:/m.test(stderr))
          fail('navigation failed');
      };
      child.stdout.on('data', check);
      child.stderr.on('data', check);
      void exited.then(() => fail('exited before navigating'), reject);
    });
    return { child, exited, stdout: () => stdout, stderr: () => stderr };
  }

  const sessionText = (outputDir: string) => {
    const [sessionFolder] = fs.readdirSync(outputDir).filter(name => name.startsWith('session-'));
    return fs.readFileSync(path.join(outputDir, sessionFolder, 'session.md'), 'utf-8');
  };

  it('finishes a call longer than the shutdown watchdog when stdin ends', async ctx => {
    const outputDir = makeTempDir(ctx, 'mcp-interactive-eof-');
    const repl = await startNavigatedRepl(ctx, outputDir, { PWMCP_EXIT_WATCHDOG_MS_FOR_TEST: '1000' });
    repl.child.stdin.end('browser_wait_for {"time":3}\n');
    await repl.exited;
    expect(repl.stdout()).toContain('Waited for 3 seconds');
    expect(sessionText(outputDir)).toContain('### Tool call: browser_wait_for');
  }, 40_000);

  it('delivers a large result to a slow stdout reader before exiting at end of input', async ctx => {
    const outputDir = makeTempDir(ctx, 'mcp-interactive-backpressure-');
    const repl = await startNavigatedRepl(ctx, outputDir);
    const closed = new Promise(resolve => repl.child.on('close', resolve));
    repl.child.stdout.pause();
    const evaluate = { function: '() => "x".repeat(1_500_000) + ["TAIL", "MARKER"].join("-")' };
    repl.child.stdin.end(`browser_evaluate ${JSON.stringify(evaluate)}\n`);
    await vi.waitFor(() => {
      expect(descendants(repl.child.pid!)).toEqual([]);
      expect(sessionText(outputDir)).toContain('### Tool call: browser_evaluate');
    }, { timeout: 20_000, interval: 50 });
    expect(repl.child.exitCode ?? repl.child.signalCode).toBeNull();
    repl.child.stdout.resume();
    await repl.exited;
    await closed;
    expect(repl.stdout().includes('TAIL-MARKER"'), `got ${repl.stdout().length} characters without the marker`).toBe(true);
    expect(repl.child.exitCode).toBe(0);
  }, 40_000);

  it('strips page-controlled terminal escape sequences from printed results and errors', async ctx => {
    const repl = await startNavigatedRepl(ctx, makeTempDir(ctx, 'mcp-interactive-escapes-'));
    const page = '<script>document.title = "ti\\u009b1Atle"; console.log("safe\\u001b]52;c;cHduZWQ=\\u0007\\u001b[2Jentry")</script>';
    repl.child.stdin.write(`browser_navigate ${JSON.stringify({ url: `data:text/html,${page}` })}\n`);
    await vi.waitFor(() => expect(repl.stdout()).toMatch(/\[LOG\] safe.*entry/), { timeout: 20_000, interval: 50 });
    repl.child.stdin.end('missing\x1b[2J\x1b]0;pwned\x1b\\tool {}\nbrowser_click {bad\x1b]0;pwned\x07\x1b[2Jjson\n');
    await repl.exited;
    expect(repl.stderr()).toContain('Invalid JSON: {badjson');
    expect(repl.stdout()).toContain('[LOG] safeentry');
    expect(repl.stdout()).toContain('Page Title: ti1Atle');
    expect(repl.stderr()).toContain('Tool "missingtool" not found');
    expect(repl.stdout() + repl.stderr()).not.toMatch(/[\x1b\x07\x9b]/);
  }, 40_000);

  it('records an interrupted call on SIGTERM without waiting for its tool timeout', async ctx => {
    const outputDir = makeTempDir(ctx, 'mcp-interactive-sigterm-');
    const repl = await startNavigatedRepl(ctx, outputDir, { PLAYWRIGHT_MCP_OTEL: '1', OTEL_SDK_DISABLED: 'true' });
    repl.child.stdin.write('browser_wait_for {"time":20}\nbrowser_wait_for {not json}\n');
    await vi.waitFor(() => expect(repl.stderr()).toContain('Invalid JSON: {not json}'));
    repl.child.kill('SIGTERM');
    await vi.waitFor(() => expect(repl.child.exitCode ?? repl.child.signalCode).not.toBeNull(), { timeout: 8_000, interval: 50 });
    await repl.exited;
    expect(repl.stdout()).not.toContain('Waited for 20 seconds');
    expect(sessionText(outputDir)).toContain('### Tool call: browser_navigate');
    const root = path.join(outputDir, 'telemetry');
    const [run] = fs.readdirSync(root).filter(name => name.startsWith('run-'));
    const events = fs.readFileSync(path.join(root, run, 'events.jsonl'), 'utf8');
    expect(events.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { tool: 'browser_navigate', status: 'success' },
      { tool: 'browser_wait_for', status: 'cancelled' },
    ]);
  }, 40_000);
});

describe.concurrent('browser session handles across handshake-free requests in proxy modes', () => {
  async function startServer(ctx: TestContext, args: string[]) {
    const child = spawn(process.execPath, [...cliArgs, ...args, '--host', '127.0.0.1', '--port', '0'], { stdio: 'pipe' });
    let stderr = '';
    let started = false;
    ctx.onTestFinished(() => { child.kill(started ? 'SIGTERM' : 'SIGKILL'); });
    const url = await new Promise<string>((resolve, reject) => {
      child.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
        const match = stderr.match(/Listening on (http:\S+)/);
        if (match) {
          started = true;
          resolve(match[1]);
        }
      });
      child.on('close', () => reject(new Error(`server exited early:\n${stderr}`)));
    });
    return { child, url };
  }

  async function rpc(url: string, id: number, method: string, params: object) {
    const response = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    const messages = response.headers.get('content-type')?.includes('application/json')
      ? [JSON.parse(body)]
      : body.split('\n\n')
          .map(chunk => chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice('data: '.length)).join(''))
          .filter(Boolean)
          .map(data => JSON.parse(data));
    return messages.find(message => message.id === id);
  }

  async function callTool(url: string, id: number, name: string, args: Record<string, unknown>) {
    const message = await rpc(url, id, 'tools/call', { name, arguments: args });
    expect(message?.error).toBeUndefined();
    expect(message?.result).toBeDefined();
    return message.result;
  }

  it.for([{ mode: [] }, { mode: ['--connect-tool'] }, { mode: ['--extension'] }, { mode: ['--vscode'] }])('enforces tool policy on separate handshake-free requests in $mode', async ({ mode }, ctx) => {
    const { url } = await startServer(ctx, [...mode, '--allowed-tools', 'browser_pdf_save', '--blocked-tools', 'browser_connect,browser_navigate,browser_session_open']);
    const listed = await rpc(url, 1, 'tools/list', {});
    expect(listed.error).toBeUndefined();
    const names = listed.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('browser_pdf_save');
    expect(names).toContain('browser_snapshot');
    for (const [index, name] of ['browser_connect', 'browser_navigate', 'browser_session_open'].entries()) {
      expect(names).not.toContain(name);
      const called = await rpc(url, index + 2, 'tools/call', { name, arguments: { browserSessionId: 'unknown' } });
      expect(called.error).toMatchObject({ code: -32602, message: expect.stringContaining('not found') });
    }
  });

  it('--connect-tool keeps a browser_connect switch in force for later handshake-free POSTs', async ctx => {
    const { url } = await startServer(ctx, ['--connect-tool']);
    expect((await callTool(url, 1, 'browser_connect', { name: 'extension' })).isError).not.toBe(true);
    const vetoed = await callTool(url, 2, 'browser_session_open', {});
    expect(vetoed.isError).toBe(true);
    expect(JSON.stringify(vetoed.content)).toContain('browser you are already running');

    expect((await callTool(url, 3, 'browser_connect', { name: 'default' })).isError).not.toBe(true);
    const opened = await callTool(url, 4, 'browser_session_open', {});
    expect(opened.isError).not.toBe(true);
    const browserSessionId = JSON.stringify(opened).match(/bs_[0-9a-f-]+/)?.[0];
    expect(browserSessionId).toBeTruthy();
    await callTool(url, 5, 'browser_session_close', { browserSessionId });
  });

  it('--vscode keeps a browser_connect switch in force for later handshake-free POSTs', async ctx => {
    const { url } = await startServer(ctx, ['--vscode']);
    expect((await callTool(url, 1, 'browser_connect', { connectionString: 'ws://127.0.0.1:9/never-connected', lib: 'playwright' })).isError).not.toBe(true);
    const navigated = await callTool(url, 2, 'browser_navigate', { url: 'data:text/html,<p>hi</p>' });
    expect(navigated.isError).toBe(true);
    expect(JSON.stringify(navigated.content)).toContain('127.0.0.1:9');

    const opened = await callTool(url, 3, 'browser_session_open', {});
    expect(opened.isError).not.toBe(true);
    const browserSessionId = JSON.stringify(opened).match(/bs_[0-9a-f-]+/)?.[0];
    expect(browserSessionId).toBeTruthy();

    expect((await callTool(url, 4, 'browser_connect', {})).isError).not.toBe(true);
    const closed = await callTool(url, 5, 'browser_session_close', { browserSessionId });
    expect(closed.isError).not.toBe(true);
    expect(JSON.stringify(closed.content)).toContain(browserSessionId);
  });
});
