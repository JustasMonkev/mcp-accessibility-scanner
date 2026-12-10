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
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { allTools } from '../../src/tools.js';

const runner = path.resolve('.codex/run-mcp-tool-loop.mjs');
let fixtureDir: string;
let binary: string;
const fixture = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
const mode = process.env.LUNA_CASE;
const invocationFile = process.env.LUNA_INVOCATION_FILE;
if (invocationFile)
  fs.appendFileSync(invocationFile, JSON.stringify(args) + '\n');
if (args[0] === 'login' && args[1] === 'status') {
  if (mode === 'auth-hang')
    setInterval(() => {}, 1000);
  else if (mode === 'auth-logged-out') {
    console.error('Not logged in');
    process.exitCode = 1;
  } else {
    console.log('Logged in using test credentials');
  }
} else if (args.includes('--help')) {
  if (mode === 'preflight-hang')
    setInterval(() => {}, 1000);
  else
    console.log('--ignore-user-config --ephemeral --json --model --sandbox --output-schema --output-last-message');
} else {
  if (args[args.indexOf('--model') + 1] !== 'gpt-6-luna' ||
      args[args.indexOf('--sandbox') + 1] !== 'read-only' ||
      !args.includes('model_reasoning_effort="xhigh"')) process.exit(9);
  const mcpPrefix = 'mcp_servers.mcp-accessibility-scanner.args=';
  const mcpArgs = JSON.parse(args.find(arg => arg.startsWith(mcpPrefix)).slice(mcpPrefix.length));
  const installEnabled = mcpArgs[mcpArgs.indexOf('--caps') + 1] === 'install';
  if (installEnabled !== (mode === 'install')) process.exit(9);
  const final = args[args.indexOf('--output-last-message') + 1];
  const prompt = args.at(-1);
  const emit = event => console.log(JSON.stringify(event));
  const call = (id, tool, status = 'completed') => ({type:'item.completed', item:{id, type:'mcp_tool_call', server:'mcp-accessibility-scanner', tool, status, result:{content:[]}}});
  fs.writeFileSync(process.env.LUNA_PID_FILE, String(process.pid));
  if (process.env.LUNA_CHILDREN_FILE)
    fs.appendFileSync(process.env.LUNA_CHILDREN_FILE, process.pid + '\n');
  if (mode === 'hang' || mode === 'log-error') {
    process.on('SIGTERM', () => {});
    process.on('SIGINT', () => {});
    console.error('test log');
    setInterval(() => {}, 1000);
  } else {
    const targetTool = mode === 'fixture-audit' ? 'audit_site' : mode === 'install' ? 'browser_install' : 'browser_navigate';
    const finish = () => {
      if (mode === 'startup-warning') emit({type:'item.completed',item:{type:'error',message:'Ignoring malformed agent role definition: local role'}});
      emit({type:'turn.started'});
      if (mode === 'reconnecting') emit({type:'error',message:'Reconnecting... 1/5'});
      if (mode !== 'no-call') {
        emit(call('target', 'browser_navigate'));
        if (targetTool !== 'browser_navigate') emit(call('target-extra', targetTool));
      }
      if (mode === 'other-failure') emit(call('verify', 'browser_evaluate', 'failed'));
      if (mode === 'incomplete') emit({type:'item.started',item:{id:'unfinished',type:'mcp_tool_call',server:'mcp-accessibility-scanner',tool:'browser_evaluate',status:'in_progress'}});
      if (mode === 'tool-error') { const event=call('err','browser_evaluate'); event.item.result.isError=true; emit(event); }
      if (mode === 'global-error') emit({type:'item.completed',item:{type:'error',message:'Model failed'}});
      if (mode === 'top-level-error') emit({type:'error',message:'Fatal connection error'});
      if (mode === 'terminal-reconnecting') {
        emit({type:'error',message:'Reconnecting... 5/5'});
        emit({type:'turn.failed',error:{message:'Connection retries exhausted'}});
      }
      if (mode === 'bad-log') console.log('{broken');
      if (mode !== 'no-completion' && mode !== 'terminal-reconnecting') emit({type:'turn.completed'});
      fs.writeFileSync(final, JSON.stringify({status:(mode === 'model-fail' || mode === 'parallel-fail') ? 'FAIL':'PASS', tool:targetTool, evidence: mode === 'bad-result' ? {} : mode === 'fixture-audit' ? 'Scanned pages: 1; Errored pages: 0' : 'Observed target result'}));
      if (mode === 'nonzero') process.exitCode=1;
    };
    if (mode === 'fixture-audit') {
      const url = prompt.match(/http:\/\/127\.0\.0\.1:\d+\/audit-site/)?.[0];
      if (!url) {
        console.error('fixture URL was not substituted');
        process.exitCode = 1;
      } else {
        fs.writeFileSync(process.env.LUNA_URL_FILE, url);
        http.get(url, response => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', chunk => body += chunk);
          response.on('end', () => {
            if (response.statusCode !== 200 || !body.includes('Luna audit fixture')) {
              console.error('fixture response was not usable');
              process.exitCode = 1;
            } else {
              finish();
            }
          });
        }).on('error', error => {
          console.error(error.message);
          process.exitCode = 1;
        });
      }
    } else if (mode.startsWith('parallel')) {
      const dir = mcpArgs[mcpArgs.indexOf('--output-dir') + 1];
      fs.appendFileSync(process.env.LUNA_EVENTS_FILE, JSON.stringify({type: 'start', dir}) + '\n');
      // Hold the first wave until every admitted process has reported its start.
      const expected = Number(process.env.LUNA_FIRST_WAVE);
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        const events = fs.readFileSync(process.env.LUNA_EVENTS_FILE, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        if (events.filter(event => event.type === 'start').length < expected && Date.now() < deadline)
          return;
        clearInterval(timer);
        fs.appendFileSync(process.env.LUNA_EVENTS_FILE, JSON.stringify({type: 'end', dir}) + '\n');
        finish();
      }, 10);
    } else {
      finish();
    }
  }
}
`;

beforeAll(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-harness-test-'));
  binary = path.join(fixtureDir, 'codex.cjs');
  fs.writeFileSync(binary, fixture, { mode: 0o755 });
});
afterAll(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

let runs = 0;

async function run(mode: string, args: string[] = [], cancel = false, extraEnv: Record<string, string> = {}) {
  const pidFile = path.join(fixtureDir, `${mode}-${++runs}.pid`);
  const defaultOnly = args.includes('--only') ? [] : ['--only', 'browser_navigate'];
  // Node kills a runner that is still going after 10 seconds, so a hung run fails instead of stalling the suite.
  const child = spawn(process.execPath, [runner, ...defaultOnly, ...args], {
    env: { ...process.env, CODEX_BIN: binary, MCP_HARNESS_RESULTS_DIR: fixtureDir, LUNA_CASE: mode, LUNA_PID_FILE: pidFile, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
  let output = '';
  child.stdout.on('data', data => output += data.toString());
  child.stderr.on('data', data => output += data.toString());
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    if (cancel) {
      // Interrupt once the fake CLI has started (and, for parallel runs, both children have).
      await vi.waitFor(() => {
        expect(fs.existsSync(pidFile)).toBe(true);
        if (extraEnv.LUNA_CHILDREN_FILE)
          expect(fs.readFileSync(extraEnv.LUNA_CHILDREN_FILE, 'utf8').trim().split('\n')).toHaveLength(2);
      }, { timeout: 10_000, interval: 100 });
      child.kill('SIGINT');
    }
    const code = await closed;
    return { code, output, pid: fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : undefined };
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    const results = output.match(/Results directory: (.+)/)?.[1];
    if (results && path.dirname(results) === path.join(fixtureDir, 'mcp-tool-loop-results'))
      fs.rmSync(results, { recursive: true, force: true });
  }
}

// The fake executable uses a POSIX shebang and signal handling, not a Windows launcher.
describe.skipIf(process.platform === 'win32')('Luna harness CLI', () => {
  it('covers every core tool and the optional install tool exactly once', () => {
    const prompts = fs.readFileSync(path.resolve('.codex/mcp-tool-prompts.tsv'), 'utf8')
        .split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'));
    const names = prompts.map(line => line.split('\t')[0]);
    const expected = allTools.filter(tool => tool.capability.startsWith('core') || tool.capability === 'install')
        .map(tool => tool.schema.name);
    expect(names.toSorted()).toEqual(expected.toSorted());
  });
  it.each(['success', 'startup-warning', 'reconnecting'])('accepts a real successful tool trace: %s', async mode => {
    const result = await run(mode);
    expect(result.output).toContain('Passed: 1');
    expect(result.code).toBe(0);
  });

  it('bounds concurrent prompts, isolates their outputs, and drains the admitted wave on fail-fast', async () => {
    const promptsPath = path.join(fixtureDir, 'parallel.tsv');
    const eventsPath = path.join(fixtureDir, 'parallel-events.jsonl');
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 4 }), fc.boolean(),
        async (tasks, concurrency, failFast) => {
          fs.writeFileSync(promptsPath, Array.from({ length: tasks }, () => 'browser_navigate\trequired\tNavigate.').join('\n'));
          fs.writeFileSync(eventsPath, '');
          const firstWave = Math.min(concurrency, tasks);
          const completed = failFast ? firstWave : tasks;
          const args = ['--prompts', promptsPath, '--concurrency', String(concurrency)];
          if (failFast)
            args.push('--fail-fast');
          const result = await run(failFast ? 'parallel-fail' : 'parallel', args, false,
              { LUNA_EVENTS_FILE: eventsPath, LUNA_FIRST_WAVE: String(firstWave) });
          expect(result.code).toBe(failFast ? 1 : 0);
          expect(result.output).toContain(failFast ? `Failed: ${completed}` : `Passed: ${completed}`);

          const active = new Set<string>();
          const started = new Set<string>();
          let peak = 0;
          for (const line of fs.readFileSync(eventsPath, 'utf8').trim().split('\n')) {
            const event = JSON.parse(line);
            if (event.type === 'start') {
              expect(started.has(event.dir)).toBe(false);
              started.add(event.dir);
              active.add(event.dir);
              peak = Math.max(peak, active.size);
            } else {
              expect(active.delete(event.dir)).toBe(true);
            }
          }
          expect(peak).toBe(firstWave);
          expect(started.size).toBe(completed);
          expect(active.size).toBe(0);
        }), { numRuns: 8, examples: [[5, 2, true], [5, 2, false], [1, 4, true]] });
  });

  it('enables the install capability only for the install prompt', async () => {
    const result = await run('install', ['--only', 'browser_install']);
    expect(result.output).toContain('Passed: 1');
    expect(result.code).toBe(0);
  });

  it.each(['no-call', 'other-failure', 'incomplete', 'tool-error', 'global-error', 'top-level-error', 'terminal-reconnecting', 'bad-log', 'no-completion', 'bad-result', 'model-fail', 'nonzero'])('rejects false PASS: %s', async mode => {
    const result = await run(mode);
    expect(result.output).toContain('Failed: 1');
    expect(result.code).toBe(1);
  });

  it.each([false, true])('kills a resistant child on timeout/cancel: cancel=%s', async cancel => {
    const result = await run('hang', ['--timeout', cancel ? '60' : '1'], cancel);
    expect(result.code).toBe(cancel ? 130 : 1);
    expect(result.output).toContain(cancel ? 'Interrupted' : 'TIMEOUT');
    expect(result.pid).toBeDefined();
    expect(() => process.kill(result.pid!, 0)).toThrow();
  });

  it.each([false, true])('cleans up every parallel child on timeout/cancel: cancel=%s', async cancel => {
    const promptsPath = path.join(fixtureDir, 'parallel-timeout.tsv');
    const childrenPath = path.join(fixtureDir, `parallel-pids-${cancel}.txt`);
    fs.writeFileSync(promptsPath, 'browser_navigate\trequired\tNavigate.\nbrowser_navigate\trequired\tNavigate.\n');
    const result = await run('hang', ['--prompts', promptsPath, '--concurrency', '2', '--timeout', cancel ? '60' : '1'], cancel, { LUNA_CHILDREN_FILE: childrenPath });
    expect(result.code).toBe(cancel ? 130 : 1);
    expect(result.output).toContain(cancel ? 'Interrupted' : 'Failed: 2');
    const pids = fs.readFileSync(childrenPath, 'utf8').trim().split('\n').map(Number);
    expect(pids).toHaveLength(2);
    for (const pid of pids)
      expect(() => process.kill(pid, 0)).toThrow();
  });

  it('bounds a hung CLI preflight', async () => {
    const result = await run('preflight-hang');
    expect(result.code).toBe(2);
    expect(result.output).toContain('within 5 seconds');
  });

  it('rejects a missing CLI before login status', async () => {
    const result = await run('success', [], false, { CODEX_BIN: path.join(fixtureDir, 'missing-codex') });
    expect(result.code).toBe(2);
    expect(result.output).toContain('Codex CLI not found in PATH');
    expect(result.pid).toBeUndefined();
  });

  it.each(['auth-logged-out', 'auth-hang'])('runs bounded login status before prompts: %s', async mode => {
    const invocationFile = path.join(fixtureDir, `${mode}-invocations.jsonl`);
    const result = await run(mode, [], false, { LUNA_INVOCATION_FILE: invocationFile });
    expect(result.code).toBe(2);
    expect(result.output).toContain(mode === 'auth-hang' ? 'within 5 seconds' : 'login status failed');
    const invocations = fs.readFileSync(invocationFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(invocations).toEqual([['exec', '--help'], ['login', 'status']]);
  });

  it('uses a loopback audit fixture and closes it after the run', async () => {
    const promptsPath = path.join(fixtureDir, 'fixture-prompts.tsv');
    const urlFile = path.join(fixtureDir, 'fixture-url.txt');
    fs.writeFileSync(promptsPath, 'audit_site\trequired\tUse __FIXTURE_URL__ and report one scanned page and zero errors.\n');
    const result = await run('fixture-audit', ['--only', 'audit_site', '--prompts', promptsPath], false, { LUNA_URL_FILE: urlFile });
    expect(result.code).toBe(0);
    expect(result.output).toContain('Passed: 1');
    const url = fs.readFileSync(urlFile, 'utf8');
    expect(new URL(url).hostname).toBe('127.0.0.1');
    await expect(new Promise<void>((resolve, reject) => {
      const request = http.get(url, () => reject(new Error('fixture server is still listening')));
      request.once('error', () => resolve());
      request.setTimeout(500, () => {
        request.destroy();
        reject(new Error('fixture server did not close'));
      });
    })).resolves.toBeUndefined();
  });

  it('kills the child when writing a log fails', async () => {
    const preload = path.join(fixtureDir, 'disk-error.cjs');
    fs.writeFileSync(preload, `const fs = require('node:fs'); const { Writable } = require('node:stream'); const original = fs.createWriteStream;
fs.createWriteStream = (file, ...args) => String(file).endsWith('.stderr') ? new Writable({write(chunk, encoding, done) {done(new Error('simulated disk full'));}}) : original(file, ...args);`);
    const result = await run('log-error', [], false, { NODE_OPTIONS: `--require=${preload}` });
    expect(result.code).toBe(1);
    expect(result.output).toContain('CLI_ERROR');
    expect(result.pid).toBeDefined();
    expect(() => process.kill(result.pid!, 0)).toThrow();
  });

  it.each([['--concurrency'], ['--concurrency', '0'], ['--concurrency', '1.5'], ['--only'], ['--timeout', '0']])('rejects invalid options: %j', async (...args) => {
    const result = await run('success', args);
    expect(result.code).toBe(2);
    expect(result.pid).toBeUndefined();
  });

  it('enforces the same Node timer range for CLI and environment timeouts', async () => {
    const limit = 2 ** 31 - 1;
    await fc.assert(fc.asyncProperty(fc.constantFrom('cli', 'env'), fc.integer({ min: -1000, max: 1000 }), async (source, offset) => {
      const value = String((limit + offset) / 1000);
      const result = await run('success', source === 'cli' ? ['--timeout', value] : [], false,
          source === 'env' ? { EXEC_TIMEOUT_SECONDS: value } : {});
      if (offset <= 0) {
        expect(result.code).toBe(0);
        expect(result.output).toContain('Passed: 1');
      } else {
        expect(result.code).toBe(2);
        expect(result.output).toContain('Node timer limit');
        expect(result.pid).toBeUndefined();
      }
      expect(result.output).not.toContain('TimeoutOverflowWarning');
    }), { examples: [['cli', 0], ['cli', 1], ['env', 0], ['env', 1]], numRuns: 8 });
  });
});
