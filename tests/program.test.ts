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
import { beforeAll, describe, it, expect } from 'vitest';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createConnection } from '../src/index.js';

const rootDir = path.resolve(__dirname, '..');
const cliArgs = [path.join(rootDir, 'cli.js')];

beforeAll(() => {
  execFileSync(process.execPath, [path.join(rootDir, 'node_modules/typescript/bin/tsc'), '--project', path.join(rootDir, 'tsconfig.json')]);
});

describe('origin restriction connection compatibility', () => {
  it.each([
    ['--extension'],
    ['--browser', 'firefox'],
    ['--cdp-endpoint', 'http://127.0.0.1:9'],
  ])('rejects an unsupported connection before starting it: %j', async (...args) => {
    const { stderr } = await collectFailure(['--blocked-origins', 'example.com', ...args]);
    expect(stderr).toContain('Origin restrictions require a locally launched Chromium browser');
  });
});

describe('restricted external provider switches', () => {
  it.each(['--connect-tool', '--vscode'])('rejects %s switches before replacing the default provider', async mode => {
    const client = new Client({ name: 'network-provider-test', version: '1' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [...cliArgs, mode, '--blocked-origins', 'example.com'] });
    try {
      await client.connect(transport);
      const before = await client.listTools();
      const result = await client.callTool({ name: 'browser_connect', arguments: mode === '--connect-tool' ? { name: 'extension' } : { connectionString: 'ws://127.0.0.1:9/', lib: 'playwright' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('Origin restrictions require a locally launched Chromium browser');
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(before.tools.map(tool => tool.name));
    } finally {
      await client.close();
    }
  });
});

describe('numeric CLI options', () => {
  it.each([
    [['--cdp-launch-command', 'app', '--cdp-launch-startup-timeout', '30s'], 'browser.cdpLaunch.startupTimeoutMs (--cdp-launch-startup-timeout, PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT) must be an integer from 1 to 2147483647; got NaN.'],
    [['--port', 'abc'], 'server.port (--port, PLAYWRIGHT_MCP_PORT) must be an integer from 0 to 65535; got NaN.'],
    [['--timeout-settle', '1.5'], 'timeouts.settle (--timeout-settle, PLAYWRIGHT_MCP_TIMEOUT_SETTLE) must be an integer from 0 to 2147483647; got 1.5.'],
  ])('rejects %j at startup instead of truncating or ignoring it', async (args, message) => {
    const { stderr } = await collectFailure(args);
    expect(stderr).toContain(message);
  });

  it.each([
    [['--cdp-launch-port', '99999', 'list-tools'], 'browser.cdpLaunch in the CLI needs a command (found port)'],
    [['--cdp-launch-startup-timeout', '-1', 'list-tools'], 'browser.cdpLaunch in the CLI needs a command (found startupTimeoutMs)'],
  ])('rejects %j without a launch command instead of ignoring it', async (args, message) => {
    const { stderr } = await collectFailure(args);
    expect(stderr).toContain(message);
  });

  it('rejects partially numeric CLI values in list-tools rather than truncating them', async () => {
    const option = fc.constantFrom('--port', '--cdp-timeout', '--navigation-timeout', '--timeout-settle', '--cdp-launch-startup-timeout');
    await fc.assert(fc.asyncProperty(option, fc.integer({ min: 0, max: 9999 }), fc.constantFrom('s', 'ms', 'px'), async (flag, value, unit) => {
      const { stderr } = await collectFailure(['--cdp-launch-command', 'unused', flag, `${value}${unit}`, 'list-tools']);
      expect(stderr).toContain(flag);
      expect(stderr).toContain('got NaN');
    }), { numRuns: 6, examples: [['--cdp-launch-startup-timeout', 30, 's']] });
  });

  it('rejects a mistyped environment startup timeout before launching the application', async () => {
    const { stderr } = await collectFailure([], { PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND: 'app', PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT: 'thirty' });
    expect(stderr).toContain('browser.cdpLaunch.startupTimeoutMs');
    expect(stderr).toContain('got NaN.');
  });
});

describe('missing CDP launch application', () => {
  it.each([
    ['an automatically allocated port', []],
    ['a pinned port', ['--cdp-launch-port', '9']],
  ])('fails the tool call and keeps the server alive on %s', async (_label, portArgs) => {
    // An async spawn ENOENT without an 'error' listener terminated the server.
    const client = new Client({ name: 'missing-cdp-launch-test', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [...cliArgs, '--cdp-launch-command', path.join(os.tmpdir(), 'mcp-a11y-missing-app-does-not-exist'), '--cdp-launch-startup-timeout', '60000', ...portArgs],
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'about:blank' } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toMatch(/Failed to start CDP launch command .*mcp-a11y-missing-app-does-not-exist.*ENOENT/);
      expect((await client.listTools()).tools.map(tool => tool.name)).toContain('browser_navigate');
    } finally {
      await client.close();
    }
  });
});

describe('interactive session recording', () => {
  it('flushes every completed session open to the log before exiting on piped EOF', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.boolean(), async (count, trailingNewline) => {
      const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-repl-eof-'));
      try {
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
      } finally {
        fs.rmSync(outputDir, { recursive: true, force: true });
      }
    }), { numRuns: 4, examples: [[1, true], [3, false]] });
  });

  // Starts the REPL, navigates, and resolves once the navigation printed.
  // Bundled Chromium, not the default branded Chrome: CI installs only the
  // former. A failed navigation rejects at once with the CLI's output instead
  // of leaving the test to time out.
  async function startNavigatedRepl(outputDir: string, env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [...cliArgs, '--browser', 'chromium', '--headless', '--isolated', '--save-session', '--output-dir', outputDir, 'interactive'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const exited = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('interactive CLI did not exit')); }, 30_000);
      child.on('error', reject);
      child.on('exit', () => { clearTimeout(timer); resolve(Date.now()); });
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
    return { child, exited, stdout: () => stdout };
  }

  const sessionText = (outputDir: string) => {
    const [sessionFolder] = fs.readdirSync(outputDir);
    return fs.readFileSync(path.join(outputDir, sessionFolder, 'session.md'), 'utf-8');
  };

  it('finishes a call longer than the shutdown watchdog when stdin ends', async () => {
    // The watchdog started at end of input while shutdown still awaited the
    // running call, so the process exited before printing or logging it.
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-interactive-eof-'));
    try {
      const repl = await startNavigatedRepl(outputDir, { PWMCP_EXIT_WATCHDOG_MS_FOR_TEST: '1000' });
      repl.child.stdin.end('browser_wait_for {"time":3}\n');
      await repl.exited;
      expect(repl.stdout()).toContain('Waited for 3 seconds');
      expect(sessionText(outputDir)).toContain('### Tool call: browser_wait_for');
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  }, 40_000);

  it('delivers a large result to a slow stdout reader before exiting at end of input', async () => {
    // End of input waited for console.log to be called, not for the pipe to
    // take the data, so process.exit(0) dropped what was still buffered.
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-interactive-backpressure-'));
    try {
      const repl = await startNavigatedRepl(outputDir);
      const closed = new Promise(resolve => repl.child.on('close', resolve));
      repl.child.stdout.pause();
      const evaluate = { function: '() => "x".repeat(1_500_000) + ["TAIL", "MARKER"].join("-")' };
      repl.child.stdin.end(`browser_evaluate ${JSON.stringify(evaluate)}\n`);
      // Read nothing until well after the process would have exited unflushed.
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([repl.exited, new Promise(resolve => { timer = setTimeout(resolve, 5_000); })]);
      clearTimeout(timer);
      repl.child.stdout.resume();
      await repl.exited;
      await closed;
      // A boolean keeps a failure from printing the 1.5 MB output.
      expect(repl.stdout().includes('TAIL-MARKER"'), `got ${repl.stdout().length} characters without the marker`).toBe(true);
      expect(repl.child.exitCode).toBe(0);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  }, 40_000);

  it('starts shutdown on SIGTERM without waiting for a running call', async () => {
    // SIGTERM waited for the running call, so the watchdog ended the process
    // before contexts were disposed and the session log was flushed.
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-interactive-sigterm-'));
    try {
      const repl = await startNavigatedRepl(outputDir);
      repl.child.stdin.write('browser_wait_for {"time":20}\n');
      await new Promise(resolve => setTimeout(resolve, 300));
      const signaledAt = Date.now();
      repl.child.kill('SIGTERM');
      expect(await repl.exited - signaledAt).toBeLessThan(8_000);
      expect(repl.stdout()).not.toContain('Waited for 20 seconds');
      expect(sessionText(outputDir)).toContain('### Tool call: browser_navigate');
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  }, 40_000);
});

describe('exit output flushing', () => {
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
});

describe('direct MCP harness install coverage', () => {
  it.each([{ optional: false, install: false }, { optional: true, install: true }])(
      'matches exposed tools with optional=$optional and install=$install', ({ optional, install }) => {
    const tool = install ? 'browser_session_close' : 'browser_install';
    const args = [...(optional ? ['--include-optional'] : []), ...(install ? ['--include-install'] : []), '--only', tool];
    const resultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-install-harness-'));
    try {
      const output = execFileSync(process.execPath, [path.join(rootDir, '.codex/run-mcp-direct-harness.mjs'), ...args], {
        cwd: rootDir,
        env: { ...process.env, MCP_HARNESS_RESULTS_DIR: resultsDir },
        encoding: 'utf-8',
        timeout: 15_000,
      });
      expect(output).toContain(install ? 'Passed: 1' : 'Skipped: 1');
      expect(output).toContain('Failed: 0');
    } finally {
      fs.rmSync(resultsDir, { recursive: true, force: true });
    }
  });
});

function runCLI(args: string): string {
  return execFileSync(process.execPath, [...cliArgs, ...args.split(' ').filter(Boolean)], {
    encoding: 'utf-8',
    timeout: 15_000,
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

it.each(['environment', 'flag'])('loads the config file selected by %s for MCP calls', async source => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-config-selection-'));
  const configFile = path.join(dir, 'config.json');
  const client = new Client({ name: 'config-selection-test', version: '1' });
  try {
    fs.writeFileSync(configFile, JSON.stringify({ capabilities: ['pdf'] }));
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: source === 'flag' ? [...cliArgs, '--config', configFile] : cliArgs,
      env: { PLAYWRIGHT_MCP_CONFIG: source === 'flag' ? path.join(dir, 'missing.json') : configFile },
    }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain('browser_pdf_save');
    // Reaching the tool's input validator proves dispatch without launching a browser.
    const result = await client.callTool({ name: 'browser_pdf_save', arguments: { filename: 42 } });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Invalid input for tool "browser_pdf_save"') });
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tool policy CLI options', () => {
  it('advertises both flags and applies additive allow / block precedence', () => {
    expect(runCLI('--help')).toContain('--allowed-tools <tools>');
    expect(runCLI('--help')).toContain('--blocked-tools <tools>');
    const output = runCLI('--allowed-tools browser_pdf_save,browser_install --blocked-tools browser_navigate,browser_install list-tools');
    expect(output).toMatch(/^browser_pdf_save  /m);
    expect(output).toMatch(/^browser_snapshot  /m);
    expect(output).not.toMatch(/^browser_navigate  /m);
    expect(output).not.toMatch(/^browser_install  /m);
  });

  it('clears an environment list with an explicitly empty CLI value', () => {
    const output = execFileSync(process.execPath, [...cliArgs, '--blocked-tools=', 'list-tools'], {
      encoding: 'utf-8', env: { ...process.env, PLAYWRIGHT_MCP_BLOCKED_TOOLS: 'browser_navigate' }, timeout: 15_000,
    });
    expect(output).toMatch(/^browser_navigate  /m);
  });

  it.each([{ mode: [] }, { mode: ['--connect-tool'] }])('rejects unknown names before starting $mode', async ({ mode }) => {
    const result = await collectFailure([...mode, '--port', '0', '--blocked-tools', 'browser_nav']);
    expect(result.stderr).toContain('Unknown tool in blockedTools: browser_nav');
    expect(result.stderr).not.toContain('Listening on');
  });
});

describe('authenticated proxy startup', () => {
  it('starts stdio without a proxy warning or logging proxy settings', async () => {
    const result = await collectOutput(['--proxy-server', 'http://private-user:private-password@private-proxy.test:3128']);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain('WARNING');
    expect(result.stderr).not.toContain('private-');
  });
});

describe('URL parameter redaction CLI option', () => {
  it('advertises and accepts a comma-separated list and an explicit empty list', () => {
    expect(runCLI('--help')).toContain('--redact-url-params <names>');
    expect(runCLI('--redact-url-params token,code list-tools')).toContain('browser_navigate');
    expect(runCLI('--redact-url-params= list-tools')).toContain('browser_navigate');
  });

  it.each([{ mode: [] }, { mode: ['--connect-tool'] }])('rejects blank list entries before starting $mode', async ({ mode }) => {
    const result = await collectFailure([...mode, '--port', '0', '--redact-url-params', 'token,,code']);
    expect(result.stderr).toContain('redactUrlParams must be an array of non-blank parameter names');
    expect(result.stderr).not.toContain('Listening on');
  });
});

describe('slow CLI startup', () => {
  it('waits for invalid VS Code configuration to exit after startup exceeds three seconds', async () => {
    const startupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-slow-startup-'));
    const preload = path.join(startupDir, 'delay.mjs');
    fs.writeFileSync(preload, 'await new Promise(resolve => setTimeout(resolve, 3100));');
    try {
      const result = await collectFailure(['--vscode', '--port', '0', '--redact-url-params', 'token,,code'],
          { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
      expect(result.stderr).toContain('redactUrlParams must be an array of non-blank parameter names');
      expect(result.stderr).not.toContain('Listening on');
    } finally {
      fs.rmSync(startupDir, { recursive: true, force: true });
    }
  });
});

describe('file path CLI option', () => {
  it('advertises the accepted modes', () => {
    expect(runCLI('--help')).toContain('--file-paths <relative|absolute>');
  });

  it.each(['relative', 'absolute'])('accepts %s at startup', async mode => {
    const result = await collectOutput(['--file-paths', mode]);
    expect(result.stderr).toBe('');
  });

  it('rejects an invalid mode before starting the server', () => {
    expect(() => runCLI('--file-paths invalid')).toThrow(/filePaths must be/);
  });
});

describe('CLI command dispatch contract', () => {
  describe('help text', () => {
    it('shows list-tools and interactive as available commands', () => {
      const help = runCLI('--help');
      expect(help).toContain('list-tools');
      expect(help).toContain('interactive');
    });

    it('does NOT expose a serve command', () => {
      const help = runCLI('--help');
      expect(help).not.toMatch(/\bserve\b/);
    });

    it('shows global options like --browser and --config', () => {
      const help = runCLI('--help');
      expect(help).toContain('--browser');
      expect(help).toContain('--config');
      expect(help).toContain('--headless');
      expect(help).toContain('--mobile');
      expect(help).toContain('--no-tab-group');
      expect(help).toContain('--close-tabs-on-disconnect');
      expect(help).toContain('--snapshot-boxes');
      expect(help).toContain('--timeout-settle');
      expect(help).toContain('--timeout-idle');
    });

    it('shows --profile-dir-name with its value placeholder', () => {
      const help = runCLI('--help');
      expect(help).toContain('--profile-dir-name <name>');
    });

    it('documents image-only responses and accepts the option before a subcommand', () => {
      expect(runCLI('--help')).toContain('"only" omits text');
      expect(runCLI('--image-responses only list-tools')).toContain('browser_take_screenshot');
    });
  });

  describe('default command (no subcommand)', () => {
    it('routes to MCP server, not REPL', async () => {
      const { stdout } = await collectOutput([], 2000);
      expect(stdout).not.toContain('Interactive mode');
    });
  });

  it('starts the text REPL exactly when the effective output policy permits text', () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-image-only-'));
    const configFile = path.join(configDir, 'config.json');
    const policy = fc.option(fc.constantFrom('allow', 'auto', 'omit', 'only'), { nil: undefined });
    try {
      fc.assert(fc.property(policy, policy, policy, (file, env, cli) => {
        fs.writeFileSync(configFile, JSON.stringify({ imageResponses: file }));
        const args = [...cliArgs, '--config', configFile, ...(cli ? ['--image-responses', cli] : []), 'interactive'];
        const run = spawnSync(process.execPath, args, { encoding: 'utf8', input: '', timeout: 10_000,
          env: { ...process.env, PLAYWRIGHT_MCP_IMAGE_RESPONSES: env ?? '' },
        });
        const rejected = (cli ?? env ?? file) === 'only';
        expect(run.status, run.error?.message ?? run.stderr).toBe(rejected ? 1 : 0);
        expect(run.stdout.includes('Interactive mode. Type')).toBe(!rejected);
        if (rejected) {
          expect(run.stderr).toContain('Interactive mode prints text only');
          expect(run.stderr).toContain('--image-responses allow or omit');
        }
      }), { numRuns: 4, examples: [['only', undefined, undefined], [undefined, 'only', undefined], ['omit', 'auto', 'only'], ['only', 'only', 'allow']] });
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }, 30_000);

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

  describe('list-tools subcommand', () => {
    it('produces tool output with known tool names', () => {
      const output = runCLI('list-tools');
      expect(output).toContain('browser_navigate');
      expect(output).toContain('browser_snapshot');
      expect(output).toContain('browser_click');
      expect(output).toContain('scan_page');
    });
  });

  describe('global --cdp-header option', () => {
    it('does not swallow a following subcommand as a header value', () => {
      // With a variadic option this consumes "list-tools" as a second header
      // and aborts; the repeatable single-value option leaves it as the command.
      const output = runCLI('--cdp-header X-Test:1 list-tools');
      expect(output).toContain('browser_navigate');
    });
  });

  describe('--connect-tool with a profile-conflicting storage state', () => {
    it('rejects at startup instead of advertising two unusable providers', async () => {
      // The persistent default provider rejects --storage-state combined with
      // --user-data-dir only on its first browser operation, and the extension
      // provider refuses a storage state at switch time — starting the server
      // would advertise two providers and neither could create a context.
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-connect-tool-'));
      const stateFile = path.join(stateDir, 'auth.json');
      fs.writeFileSync(stateFile, JSON.stringify({ cookies: [], origins: [] }));
      const profileDir = path.join(stateDir, 'profile');
      const { stderr } = await collectFailure(['--connect-tool', '--storage-state', stateFile, '--user-data-dir', profileDir]);
      expect(stderr).toContain('--storage-state and --user-data-dir contradict each other');
    });
  });

  describe('--profile-dir-name outside extension mode', () => {
    it('rejects at startup instead of ignoring the option', async () => {
      const { stderr } = await collectFailure(['--profile-dir-name', 'Profile 1']);
      expect(stderr).toContain('--profile-dir-name is only supported in extension mode');
    });

    it('rejects at startup without --user-data-dir', async () => {
      const { stderr } = await collectFailure(['--extension', '--profile-dir-name', 'Profile 1']);
      expect(stderr).toContain('--profile-dir-name requires --user-data-dir');
    });

    it('rejects --connect-tool interactive without --extension instead of starting a REPL', async () => {
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-connect-tool-'));
      const { stderr } = await collectFailure(['--connect-tool', '--profile-dir-name', 'Profile 1', '--user-data-dir', profileDir, 'interactive']);
      expect(stderr).toContain('--profile-dir-name is only supported in extension mode');
    });

    it('rejects --connect-tool with a storage state instead of advertising an unreachable provider', async () => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-connect-tool-'));
      const stateFile = path.join(stateDir, 'auth.json');
      fs.writeFileSync(stateFile, JSON.stringify({}));
      const { stderr } = await collectFailure(['--connect-tool', '--storage-state', stateFile, '--profile-dir-name', 'Profile 1', '--user-data-dir', path.join(stateDir, 'profile')]);
      expect(stderr).toContain('--profile-dir-name cannot reach the extension provider with a storage state');
    });
  });

  describe('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION validation', () => {
    it.each(['0', '4', '2.5', 'abc'])('rejects invalid version %j at startup', async value => {
      const { stderr } = await collectFailure(['--extension', 'list-tools'], {
        PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: value,
      });
      expect(stderr).toContain('Invalid PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION');
    });

    it('rejects outside extension mode instead of silently ignoring it', async () => {
      const { stderr } = await collectFailure(['list-tools'], {
        PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3',
      });
      expect(stderr).toContain('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION is only supported in extension mode');
    });

    it('rejects --connect-tool interactive without --extension', async () => {
      const { stderr } = await collectFailure(['--connect-tool', 'interactive'], {
        PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3',
      });
      expect(stderr).toContain('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION is only supported in extension mode');
    });

    it('rejects --connect-tool --vscode instead of ignoring the version', async () => {
      const { stderr } = await collectFailure(['--connect-tool', '--vscode', 'list-tools'], {
        PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3',
      });
      expect(stderr).toContain('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION is only supported in extension mode');
    });

    it('rejects --connect-tool with a storage state or origin restriction when extension provider is unreachable', async () => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-proto-'));
      const stateFile = path.join(stateDir, 'auth.json');
      fs.writeFileSync(stateFile, JSON.stringify({}));
      const storageFailure = await collectFailure(['--connect-tool', '--storage-state', stateFile, 'list-tools'], {
        PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3',
      });
      expect(storageFailure.stderr).toContain('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION cannot reach the extension provider with a storage state');

      const originFailure = await collectFailure(['--connect-tool', '--allowed-origins', 'https://example.com', 'list-tools'], {
        PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3',
      });
      expect(originFailure.stderr).toContain('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION cannot reach the extension provider with origin restrictions');
    });

    it('accepts v3 in extension modes and treats blank values as unset', () => {
      const extensionOutput = execFileSync(process.execPath, [...cliArgs, '--extension', 'list-tools'], {
        encoding: 'utf-8',
        timeout: 15_000,
        env: { ...process.env, PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '3' },
      });
      expect(extensionOutput).toContain('browser_navigate');

      const blankOutput = execFileSync(process.execPath, [...cliArgs, 'list-tools'], {
        encoding: 'utf-8',
        timeout: 15_000,
        env: { ...process.env, PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION: '   ' },
      });
      expect(blankOutput).toContain('browser_navigate');
    });
  });

  describe('createConnection browser.profileDirName guard', () => {
    it('rejects a config carrying browser.profileDirName', async () => {
      await expect(createConnection({ browser: { profileDirName: 'Profile 1' } }))
          .rejects.toThrow(/browser\.profileDirName is only applied by the CLI's extension mode/);
    });

    it('constructs a server without the field', async () => {
      const server = await createConnection();
      await server.close();
    });
  });

  describe('--close-tabs-on-disconnect outside extension mode', () => {
    it.each([
      ['persistent mode', ['--close-tabs-on-disconnect']],
      ['isolated mode', ['--isolated', '--close-tabs-on-disconnect']],
      ['cdpEndpoint mode', ['--cdp-endpoint', 'http://127.0.0.1:9', '--close-tabs-on-disconnect']],
      ['cdpLaunch mode', ['--cdp-launch-command', process.execPath, '--close-tabs-on-disconnect']],
      ['vscode mode', ['--vscode', '--close-tabs-on-disconnect']],
      ['connect-tool with vscode', ['--connect-tool', '--vscode', '--close-tabs-on-disconnect']],
      ['connect-tool interactive', ['--connect-tool', '--close-tabs-on-disconnect', 'interactive']],
      ['list-tools without extension', ['--close-tabs-on-disconnect', 'list-tools']],
    ])('rejects at startup in %s', async (_label, args) => {
      const { stderr } = await collectFailure(args);
      expect(stderr).toContain('--close-tabs-on-disconnect is only supported in extension mode');
    });

    it('rejects merged config from a config file (including remoteEndpoint) outside extension mode', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-close-tabs-'));
      try {
        const fileOnly = path.join(dir, 'close-tabs.json');
        fs.writeFileSync(fileOnly, JSON.stringify({ closeTabsOnDisconnect: true }));
        const { stderr: fileStderr } = await collectFailure(['--config', fileOnly]);
        expect(fileStderr).toContain('--close-tabs-on-disconnect is only supported in extension mode');

        const remoteFile = path.join(dir, 'remote.json');
        fs.writeFileSync(remoteFile, JSON.stringify({ closeTabsOnDisconnect: true, browser: { remoteEndpoint: 'ws://127.0.0.1:9/' } }));
        const { stderr: remoteStderr } = await collectFailure(['--config', remoteFile]);
        expect(remoteStderr).toContain('--close-tabs-on-disconnect is only supported in extension mode');

        // Overriding the config file via env to false allows non-extension mode.
        const out = execFileSync(process.execPath, [...cliArgs, '--config', fileOnly, 'list-tools'], {
          encoding: 'utf-8',
          timeout: 15_000,
          env: { ...process.env, PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT: '0' },
        });
        expect(out).toContain('browser_navigate');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('rejects PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT=1 outside extension mode', async () => {
      const { stderr } = await collectFailure([], { PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT: '1' });
      expect(stderr).toContain('--close-tabs-on-disconnect is only supported in extension mode');
    });

    it('rejects --connect-tool when storageState or origin restrictions block switching to extension', async () => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-close-tabs-connect-'));
      try {
        const stateFile = path.join(stateDir, 'auth.json');
        fs.writeFileSync(stateFile, JSON.stringify({ cookies: [], origins: [] }));
        const { stderr: stateStderr } = await collectFailure(['--connect-tool', '--storage-state', stateFile, '--close-tabs-on-disconnect']);
        expect(stateStderr).toContain('--close-tabs-on-disconnect cannot reach the extension provider with a storage state');

        const { stderr: originStderr } = await collectFailure(['--connect-tool', '--allowed-origins', 'example.com', '--close-tabs-on-disconnect']);
        expect(originStderr).toContain('--close-tabs-on-disconnect cannot reach the extension provider with origin restrictions');
      } finally {
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    });

    it.each([['--extension'], ['--connect-tool']])('accepts --close-tabs-on-disconnect with %s', mode => {
      const output = runCLI(`${mode} --close-tabs-on-disconnect list-tools`);
      expect(output).toContain('browser_navigate');
    });
  });

  describe('createConnection closeTabsOnDisconnect guard', () => {
    it('rejects a config with closeTabsOnDisconnect: true', async () => {
      await expect(createConnection({ closeTabsOnDisconnect: true }))
          .rejects.toThrow(/closeTabsOnDisconnect is only applied by the CLI's extension mode/);
    });

    it('constructs a server when closeTabsOnDisconnect is false', async () => {
      const server = await createConnection({ closeTabsOnDisconnect: false });
      await server.close();
    });
  });
  describe('browser session handles across handshake-free requests in proxy modes', () => {
    // Each handshake-free POST builds a fresh proxy backend with a fresh
    // inner BrowserServerBackend. With a request-local registry, the handle
    // minted by the first POST was unknown to the second one (and disposed
    // when its response closed); the registry must be process-scoped, exactly
    // like the direct startMCPServer path.
    async function startServer(args: string[]) {
      // Match the HTTP harness's IPv4 loopback address: IPv6 localhost may
      // miss an environment proxy's NO_PROXY matching in Node's fetch.
      const child = spawn(process.execPath, [...cliArgs, ...args, '--host', '127.0.0.1', '--port', '0'], { stdio: 'pipe' });
      let stderr = '';
      const url = await new Promise<string>((resolve, reject) => {
        // The timeout must kill the child: the test's finally-cleanup only
        // sees a child once startServer has returned, so a server that never
        // announced its URL would otherwise keep running — and holding its
        // port — for the rest of the test run.
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`server did not start:\n${stderr}`));
        }, 25_000);
        child.stderr.on('data', (data: Buffer) => {
          stderr += data.toString();
          const match = stderr.match(/Listening on (http:\S+)/);
          if (match) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        // No kill needed here: 'close' only fires once the child has already
        // exited and its stdio streams are closed.
        child.on('close', () => {
          clearTimeout(timer);
          reject(new Error(`server exited early:\n${stderr}`));
        });
      });
      return { child, url };
    }

    async function callTool(url: string, id: number, name: string, args: Record<string, unknown>) {
      const response = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      const messages = response.headers.get('content-type')?.includes('application/json')
        ? [JSON.parse(text)]
        : text.split('\n\n')
            .map(chunk => chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice('data: '.length)).join(''))
            .filter(Boolean)
            .map(data => JSON.parse(data));
      const message = messages.find(m => m.id === id);
      expect(message?.error).toBeUndefined();
      expect(message?.result).toBeDefined();
      return message.result;
    }

    it.each([{ mode: [] }, { mode: ['--connect-tool'] }, { mode: ['--extension'] }, { mode: ['--vscode'] }])('enforces tool policy on separate handshake-free requests in $mode', async ({ mode }) => {
      const { child, url } = await startServer([...mode, '--allowed-tools', 'browser_pdf_save', '--blocked-tools', 'browser_connect,browser_navigate,browser_session_open']);
      const rpc = async (id: number, method: string, params: object) => {
        const response = await fetch(`${url}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        expect(response.status).toBe(200);
        const body = await response.text();
        const messages = response.headers.get('content-type')?.includes('application/json')
          ? [JSON.parse(body)]
          : body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
        return messages.find(message => message.id === id);
      };
      try {
        const listed = await rpc(1, 'tools/list', {});
        expect(listed.error).toBeUndefined();
        const names = listed.result.tools.map((tool: { name: string }) => tool.name);
        expect(names).toContain('browser_pdf_save');
        expect(names).toContain('browser_snapshot');
        for (const [index, name] of ['browser_connect', 'browser_navigate', 'browser_session_open'].entries()) {
          expect(names).not.toContain(name);
          const called = await rpc(index + 2, 'tools/call', { name, arguments: { browserSessionId: 'unknown' } });
          expect(called.error).toMatchObject({ code: -32602, message: expect.stringContaining('not found') });
        }
      } finally {
        child.kill('SIGTERM');
      }
    });

    // A browser_connect switch must survive the response that carried it:
    // handshake-free POSTs are each served by a throwaway proxy backend, so
    // without a process-scoped selection the switch reported success while
    // the very next request silently ran on the default provider again.
    it('--connect-tool keeps a browser_connect switch in force for later handshake-free POSTs', async () => {
      const { child, url } = await startServer(['--connect-tool']);
      try {
        const switched = await callTool(url, 1, 'browser_connect', { name: 'extension' });
        expect(switched.isError).not.toBe(true);

        // The extension provider vetoes separate browser sessions; before
        // the fix this call ran on the default provider and minted a handle.
        const vetoed = await callTool(url, 2, 'browser_session_open', {});
        expect(vetoed.isError).toBe(true);
        expect(JSON.stringify(vetoed.content)).toContain('browser you are already running');

        // Switching back re-enables the default provider for later requests.
        const back = await callTool(url, 3, 'browser_connect', { name: 'default' });
        expect(back.isError).not.toBe(true);
        const opened = await callTool(url, 4, 'browser_session_open', {});
        expect(opened.isError).not.toBe(true);
        const browserSessionId = JSON.stringify(opened).match(/bs_[0-9a-f-]+/)?.[0];
        expect(browserSessionId).toBeTruthy();
        await callTool(url, 5, 'browser_session_close', { browserSessionId });
      } finally {
        child.kill('SIGTERM');
      }
    });

    it('--vscode keeps a browser_connect switch in force for later handshake-free POSTs', async () => {
      const { child, url } = await startServer(['--vscode']);
      try {
        // The switch spawns the child provider and handshakes with it; no
        // browser operation runs, so the dead connection string is fine.
        const switched = await callTool(url, 1, 'browser_connect', { connectionString: 'ws://127.0.0.1:9/never-connected', lib: 'playwright' });
        expect(switched.isError).not.toBe(true);

        // Session-less traffic runs on the switched provider, whose dead
        // connection string surfaces on the first browser operation; before
        // the process-scoped selection fix this request silently reverted to
        // the default provider (and launched a real browser).
        const navigated = await callTool(url, 2, 'browser_navigate', { url: 'data:text/html,<p>hi</p>' });
        expect(navigated.isError).toBe(true);
        expect(JSON.stringify(navigated.content)).toContain('127.0.0.1:9');

        // The session tools are host-scoped: even while switched, the handle
        // is minted by the default provider's registry at the host — the
        // switched child could neither mint one (its factory vetoes
        // sessions) nor resolve one minted before the switch.
        const opened = await callTool(url, 3, 'browser_session_open', {});
        expect(opened.isError).not.toBe(true);
        const browserSessionId = JSON.stringify(opened).match(/bs_[0-9a-f-]+/)?.[0];
        expect(browserSessionId).toBeTruthy();

        // Disconnecting re-enables the default provider for later requests...
        const back = await callTool(url, 4, 'browser_connect', {});
        expect(back.isError).not.toBe(true);
        // ...and the handle minted while switched still resolves at the host.
        const closed = await callTool(url, 5, 'browser_session_close', { browserSessionId });
        expect(closed.isError).not.toBe(true);
        expect(JSON.stringify(closed.content)).toContain(browserSessionId);
      } finally {
        child.kill('SIGTERM');
      }
    });

  });

  describe('subcommand --help flags', () => {
    it('list-tools accepts --help', () => {
      const output = runCLI('list-tools --help');
      expect(output).toContain('List available MCP tools');
    });

    it('interactive accepts --help', () => {
      const output = runCLI('interactive --help');
      expect(output).toContain('Start an interactive REPL');
    });
  });
});
