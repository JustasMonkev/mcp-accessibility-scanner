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
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/client';
import { describe, it } from 'vitest';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { resolveConfig } from '../src/config.js';
import { createConnection } from '../src/index.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';
import { wrapInProcess } from '../src/mcp/server.js';
import { VSCodeBrowserContextFactory } from '../src/vscode/browserContextFactory.js';
import { listWebMCPTools } from '../src/webmcp.js';
import type * as playwrightModule from 'playwright';
import type { BrowserContext } from 'playwright';
import type { Tab } from '../src/tab.js';
import type { Response } from '../src/response.js';

function modalHarness(event?: string) {
  const page = Object.assign(new EventEmitter(), {
    frames: () => [frame],
    isClosed: () => false,
    setDefaultNavigationTimeout: () => {},
    setDefaultTimeout: () => {},
  });
  // Each fixture is its own document; a shared marker would share pending calls.
  const documentId = randomUUID();
  const frame = {
    url: () => 'https://example.test', isDetached: () => false,
    evaluate: async (_fn: unknown, argument: unknown) => {
      if (argument && typeof argument === 'object' && 'expected' in argument) {
        if (event)
          page.emit(event);
        return new Promise(() => {});
      }
      // Discovery transfers the listing as one bounded string.
      return JSON.stringify({ timeOrigin: 1, documentId, tools: [{ name: 'prepare', title: 'Prepare audit state', description: '', inputSchema: { type: 'object' } }] });
    },
  };
  // SAFETY: only these page and tab operations are used by the adapter.
  const tab = { page, context: {}, modalStates: () => [], operationTimeout: () => 30, isCurrentTab: () => true } as unknown as Tab;
  const errors: string[] = [];
  const results: string[] = [];
  // SAFETY: invocation writes through these two Response methods only.
  const response = { addError: (value: string) => errors.push(value), addResult: (value: string) => results.push(value) } as unknown as Response;
  return { page, tab, response, errors, results };
}

describe('WebMCP follow-up review regressions', () => {
  it('attaches a custom shared context before its first tools/list', async () => {
    const page = Object.assign(new EventEmitter(), {
      frames: () => [],
      isClosed: () => false,
      setDefaultNavigationTimeout: () => {},
      setDefaultTimeout: () => {},
    });
    let opened = 0;
    const browserContext = Object.assign(new EventEmitter(), {
      pages: () => [],
      newPage: async () => {
        ++opened;
        browserContext.emit('page', page);
        return page;
      },
      close: async () => {},
    });
    // SAFETY: this fixture implements only the BrowserContext surface reached by initial listing.
    const server = await createConnection({}, async () => browserContext as unknown as BrowserContext);
    const client = new Client({ name: 'custom-context-test', version: '1' });
    try {
      await client.connect(new InProcessTransport(server));
      await client.listTools();
      assert.equal(opened, 1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('attaches the VS Code provider before its first tools/list', async () => {
    const { page } = modalHarness();
    const browserContext = Object.assign(new EventEmitter(), { pages: () => [page] });
    const browser = { contexts: () => [browserContext], close: async () => {} };
    const config = await resolveConfig({});
    // SAFETY: these fixtures implement only the connected browser surfaces reached by initial listing.
    const playwright = { chromium: { connect: async () => browser } } as unknown as typeof playwrightModule;
    const factory = new VSCodeBrowserContextFactory(config, playwright, 'ws://127.0.0.1:1234/');
    const client = new Client({ name: 'vscode-context-test', version: '1' });
    try {
      await client.connect(await wrapInProcess(new BrowserServerBackend(config, factory)));
      const tools = (await client.listTools()).tools.filter(tool => tool.name.startsWith('webmcp_'));
      assert.equal(tools.length, 1);
    } finally {
      await client.close();
    }
  });

  it('preserves a nonempty built-in list before initialization', async () => {
    const staticTools = [{ name: 'browser_snapshot', inputSchema: { type: 'object' } }];
    // SAFETY: mirrors pre-initialize fields; no browser or registry exists yet.
    const backend = Object.assign(Object.create(BrowserServerBackend.prototype), {
      _tools: [], _toolsByName: new Map(), _mcpTools: staticTools,
      _context: undefined, _sessionRegistry: undefined,
    }) as BrowserServerBackend;
    assert.deepEqual(await backend.listTools(), staticTools);
    await assert.rejects(backend.listTools({ _meta: { browserSessionId: 'bs_uninitialized' } }), /Initialize the browser backend/);
  });

  it('keeps the pre-init built-in catalog and declines session-specific discovery without attaching', async () => {
    const name = fc.stringMatching(/^tool_[a-z]{1,12}$/);
    await fc.assert(fc.asyncProperty(fc.uniqueArray(name, { maxLength: 8 }), fc.uuid(), async (names, id) => {
      const staticTools = names.map(name => ({ name, inputSchema: { type: 'object' } }));
      const backend = Object.assign(Object.create(BrowserServerBackend.prototype), { _mcpTools: staticTools }) as BrowserServerBackend;
      assert.deepEqual(await backend.listTools(), staticTools);
      await assert.rejects(backend.listTools({ _meta: { browserSessionId: `bs_${id}` } }), /Initialize the browser backend/);
    }), { numRuns: 16 });
  });

  it('advertises bounded top-level titles alongside legacy annotations', async () => {
    const { tab } = modalHarness();
    const [tool] = await listWebMCPTools(tab);
    assert.equal(tool.schema.title, 'Prepare audit state');
    assert.equal(tool.schema.title, tool.schema.annotations?.title);
  });

  it('a modal interrupts the action, identifies its handler, and removes both modal listeners', async () => {
    const event = fc.constantFrom('dialog', 'filechooser');
    await fc.assert(fc.asyncProperty(event, fc.array(event, { maxLength: 6 }), async (opener, existingListeners) => {
      const h = modalHarness(opener);
      for (const name of existingListeners)
        h.page.on(name, () => {});
      const [tool] = await listWebMCPTools(h.tab);
      const before = [h.page.listeners('dialog'), h.page.listeners('filechooser')];
      await tool.handle({}, h.response);
      assert.equal(h.results.length, 0);
      assert.match(h.errors.join(''), opener === 'dialog' ? /browser_handle_dialog/ : /browser_file_upload/);
      assert.deepEqual([h.page.listeners('dialog'), h.page.listeners('filechooser')], before);
    }), { numRuns: 12, examples: [['dialog', []], ['filechooser', ['dialog', 'filechooser']]] });
  });
});


describe('WebMCP aggregate discovery budget', () => {
  it('caps each frame catalog before transfer and preserves entries within its share', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 140 }), { minLength: 1, maxLength: 35 }), async sizes => {
      let transferred = 0;
      const budgets: number[] = [];
      const page = Object.assign(new EventEmitter(), { frames: () => frames, isClosed: () => false });
      const frames = sizes.map((size, index) => {
        const sandbox = vm.createContext({
          window: {}, navigator: {}, performance: { timeOrigin: index + 1 }, TextEncoder,
          document: { modelContext: { getTools: async () => Array.from({ length: size }, (_, tool) => ({
            name: `tool${tool}`, description: '', inputSchema: { type: 'object' },
          })) } },
        });
        return {
          url: () => 'https://example.test', isDetached: () => false,
          evaluate: async (fn: (...args: never[]) => unknown, budget: { tools: number }) => {
            budgets.push(budget.tools);
            const result: string = await vm.runInContext(`(${fn.toString()})`, sandbox)(budget);
            transferred += JSON.parse(result).tools.length;
            return result;
          },
        };
      });
      // SAFETY: exercises the production in-page collector and concurrency path with serializing frame fixtures.
      const tab = { page, context: {}, modalStates: () => [], isCurrentTab: () => true } as unknown as Tab;
      const tools = await listWebMCPTools(tab);
      const inspected = sizes.slice(0, 32);
      const expected = inspected.reduce((sum, count, index) => {
        const share = Math.floor(128 / inspected.length) + Number(index < 128 % inspected.length);
        return sum + Math.min(count, share);
      }, 0);
      assert.equal(transferred, expected);
      assert.equal(tools.length, expected);
      assert.equal(budgets.length, inspected.length);
      assert.equal(budgets.reduce((sum, count) => sum + count, 0), 128);
      assert.ok(Math.max(...budgets) - Math.min(...budgets) <= 1);
    }), { numRuns: 8, examples: [[[128, 128, 128]], [Array(32).fill(128)], [[0, 1, 140]]] });
  });
});
