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

import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { resolveConfig } from '../src/config.js';
import { connectToolProviders } from '../src/connectToolProviders.js';

import type { ChildProcess } from 'node:child_process';
import type { Browser, BrowserServer } from 'playwright';

const rootDir = path.resolve(import.meta.dirname, '..');
const page = `data:text/html,${encodeURIComponent(`<button>Go</button><ul>${Array.from({ length: 20 }, (_, index) => `<li>Item ${index}</li>`).join('')}</ul>`)}`;

let server: BrowserServer | undefined;
let child: ChildProcess | undefined;
let browser: Browser | undefined;

beforeAll(() => {
  execFileSync(process.execPath, [path.join(rootDir, 'node_modules/typescript/bin/tsc'), '--project', path.join(rootDir, 'tsconfig.json')]);
});

afterEach(async () => {
  const running = child;
  if (running?.exitCode === null) {
    const exited = new Promise(resolve => running.once('exit', resolve));
    running.kill('SIGTERM');
    await exited;
  }
  child = undefined;
  await server?.close();
  server = undefined;
  await browser?.close();
  browser = undefined;
});

async function startHttp(mode: string): Promise<string> {
  const started = spawn(process.execPath, [path.join(rootDir, 'cli.js'), mode, '--headless', '--host', '127.0.0.1', '--port', '0', '--timeout-settle', '50'], { stdio: ['ignore', 'ignore', 'pipe'] });
  child = started;
  let stderr = '';
  return await new Promise<string>((resolve, reject) => {
    started.once('exit', code => reject(new Error(`server exited with ${code}: ${stderr}`)));
    started.stderr.on('data', chunk => {
      stderr += String(chunk);
      const url = /Listening on (http:\/\/\S+)/.exec(stderr)?.[1];
      if (url)
        resolve(new URL('/mcp', url).toString());
    });
  });
}

async function statelessCall(endpoint: string, name: string, args: Record<string, unknown>): Promise<string> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.text();
  const message = JSON.parse(body.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? body);
  const text = (message.result?.content ?? []).filter((item: { type: string }) => item.type === 'text').map((item: { text: string }) => item.text).join('\n');
  expect(message.result?.isError, body).not.toBe(true);
  return text;
}

it('never diffs a stateless request against a snapshot only another request received after a --vscode provider switch', async () => {
  server = await chromium.launchServer();
  const endpoint = await startHttp('--vscode');
  await statelessCall(endpoint, 'browser_connect', { connectionString: server.wsEndpoint(), lib: 'playwright' });
  expect(await statelessCall(endpoint, 'browser_navigate', { url: page })).toContain('- Page Snapshot:\n');
  const pressed = await statelessCall(endpoint, 'browser_press_key', { key: 'Escape' });
  expect(pressed).not.toContain('(incremental)');
  expect(pressed).toContain('Item 7');
}, 60_000);

it('keeps snapshot baselines for the one client of a stateful --vscode provider switch', async () => {
  server = await chromium.launchServer();
  const client = new Client({ name: 'vitest', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(rootDir, 'cli.js'), '--vscode', '--headless', '--timeout-settle', '50'] }));
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return (result.content as { type: string, text: string }[]).map(item => item.text).join('\n');
    };
    await call('browser_connect', { connectionString: server.wsEndpoint(), lib: 'playwright' });
    expect(await call('browser_navigate', { url: page })).toContain('- Page Snapshot:\n');
    expect(await call('browser_press_key', { key: 'Escape' })).toContain('(incremental)');
  } finally {
    await client.close();
  }
}, 60_000);

it.each([
  { sharedAcrossClients: true, incremental: false },
  { sharedAcrossClients: false, incremental: true },
])('gives --connect-tool providers snapshot baselines only when one client owns them: %j', async ({ sharedAcrossClients, incremental }) => {
  browser = await chromium.launch();
  const launched = browser;
  const factory = {
    createContext: async () => {
      const context = await launched.newContext();
      return { browserContext: context, close: () => context.close() };
    },
  };
  const providers = connectToolProviders(await resolveConfig({ timeouts: { settle: 50 } }), factory, factory)(false, sharedAcrossClients);
  for (const provider of providers) {
    const client = new Client({ name: 'vitest', version: '1' });
    await client.connect(await provider.connect());
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        return (result.content as { type: string, text: string }[]).map(item => item.text).join('\n');
      };
      expect(await call('browser_navigate', { url: page })).toContain('- Page Snapshot:\n');
      expect(await call('browser_press_key', { key: 'Escape' }), provider.name).toContain(incremental ? '(incremental)' : 'Item 7');
    } finally {
      await client.close();
    }
  }
}, 60_000);
