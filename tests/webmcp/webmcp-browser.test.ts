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
import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it } from 'vitest';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/client';
import { contextFactory } from '../../src/browser/browserContextFactory.js';
import type { BrowserContextFactory } from '../../src/browser/browserContextFactory.js';
import { BrowserServerBackend } from '../../src/browserServerBackend.js';
import { resolveConfig } from '../../src/config.js';
import { wrapInProcess } from '../../src/mcp/server.js';
import { listWebMCPTools } from '../../src/webmcp.js';
import type { Tab } from '../../src/browser/tab.js';
import type { Response } from '../../src/response.js';

// Opt-in because the default unit suite must not require a browser download.
// This fixture verifies actual evaluate/serialization across Chromium using a
// deterministic WebMCP API fixture. It does not claim native WebMCP conformance.
const browserTests = process.env.WEBMCP_BROWSER_TEST === '1' ? describe : describe.skip;
browserTests('WebMCP browser boundary', () => {
  it('discovers, calls, isolates frames, retires stale names and bounds a hung page promise', async () => {
    const browser = await chromium.launch({ headless: true,
      executablePath: process.env.WEBMCP_BROWSER_EXECUTABLE_PATH || undefined,
      args: process.env.WEBMCP_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : [],
    });
    try {
      const page = await browser.newPage();
      await page.setContent('<h1>Audit setup</h1><iframe srcdoc="<h2>Widget</h2>"></iframe>');
      for (const [index, frame] of page.frames().entries()) {
        await frame.evaluate(({ index }) => {
          Object.defineProperty(document, 'modelContext', { configurable: true, value: {
            getTools: async () => [
              { name: 'prepare/a', description: `first-${index}`, inputSchema: { type: 'object' } },
              { name: 'prepare?a', description: `second-${index}`, inputSchema: { type: 'object' } },
              { name: 'hang', description: `hang-${index}`, inputSchema: { type: 'object' } },
            ],
            executeTool: async (tool: { name: string }, input: string) => {
              if (tool.name === 'hang') {
                document.documentElement.dataset.hangs = String(Number(document.documentElement.dataset.hangs ?? 0) + 1);
                return new Promise(() => {});
              }
              return JSON.stringify({ frame: index, name: tool.name, input: JSON.parse(input) });
            },
          } });
        }, { index });
      }
      const context = {};
      // SAFETY: the actual Page handles evaluation; only the surrounding Tab policy is a fixture.
      const tab = { page, context, modalStates: () => [], operationTimeout: () => 100,
        isCurrentTab: () => true, isClosed: () => page.isClosed() } as unknown as Tab;
      const tools = await listWebMCPTools(tab);
      assert.equal(tools.length, 6);
      assert.equal(new Set(tools.map(tool => tool.schema.name)).size, 6);
      const output: string[] = [];
      const errors: string[] = [];
      // SAFETY: invocation only uses these two Response methods.
      const response = { addResult: (value: string) => output.push(value), addError: (value: string) => errors.push(value) } as unknown as Response;
      const target = tools.find(tool => tool.schema.description?.endsWith('second-1'))!;
      await target.handle({ browserSessionId: 42, _meta: 'page input' }, response);
      assert.equal(errors.length, 0);
      assert.match(output[0], /"frame":1/);
      assert.match(output[0], /"browserSessionId":42/);
      assert.match(output[0], /"_meta":"page input"/);
      const hung = tools.find(tool => tool.schema.description?.endsWith('hang-0'))!;
      await hung.handle({}, response);
      assert.match(errors.pop()!, /timed out.*may still be running/);
      const cancellable = tools.find(tool => tool.schema.description?.endsWith('hang-1'))!;
      const controller = new AbortController();
      const pending = cancellable.handle({}, response, controller.signal);
      // Cancel once the page is running the call.
      await page.frames()[1].waitForFunction(() => document.documentElement.dataset.hangs === '1');
      controller.abort();
      await pending;
      assert.match(errors.pop()!, /cancelled/);
      await page.goto('about:blank');
      await target.handle({}, response);
      assert.match(errors.pop()!, /frame or active tab changed/);
      assert.deepEqual(await listWebMCPTools(tab), []);
    } finally {
      await browser.close();
    }
  });
});

browserTests('Native WebMCP over MCP', () => {
  it('lists and invokes registerTool registrations through the pinned browser and real MCP SDK', async () => {
    const browser = await chromium.launch({ headless: true,
      executablePath: process.env.WEBMCP_BROWSER_EXECUTABLE_PATH || undefined,
      args: ['--enable-features=WebMCP', ...(process.env.WEBMCP_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])],
    });
    const client = new Client({ name: 'native-webmcp-test', version: '1' });
    try {
      const browserContext = await browser.newContext();
      await browserContext.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Native WebMCP</h1><iframe src="/frame"></iframe>' }));
      // Prevent recursive frames while retaining same-origin native registration.
      await browserContext.route('http://localhost/frame', route => route.fulfill({ contentType: 'text/html', body: '<h2>Frame</h2>' }));
      const config = await resolveConfig({});
      const backend = new BrowserServerBackend(config, {
        createContext: async () => ({ browserContext, close: () => browserContext.close() }),
      });
      await client.connect(await wrapInProcess(backend));
      const navigation = await client.callTool({ name: 'browser_navigate', arguments: { url: 'http://localhost/' } });
      assert.notEqual(navigation.isError, true);
      const page = browserContext.pages()[0];
      for (const [index, frame] of page.frames().entries()) {
        await frame.evaluate(index => {
          type NativeContext = { registerTool: (tool: { name: string, description: string, inputSchema: { type: 'object', properties: Record<string, { type: 'number' | 'string' }>, required: string[] }, execute: (input: unknown) => Promise<unknown> }) => void };
          // SAFETY: these are the native experimental members absent from TypeScript's DOM declarations.
          const modelContext = (document as Document & { modelContext: NativeContext }).modelContext;
          let calls = 0;
          modelContext.registerTool({ name: 'native_echo', description: `native-frame-${index}`,
            inputSchema: { type: 'object', properties: { browserSessionId: { type: 'number' }, _meta: { type: 'string' } }, required: ['browserSessionId', '_meta'] },
            execute: async input => {
              ++calls;
              return { content: [{ type: 'text', text: `frame=${index};calls=${calls};type=${typeof input};${JSON.stringify(input)}` }] };
            },
          });
        }, index);
      }
      const tools = (await client.listTools()).tools.filter(tool => tool.name.startsWith('webmcp_'));
      assert.equal(tools.length, 2);
      const child = tools.find(tool => tool.description?.endsWith('native-frame-1'))!;
      const result = await client.callTool({ name: child.name, arguments: { browserSessionId: 42, _meta: 'page input' } });
      assert.notEqual(result.isError, true);
      const text = JSON.stringify(result.content);
      assert.ok(text.includes('page input'));
      assert.ok(text.includes('frame=1;'));
      assert.ok(text.includes('42'));
      assert.ok(text.includes('calls=1;type=object;'));
      const repeated = await client.callTool({ name: child.name, arguments: { browserSessionId: 43, _meta: 'second call' } });
      assert.notEqual(repeated.isError, true);
      assert.match(JSON.stringify(repeated.content), /calls=2;type=object;/);
      const byFrame = [tools.find(tool => tool.description?.endsWith('native-frame-0'))!, child];
      const callCounts = [0, 2];
      await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 1 }), fc.integer(), fc.stringMatching(/^[a-z]{1,15}$/), async (frame, value, label) => {
        const args = { browserSessionId: value, _meta: `marker-${label}` };
        const called = await client.callTool({ name: byFrame[frame].name, arguments: args });
        assert.notEqual(called.isError, true);
        const output = JSON.stringify(called.content);
        assert.ok(output.includes(`frame=${frame};calls=${++callCounts[frame]};type=object;`));
        assert.ok(output.includes(args._meta));
        assert.ok(output.includes(String(value)));
      }), { numRuns: 8 });
      await page.goto('http://localhost/next');
      const stale = await client.callTool({ name: child.name, arguments: { browserSessionId: 42, _meta: 'page input' } });
      assert.equal(stale.isError, true);
      assert.equal((await client.listTools()).tools.filter(tool => tool.name.startsWith('webmcp_')).length, 0);
    } finally {
      try {
        await client.close();
      } finally {
        await browser.close();
      }
    }
  }, 30000);
});


browserTests('Stateless shared-browser WebMCP', () => {
  it('lists and calls through fresh CDP connections without remapping frame identities', async () => {
    const reservation = net.createServer();
    await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const address = reservation.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const browser = await chromium.launch({ headless: true,
      executablePath: process.env.WEBMCP_BROWSER_EXECUTABLE_PATH || undefined,
      args: [`--remote-debugging-port=${port}`, '--enable-features=WebMCP', ...(process.env.WEBMCP_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])],
    });
    const clients: Client[] = [];
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Shared browser</h1>' }));
      await page.goto('http://localhost/');
      await page.evaluate(() => {
        // SAFETY: registerTool is the native experimental browser API, absent from lib.dom.d.ts.
        const modelContext = (document as Document & { modelContext: { registerTool: (tool: { name: string, description: string, execute: () => Promise<unknown> }) => void } }).modelContext;
        modelContext.registerTool({ name: 'shared_echo', description: 'shared document', execute: async () => ({ content: [{ type: 'text', text: 'shared-result' }] }) });
      });
      const config = await resolveConfig({ browser: { cdpEndpoint: `http://127.0.0.1:${port}` } });
      const originalFactory = contextFactory(config);
      const attachedContexts: Awaited<ReturnType<BrowserContextFactory['createContext']>>['browserContext'][] = [];
      const closed: Promise<void>[] = [];
      const factory: BrowserContextFactory = {
        sharedContext: originalFactory.sharedContext,
        createContext: async (...args) => {
          const result = await originalFactory.createContext(...args);
          attachedContexts.push(result.browserContext);
          let finishClose: () => void;
          closed.push(new Promise<void>(resolve => { finishClose = resolve; }));
          return { ...result, close: async () => {
            try { await result.close(); } finally { finishClose!(); }
          } };
        },
      };
      const connect = async () => {
        const client = new Client({ name: 'stateless-webmcp-test', version: '1' });
        clients.push(client);
        await client.connect(await wrapInProcess(new BrowserServerBackend(config, factory, undefined, { ephemeralDefaultContext: true })));
        return client;
      };
      const first = await connect();
      const [tool] = (await first.listTools()).tools.filter(tool => tool.name.startsWith('webmcp_'));
      assert.ok(tool, 'tools/list attaches to the configured existing shared browser');
      await first.close();
      await closed[0];
      const second = await connect();
      const [again] = (await second.listTools()).tools.filter(tool => tool.name.startsWith('webmcp_'));
      assert.equal(again.name, tool.name);
      assert.notEqual(attachedContexts[1], attachedContexts[0], 'a fresh CDP wrapper must preserve the document identity');
      await second.close();
      await closed[1];
      const third = await connect();
      const result = await third.callTool({ name: tool.name, arguments: {} });
      assert.notEqual(result.isError, true);
      assert.notEqual(attachedContexts[2], attachedContexts[1]);
      assert.match(JSON.stringify(result.content), /shared-result/);
      await page.goto('http://localhost/replaced');
      assert.equal((await third.callTool({ name: tool.name, arguments: {} })).isError, true);
    } finally {
      try {
        await Promise.all(clients.map(client => client.close()));
      } finally {
        await browser.close();
      }
    }
  }, 30000);
});
