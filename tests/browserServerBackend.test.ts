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

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { JsonSchemaType } from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { Context } from '../src/context.js';
import { BrowserSessionRegistry } from '../src/browserSessions.js';
import { resolveConfig } from '../src/config.js';
import { allTools } from '../src/tools.js';
import { Response } from '../src/response.js';
import { Tab } from '../src/tab.js';
import type { ToolCapability } from '../config.js';

const unusedFactory = {
  createContext: async () => {
    throw new Error('browser should not be launched in this test');
  },
} as any;

describe('BrowserServerBackend.callTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unknown tools with an InvalidParams protocol error', async () => {
    const config = await resolveConfig({});
    const backend = new BrowserServerBackend(config, unusedFactory);
    await expect(backend.callTool('does_not_exist', {}))
        .rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
  });

  it.each<[ToolCapability[] | undefined]>([
    [undefined], [[]], [['core']], [['pdf']],
  ])('does not expose or dispatch browser_install without install capability (%j)', async capabilities => {
    const config = await resolveConfig({ capabilities });
    const backend = new BrowserServerBackend(config, unusedFactory);
    const names = (await backend.listTools()).map(tool => tool.name);

    expect(names).not.toContain('browser_install');
    expect(names).toContain('browser_navigate');
    await expect(backend.callTool('browser_install', {}))
        .rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams, message: expect.stringContaining('not found') });
    await expect(backend.callTool('browser_install', { browserSessionId: 'another-session' }))
        .rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
  });

  it.each<ToolCapability>(['install', 'core-install'])('exposes browser_install when the operator enables %s', async capability => {
    const config = await resolveConfig({ capabilities: ['pdf', capability] });
    const backend = new BrowserServerBackend(config, unusedFactory);
    const names = (await backend.listTools()).map(tool => tool.name);

    expect(names).toContain('browser_install');
    expect(names).toContain('browser_pdf_save');
    expect(names).toContain('browser_navigate');
  });

  it('documents browserSessionId on every session-routed tool and keeps listed schemas strict', async () => {
    const tools = await new BrowserServerBackend(await resolveConfig({}), unusedFactory).listTools();
    for (const tool of tools.filter(tool => !['browser_session_open', 'browser_session_close'].includes(tool.name)))
      expect(tool.inputSchema.properties?.browserSessionId, tool.name).toEqual({ type: 'string', description: 'Optional browser session id; omit to use the default session.' });
    const request = tools.find(tool => tool.name === 'browser_network_request')!;
    const validate = new AjvJsonSchemaValidator().getValidator(request.inputSchema as JsonSchemaType);
    expect(validate({ index: 1, browserSessionId: 'bs_1' }).valid).toBe(true);
    for (const input of [{ index: 1, extra: true }, {}, { index: 1.5 }, { index: '1' }, { index: 1, browserSessionId: 1 }])
      expect(validate(input).valid, JSON.stringify(input)).toBe(false);
  });

  it('reports invalid tool input as a readable execution error', async () => {
    const config = await resolveConfig({});
    const backend = new BrowserServerBackend(config, unusedFactory);
    await expect(backend.callTool('browser_navigate', { url: 123 }))
        .rejects.toThrow(/Invalid input for tool "browser_navigate"/);
  });

  it.each([0, -1, 1.5])('rejects browser_find maxResults %s before invoking the handler', async maxResults => {
    const config = await resolveConfig({});
    const backend = new BrowserServerBackend(config, unusedFactory);
    const tool = allTools.find(candidate => candidate.schema.name === 'browser_find')!;
    const handle = vi.spyOn(tool, 'handle');

    await expect(backend.callTool('browser_find', { text: 'Target', maxResults }))
        .rejects.toThrow(/Invalid input for tool "browser_find"/);
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([{ offset: -1 }, { offset: 0.5 }, { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { outcome: 'pass' }, { ruleId: ' ' }])('rejects invalid findings lookup %j before dispatch', async invalid => {
    const backend = new BrowserServerBackend(await resolveConfig({}), unusedFactory);
    await expect(backend.callTool('get_scan_findings', { scanId: 'unknown', ruleId: 'image-alt', outcome: 'violation', ...invalid }))
        .rejects.toThrow('Invalid input');
  });

  it('rejects retention on a stateless default context rather than returning an immediately expired ID', async () => {
    const backend = new BrowserServerBackend(await resolveConfig({}), unusedFactory, undefined, { ephemeralDefaultContext: true });
    await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1' });
    try {
      await expect(backend.callTool('scan_page', { retainFindings: true })).rejects.toThrow('explicit browserSessionId');
    } finally {
      backend.serverClosed();
    }
  });

  it('does not wake an idle browser or inspect its tab for a findings lookup', async () => {
    const backend = new BrowserServerBackend(await resolveConfig({}), unusedFactory);
    await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1' });
    const resume = vi.spyOn(Context.prototype, 'resumeAfterIdle');
    const tab = vi.spyOn(Context.prototype, 'currentTab');
    try {
      const result = await backend.callTool('get_scan_findings', { scanId: 'unknown', ruleId: 'image-alt', outcome: 'violation' });
      expect(result.isError).toBe(true);
      expect(resume).not.toHaveBeenCalled();
      expect(tab).not.toHaveBeenCalled();
    } finally {
      backend.serverClosed();
    }
  });

  it('removes reserved output files when a tool fails', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-reservation-'));
    const tool = allTools.find(candidate => candidate.schema.name === 'browser_default_timeout')!;
    const originalHandle = tool.handle;
    try {
      tool.handle = async (context, _params, response) => {
        const filePath = await context.outputFile('reserved.json', true);
        response.deleteFileOnError(filePath);
        throw new Error('write failed');
      };
      const config = await resolveConfig({ outputDir });
      const backend = new BrowserServerBackend(config, unusedFactory);
      await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });

      const result = await backend.callTool('browser_default_timeout', { timeout: 30000 });

      expect(result.isError).toBe(true);
      expect(fs.existsSync(path.join(outputDir, 'reserved.json'))).toBe(false);
    } finally {
      tool.handle = originalHandle;
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('registers no session when the --save-session log cannot be created', async () => {
    // The session log used to be awaited only AFTER browser_session_open had
    // registered its Context: the rejection became an isError result carrying
    // no handle to close, so every retry accumulated another live session
    // until TTL reaping. The log must resolve before the handle is minted.
    const blockingFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-log-')), 'not-a-dir');
    fs.writeFileSync(blockingFile, '');
    const config = await resolveConfig({
      saveSession: true,
      // mkdir of the output directory fails with ENOTDIR under a plain file.
      outputDir: path.join(blockingFile, 'session-output'),
    });
    const registry = new BrowserSessionRegistry();
    const backend = new BrowserServerBackend(config, unusedFactory, registry);
    await backend.initialize({} as any, { name: 'vitest', version: '1.0.0' });

    const result = await backend.callTool('browser_session_open', {});
    expect(result.isError).toBe(true);
    expect((registry as any)._sessions.size).toBe(0);
  });

  it('logs a routed no-browser call made before the session launches a browser', async () => {
    // With --save-session, a routed call used to read context.sessionLog,
    // which is populated only when the session launches its browser. A
    // no-browser tool (browser_default_timeout) as the FIRST call in a fresh
    // explicit session therefore returned fine but never reached session.md.
    // The routed branch must resolve the session's log supplier — the opener
    // backend's async-once log — instead of reading the possibly-unset field.
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-routed-log-'));
    // Silence SessionLog.create()'s `Session: <folder>` announcement.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const config = await resolveConfig({ saveSession: true, outputDir });
      const registry = new BrowserSessionRegistry();
      const opener = new BrowserServerBackend(config, unusedFactory, registry);
      await opener.initialize({} as any, { name: 'vitest', version: '1.0.0' });
      const openResult = await opener.callTool('browser_session_open', {});
      expect(openResult.isError).not.toBe(true);
      const browserSessionId = (openResult.structuredContent as any).browserSessionId as string;

      // Route through a SECOND backend sharing the registry, as stateless
      // HTTP does: the call must land in the OPENER backend's log, not mint
      // one for the router.
      const router = new BrowserServerBackend(config, unusedFactory, registry);
      await router.initialize({} as any, { name: 'vitest', version: '1.0.0' });
      const result = await router.callTool('browser_default_timeout', { timeout: 30000, browserSessionId });
      expect(result.isError).not.toBe(true);

      // Flush the log's debounced buffer deterministically.
      const sessionLog = await (opener as any)._sessionLog;
      expect(sessionLog).toBeDefined();
      await (sessionLog)._flushEntries();
      await (sessionLog)._sessionFileQueue;

      const sessionFolders = fs.readdirSync(outputDir).filter(name => name.startsWith('session-'));
      // The routing backend minted no log of its own.
      expect(sessionFolders).toHaveLength(1);
      const sessionMd = fs.readFileSync(path.join(outputDir, sessionFolders[0], 'session.md'), 'utf-8');
      expect(sessionMd).toContain('browser_default_timeout');
      // Attributed to the session by label; the live bearer handle is never written.
      expect(sessionMd).toContain(`bs_redacted_${createHash('sha256').update(browserSessionId).digest('hex').slice(0, 8)}`);
      expect(sessionMd).not.toContain(browserSessionId);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('rejects tool calls before initialize with a clear error', async () => {
    const config = await resolveConfig({});
    const backend = new BrowserServerBackend(config, unusedFactory);
    for (const [name, args] of [
      ['browser_default_timeout', { timeout: 30000 }], ['browser_tabs', { action: 'list' }], ['browser_navigate', { url: 'about:blank' }],
    ] as const) {
      for (const browserSessionId of [undefined, 'bs_1']) {
        await expect(backend.callTool(name, { ...args, browserSessionId }))
            .rejects.toThrow(/Initialize the browser backend before running browser tools/);
      }
    }
  });
});

describe('BrowserServerBackend snapshot baselines', () => {
  const page = `data:text/html,${encodeURIComponent(`<button>Go</button><ul>${Array.from({ length: 20 }, (_, index) => `<li>Item ${index}</li>`).join('')}</ul>`)}`;
  let browser: Browser | undefined;
  const backends: BrowserServerBackend[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const backend of backends.splice(0))
      backend.serverClosed();
    await browser?.close();
    browser = undefined;
  });

  async function backend(registry?: BrowserSessionRegistry, options?: { ephemeralDefaultContext?: boolean, sharedAcrossClients?: boolean }, blockedTools?: string[]) {
    browser ??= await chromium.launch();
    const launched = browser;
    const instance = new BrowserServerBackend(await resolveConfig({ timeouts: { settle: 50 }, blockedTools }), {
      createContext: async () => {
        const context = await launched.newContext();
        return { browserContext: context, close: () => context.close() };
      },
    }, registry, options);
    backends.push(instance);
    await instance.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1' });
    return instance;
  }

  async function text(instance: BrowserServerBackend, name: string, args: Record<string, unknown> = {}) {
    const result = await instance.callTool(name, args);
    const body = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(result.isError, body).not.toBe(true);
    return body;
  }

  it('sends a change list after an action on the page this connection already received, and the complete tree from browser_snapshot', async () => {
    const instance = await backend();
    expect(await text(instance, 'browser_navigate', { url: page })).toContain('- Page Snapshot:\n');
    const pressed = await text(instance, 'browser_press_key', { key: 'Tab' });
    expect(pressed).toContain('- Page Snapshot (incremental):');
    expect(pressed).not.toContain('Item 7');
    const snapshot = await text(instance, 'browser_snapshot');
    expect(snapshot).toContain('- Page Snapshot:\n');
    expect(snapshot).toContain('Item 7');
  });

  it.each([{ ephemeralDefaultContext: true }, { sharedAcrossClients: true }])('always sends the complete tree for %j', async options => {
    const instance = await backend(undefined, options);
    await text(instance, 'browser_navigate', { url: page });
    const pressed = await text(instance, 'browser_press_key', { key: 'Tab' });
    expect(pressed).not.toContain('(incremental)');
    expect(pressed).toContain('Item 7');
  });

  it('sends complete trees with no elision, change list or browser_snapshot advice when browser_snapshot is blocked', async () => {
    const instance = await backend(undefined, undefined, ['browser_snapshot']);
    expect((await instance.listTools()).map(tool => tool.name)).not.toContain('browser_snapshot');
    const items = `data:text/html,${encodeURIComponent(`<button>Go</button><ul>${Array.from({ length: 400 }, (_, index) => `<li>Sample entry ${index}</li>`).join('')}</ul>`)}`;
    const navigated = await text(instance, 'browser_navigate', { url: items });
    expect(navigated).not.toContain('elided');
    expect(navigated).toContain('Sample entry 399');
    const pressed = await text(instance, 'browser_press_key', { key: 'Tab' });
    expect(pressed).not.toContain('(incremental)');
    expect(pressed).toContain('Sample entry 399');
    for (const body of [navigated, pressed])
      expect(body).not.toContain('browser_snapshot');
  });

  it('omits the older tree of a response held while a newer capture of the page was published, drops its unsent file, and diffs the next action against the newer tree', async () => {
    const instance = await backend();
    const buttons = `data:text/html,${encodeURIComponent(`${Array.from({ length: 400 }, (_, index) => `<button>Button ${index}</button>`).join('')}<script>onkeydown = event => event.key === 'r' && document.querySelectorAll('button').forEach((button, index) => button.textContent = 'Relabeled ' + index)</script>`)}`;
    expect(await text(instance, 'browser_navigate', { url: buttons })).toContain('more button elided');
    const finish = Response.prototype.finish;
    const finished = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(Response.prototype, 'finish').mockImplementationOnce(async function(this: Response) {
      await finish.call(this);
      finished.resolve();
      await release.promise;
    });
    const stale = instance.callTool('browser_press_key', { key: 'Shift' });
    await finished.promise;
    expect(await text(instance, 'browser_press_key', { key: 'r' })).toContain('more button elided');
    release.resolve();
    const result = await stale;
    const body = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(body).toContain('- Page Snapshot: omitted; a newer snapshot of this page was already sent. browser_snapshot returns the current tree.');
    expect(body).not.toContain('Button 399');
    expect(result.content.some(item => item.type === 'resource_link')).toBe(false);
    expect(await text(instance, 'browser_press_key', { key: 'Shift' })).toContain('no changes since the previous snapshot');
  });

  it('keeps the elided tree for the newer of two concurrent responses that publishes first, and omits the older one published after it', async () => {
    const instance = await backend();
    const buttons = `data:text/html,${encodeURIComponent(`${Array.from({ length: 400 }, (_, index) => `<button>Button ${index}</button>`).join('')}<script>onkeydown = event => event.key === 'r' && document.querySelectorAll('button').forEach((button, index) => button.textContent = 'Relabeled ' + index)</script>`)}`;
    expect(await text(instance, 'browser_navigate', { url: buttons })).toContain('more button elided');
    const finish = Response.prototype.finish;
    const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const finished = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let calls = 0;
    vi.spyOn(Response.prototype, 'finish').mockImplementation(async function(this: Response) {
      const index = calls++;
      await finish.call(this);
      finished[index].resolve();
      await holds[index].promise;
    });
    const stale = instance.callTool('browser_press_key', { key: 'Shift' });
    await finished[0].promise;
    const relabeled = instance.callTool('browser_press_key', { key: 'r' });
    await finished[1].promise;
    holds[1].resolve();
    holds[0].resolve();
    const [older, newer] = (await Promise.all([stale, relabeled])).map(result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n'));
    expect(newer).toContain('more button elided');
    expect(newer).not.toContain('Relabeled 399');
    expect(older).toContain('- Page Snapshot: omitted; a newer snapshot of this page was already sent. browser_snapshot returns the current tree.');
    expect(older).not.toContain('Button 399');
  });

  it.each([
    [140, 'the full tree', 'Button 139'],
    [400, 'the elided tree', 'more button elided'],
  ])('chooses the form of an implicit snapshot of %i buttons again against the baseline published before it, also when it first chose %s', async (count, _form, firstForm) => {
    const instance = await backend();
    await text(instance, 'browser_navigate', { url: page });
    const buttons = `data:text/html,${encodeURIComponent(Array.from({ length: count }, (_, index) => `<button>Button ${index}</button>`).join(''))}`;
    const finish = Response.prototype.finish;
    const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const finished = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let calls = 0;
    vi.spyOn(Response.prototype, 'finish').mockImplementation(async function(this: Response) {
      const index = calls++;
      await finish.call(this);
      finished[index].resolve();
      await holds[index].promise;
    });
    const navigated = instance.callTool('browser_navigate', { url: buttons });
    await finished[0].promise;
    const pressed = instance.callTool('browser_press_key', { key: 'Shift' });
    await finished[1].promise;
    const bodyOf = (result: Awaited<typeof navigated>) => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    holds[0].resolve();
    expect(bodyOf(await navigated)).toContain(firstForm);
    holds[1].resolve();
    const second = await pressed;
    expect(bodyOf(second)).toContain('no changes since the previous snapshot');
    expect(bodyOf(second)).not.toContain(firstForm);
    expect(second.content.some(item => item.type === 'resource_link')).toBe(false);
  });

  function holdNextCapture() {
    const capture = Tab.prototype.captureSnapshot;
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(Tab.prototype, 'captureSnapshot').mockImplementationOnce(async function(this: Tab, ...args: Parameters<Tab['captureSnapshot']>) {
      const snapshot = await capture.apply(this, args);
      captured.resolve();
      await release.promise;
      return snapshot;
    });
    return { captured: captured.promise, release: release.resolve };
  }

  const bodyOf = (result: Awaited<ReturnType<BrowserServerBackend['callTool']>>) => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');

  it('sends the snapshot of a tab selected again while its response dropped the file it had staged, links only files that exist, and diffs the next response against it', async () => {
    const instance = await backend();
    const titled = (title: string, body: string) => `data:text/html,${encodeURIComponent(`<title>${title}</title>${body}`)}`;
    await text(instance, 'browser_navigate', { url: titled('A', '<button>Initial</button>') });
    await text(instance, 'browser_tabs', { action: 'new' });
    await text(instance, 'browser_navigate', { url: titled('B', '<button>B</button>') });
    await text(instance, 'browser_tabs', { action: 'select', index: 0 });
    const held = holdNextCapture();
    const navigated = instance.callTool('browser_navigate', { url: titled('A', Array.from({ length: 400 }, (_, index) => `<button>Button ${index}</button>`).join('')) });
    await held.captured;
    await text(instance, 'browser_tabs', { action: 'select', index: 1 });
    const rm = fs.promises.rm;
    const deleting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (...args: Parameters<typeof rm>) => {
      if (String(args[0]).endsWith('.yml')) {
        deleting.resolve();
        await resume.promise;
      }
      return rm(...args);
    });
    held.release();
    await deleting.promise;
    const capture = Tab.prototype.captureSnapshot;
    const reselected = Promise.withResolvers<boolean>();
    vi.mocked(Tab.prototype.captureSnapshot).mockImplementationOnce(function(this: Tab, ...args: Parameters<Tab['captureSnapshot']>) {
      reselected.resolve(this.isCurrentTab());
      return capture.apply(this, args);
    });
    const selected = instance.callTool('browser_tabs', { action: 'select', index: 0 });
    expect(await reselected.promise).toBe(true);
    resume.resolve();
    const result = await navigated;
    const body = bodyOf(result);
    expect(body).toContain('- 0: (current) [A]');
    expect(body).toContain('more button elided');
    expect(body).not.toContain('omitted');
    const links = result.content.filter(item => item.type === 'resource_link');
    expect(links).toHaveLength(1);
    expect(fs.readFileSync(fileURLToPath(links[0].uri), 'utf8')).toContain('Button 399');
    expect(bodyOf(await selected)).toContain('no changes since the previous snapshot');
  });

  it.each([
    ['close', '- Page Snapshot: omitted; this tab was closed.'],
    ['select', '- Page Snapshot: omitted; this tab is no longer the current tab. Select it with browser_tabs, which returns its tree.'],
  ])('tells a client without browser_snapshot only what it can do after the tab of a held response was the target of browser_tabs %s', async (action, line) => {
    const instance = await backend(undefined, undefined, ['browser_snapshot']);
    await text(instance, 'browser_navigate', { url: page });
    await text(instance, 'browser_tabs', { action: 'new' });
    await text(instance, 'browser_navigate', { url: page });
    await text(instance, 'browser_tabs', { action: 'select', index: 0 });
    const held = holdNextCapture();
    const pressed = instance.callTool('browser_press_key', { key: 'a' });
    await held.captured;
    await text(instance, 'browser_tabs', { action, index: action === 'close' ? 0 : 1 });
    held.release();
    const body = bodyOf(await pressed);
    expect(body).toContain(line);
    expect(body).not.toContain('browser_snapshot');
    expect(body).not.toContain('Item 7');
  });

  it('gives a WebMCP call the same snapshot baselines as a built-in tool call', async () => {
    const setBaselines = vi.spyOn(Response.prototype, 'setSnapshotBaselines');
    const instance = await backend();
    await text(instance, 'browser_navigate', { url: page });
    await text(instance, 'browser_evaluate', { function: `() => Object.defineProperty(document, 'modelContext', { configurable: true, value: {
      getTools: async () => [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }],
      executeTool: async () => 'echoed',
    } })` });
    const webmcp = (await instance.listTools()).find(tool => tool.name.startsWith('webmcp_'));
    expect(webmcp?.name).toEqual(expect.any(String));
    expect(await text(instance, webmcp!.name)).toContain('echoed');
    const [builtIn, ...rest] = setBaselines.mock.calls.map(([baselines]) => baselines);
    expect(builtIn).toBeInstanceOf(WeakMap);
    expect(rest).toHaveLength(2);
    for (const baselines of rest)
      expect(baselines).toBe(builtIn);
  });

  it('never diffs one connection against a snapshot of a shared session tab that only another connection received', async () => {
    const registry = new BrowserSessionRegistry();
    const first = await backend(registry);
    const second = await backend(registry);
    const opened = await first.callTool('browser_session_open', {});
    const browserSessionId = opened.structuredContent?.browserSessionId;
    expect(browserSessionId).toEqual(expect.any(String));
    try {
      await text(first, 'browser_navigate', { url: page, browserSessionId });
      const fromSecond = await text(second, 'browser_press_key', { key: 'Tab', browserSessionId });
      expect(fromSecond).not.toContain('(incremental)');
      expect(fromSecond).toContain('Item 7');
      expect(await text(first, 'browser_press_key', { key: 'Tab', browserSessionId })).toContain('- Page Snapshot (incremental):');
    } finally {
      await registry.disposeAll();
    }
  });
});
