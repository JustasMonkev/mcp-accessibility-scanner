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
import { Client } from '@modelcontextprotocol/client';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import type { Dialog, FileChooser } from 'playwright';
import { BrowserSessionRegistry } from '../src/browserSessions.js';
import { renderModalStates } from '../src/tab.js';
import { BrowserServerBackend } from '../src/browserServerBackend.js';
import { resolveConfig } from '../src/config.js';
import { createConnection } from '../src/index.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';
import { ProxyBackend } from '../src/mcp/proxyBackend.js';
import { wrapInProcess } from '../src/mcp/server.js';
import type { ServerBackendContext } from '../src/mcp/server.js';
import { allTools, filteredTools, serverInstructions } from '../src/tools.js';
import { VSCodeProxyBackend } from '../src/vscode/host.js';

// A built-in that the proxy tests treat as the tool a downstream provider lists.
const hiddenTool = 'browser_take_screenshot';
const names = (tools: { name: string }[]) => tools.map(tool => tool.name);
const unusedFactory = { createContext: vi.fn(async () => { throw new Error('unexpected browser launch'); }) };

describe('exact-name tool policy', () => {
  it('preserves defaults and adds only the named optional tools', async () => {
    const defaults = filteredTools(await resolveConfig({})).map(tool => tool.schema.name);
    expect(defaults).toContain('audit_keyboard_operation');
    expect(defaults).toContain('audit_form_validation');
    expect(defaults).not.toContain('browser_install');
    expect(defaults).not.toContain('browser_pdf_save');
    const cleared = filteredTools(await resolveConfig({ allowedTools: [], blockedTools: [] }));
    expect(cleared.map(tool => tool.schema.name)).toEqual(defaults);
    const added = filteredTools(await resolveConfig({ allowedTools: ['browser_pdf_save', 'browser_pdf_save'] }));
    expect(added.map(tool => tool.schema.name).sort()).toEqual([...defaults, 'browser_pdf_save'].sort());
  });

  it('lets blocking override core, capabilities, allowed names and the install alias', async () => {
    const blockedTools = ['browser_navigate', 'audit_site', 'audit_keyboard_operation', 'audit_form_validation', 'browser_session_open', 'browser_session_close', 'browser_pdf_save', 'browser_install'];
    const config = await resolveConfig({ capabilities: ['pdf', 'core-install'], allowedTools: blockedTools, blockedTools });
    const backend = new BrowserServerBackend(config, unusedFactory);
    expect(names(await backend.listTools())).toContain('browser_snapshot');
    for (const name of blockedTools) {
      expect(names(await backend.listTools())).not.toContain(name);
      // Denial must precede argument parsing, session lookup and browser work.
      await expect(backend.callTool(name, { browserSessionId: 'unknown' })).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams, message: expect.stringContaining('not found'),
      });
    }
    expect(unusedFactory.createContext).not.toHaveBeenCalled();
  });

  it('can explicitly enable browser installation without broadening other capabilities', async () => {
    const backend = new BrowserServerBackend(await resolveConfig({ allowedTools: ['browser_install'] }), unusedFactory);
    expect(names(await backend.listTools())).toContain('browser_install');
    expect(names(await backend.listTools())).not.toContain('browser_pdf_save');
  });

  it('can remove every built-in, including the otherwise always-on core tools', async () => {
    const backend = new BrowserServerBackend(await resolveConfig({ blockedTools: allTools.map(tool => tool.schema.name) }), unusedFactory);
    expect(await backend.listTools()).toEqual([]);
  });

  it.each(['allowedTools', 'blockedTools'] as const)('validates %s before startup', async option => {
    for (const value of [null, 'browser_navigate', [4], [''], [' '], ['browser_nav'], ['browser_*'], ['webmcp_prepare']])
      await expect(resolveConfig({ [option]: value } as any)).rejects.toThrow(new RegExp(`${option}|Unknown tool`));
    await expect(resolveConfig({ [option]: ['browser_connect', 'browser_navigate'] })).resolves.toHaveProperty(option, ['browser_connect', 'browser_navigate']);
  });

  it.each(['allowedTools', 'blockedTools'] as const)('rejects generated WebMCP names in %s instead of silently ignoring them', async option => {
    // These names embed a per-run scope, document and registration identity, so
    // one copied from tools/list can never match after a restart.
    const suffix = fc.stringMatching(/^[0-9a-f]{20}$/);
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z]{1,16}$/), suffix, async (name, suffix) => {
      const pageTool = `webmcp_${name}_${suffix}`;
      await expect(resolveConfig({ [option]: [pageTool] })).rejects.toThrow(`Unknown tool in ${option}: ${pageTool}. Page-registered WebMCP tool names are generated for each server run and registration`);
      await expect(resolveConfig({ [option]: ['browser_navigate', pageTool] })).rejects.toThrow(/cannot be configured ahead of time/);
      expect(() => filteredTools({ [option]: [pageTool] } as any)).toThrow(/Unknown tool/);
      expect(() => new BrowserServerBackend({ [option]: [pageTool] } as any, unusedFactory)).toThrow(/Unknown tool/);
    }), { numRuns: 12, examples: [['prepare', '0123456789abcdef0123']] });
  });
});

describe('server instructions follow the tool policy', () => {
  const intro = 'This server runs automated web accessibility audits (axe-core / WCAG) and drives a real browser via Playwright.';
  const advertised = (text: string) => [...text.matchAll(/`([a-z_]+)`/g)].map(match => match[1]);

  it('is unchanged when nothing is blocked', () => {
    expect(serverInstructions({})).toBe(intro + ' Use `browser_navigate` to load a page first. Then use `scan_page` to scan the current page for WCAG violations, `audit_site` to crawl and scan multiple pages of a site, '
      + '`scan_page_matrix` to compare the current page across viewport, color-scheme, reduced-motion and zoom variants, `audit_keyboard` to check keyboard navigation, focus visibility, skip links and possible focus traps, '
      + '`audit_screen_reader` to check browser accessibility-tree names and visual order versus Playwright ARIA snapshot order, `audit_text_spacing` to check that text survives the WCAG 1.4.12 text spacing overrides '
      + 'without being clipped or overlapping, `audit_keyboard_operation` to exercise caller-defined keyboard steps and check their outcomes, and `audit_form_validation` to check caller-defined form errors and DOM/live-region feedback after validation. Results are returned as markdown with axe-core rule ids, impact levels, '
      + 'failure summaries and remediation links. For all nodes from one observation, set retainFindings on `scan_page` and page through `get_scan_findings`. Regular browser interaction tools (click, type, snapshot, screenshot, tabs) are also available for navigating to '
      + 'the state you want to audit. To work with several separate browsers at once, `browser_session_open` returns a browserSessionId that the non-session browser '
      + 'tools accept as an optional argument; omit it to use the default session, and close extra sessions with `browser_session_close` when done. Modes that share '
      + 'one live browser context (non-isolated CDP attach, extension) reject browser_session_open instead of handing out a session that is not separate.');
    expect(serverInstructions({ blockedTools: [] })).toBe(serverInstructions({}));
  });

  it.each(['browser_navigate', 'scan_page', 'get_scan_findings', 'audit_site', 'scan_page_matrix', 'audit_keyboard', 'audit_screen_reader', 'audit_text_spacing', 'audit_keyboard_operation', 'audit_form_validation', 'browser_session_open', 'browser_session_close'])(
      'never names %s once it is blocked', async name => {
        const config = await resolveConfig({ blockedTools: [name] });
        const text = serverInstructions(config);
        expect(text.split(/[^a-z_]+/)).not.toContain(name);
        // Whatever is still recommended must be listed and callable.
        const exposed = new Set(filteredTools(config).map(tool => tool.schema.name));
        for (const recommended of advertised(text))
          expect(exposed.has(recommended)).toBe(true);
      });

  it.each([
    ['click', 'browser_click', '(type, snapshot, screenshot, tabs)'],
    ['tabs', 'browser_tabs', '(click, type, snapshot, screenshot)'],
  ])('drops the %s interaction hint when %s is blocked', (_label, name, remaining) => {
    expect(serverInstructions({ blockedTools: [name] })).toContain(`Regular browser interaction tools ${remaining} are also available`);
  });

  it('keeps the sentences grammatical for partial catalogs', () => {
    const skipNavigate = serverInstructions({ blockedTools: ['browser_navigate', 'scan_page', 'audit_keyboard', 'audit_screen_reader', 'audit_text_spacing', 'audit_keyboard_operation', 'audit_form_validation'] });
    expect(skipNavigate).toContain('Use `audit_site` to crawl and scan multiple pages of a site and `scan_page_matrix` to compare the current page across viewport, color-scheme, reduced-motion and zoom variants.');
    expect(skipNavigate).not.toContain('Then use');
    expect(serverInstructions({ blockedTools: ['scan_page', 'audit_site', 'scan_page_matrix', 'audit_keyboard', 'audit_text_spacing', 'audit_keyboard_operation', 'audit_form_validation'] }))
        .toContain('Then use `audit_screen_reader` to check browser accessibility-tree names and visual order versus Playwright ARIA snapshot order.');
    const noClose = serverInstructions({ blockedTools: ['browser_session_close'] });
    expect(noClose).toContain('omit it to use the default session. Modes that share');
    expect(noClose).not.toContain('close extra sessions');
    const noAudits = serverInstructions({ blockedTools: ['scan_page', 'audit_site', 'scan_page_matrix', 'audit_keyboard', 'audit_screen_reader', 'audit_text_spacing', 'audit_keyboard_operation', 'audit_form_validation'] });
    expect(noAudits).toContain('Use `browser_navigate` to load a page first. Regular browser interaction tools');
    expect(noAudits).not.toContain('Results are returned as markdown');
  });

  it('collapses to the introduction when every advertised tool is blocked', () => {
    const blockedTools = [...advertised(serverInstructions({})), 'browser_click', 'browser_type', 'browser_snapshot', 'browser_take_screenshot', 'browser_tabs'];
    expect(serverInstructions({ blockedTools })).toBe(intro);
  });

  it('is what createConnection publishes at initialization', async () => {
    const server = await createConnection({ blockedTools: ['browser_navigate', 'audit_site', 'browser_session_open'] });
    const client = new Client({ name: 'instructions-test', version: '1' });
    client.setRequestHandler('ping', () => ({}));
    try {
      await client.connect(new InProcessTransport(server));
      const text = client.getInstructions()!;
      expect(text).toBe(serverInstructions({ blockedTools: ['browser_navigate', 'audit_site', 'browser_session_open'] }));
      for (const name of ['browser_navigate', 'audit_site', 'browser_session_open'])
        expect(text).not.toContain(name);
      expect(text).toContain('`scan_page_matrix`');
    } finally {
      await client.close();
    }
  });
});

for (const mode of ['browser', 'extension', 'direct proxy', 'VS Code proxy'] as const) {
  describe(`${mode} policy at the MCP boundary`, () => {
    it('hides blocked tools and rejects calls with or without a prior tools/list', async () => {
      const config = await resolveConfig({ blockedTools: ['browser_navigate', 'browser_session_open', 'browser_connect', hiddenTool] });
      const dispatch = vi.fn(async () => ({ content: [] }));
      const connect = async () => wrapInProcess({
        listTools: async () => [...config.blockedTools!, 'browser_snapshot'].map(name => ({ name, inputSchema: { type: 'object' as const } })),
        callTool: dispatch,
      });
      const backend = mode === 'direct proxy'
        ? new ProxyBackend([{ name: 'default', description: 'Default', connect }, { name: 'extension', description: 'Extension', connect }], undefined, config)
        : mode === 'VS Code proxy' ? new VSCodeProxyBackend(config, connect)
          : new BrowserServerBackend(config, mode === 'extension' ? { ...unusedFactory, sharedContext: true, attachNeedsUser: true, sessionsUnsupportedReason: 'extension' } : unusedFactory);
      const client = new Client({ name: 'tool-policy-test', version: '1' });
      client.setRequestHandler('ping', () => ({}));
      try {
        await client.connect(await wrapInProcess(backend));
        for (const listFirst of [false, true]) {
          if (listFirst) {
            const listed = names((await client.listTools()).tools);
            expect(listed).toContain('browser_snapshot');
            for (const name of config.blockedTools!)
              expect(listed).not.toContain(name);
          }
          for (const name of config.blockedTools!) {
            const call = { name, arguments: { browserSessionId: 'unknown' }, _meta: { browserSessionId: 'unknown' } };
            await expect(client.callTool(call)).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
          }
        }
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        await client.close();
      }
    });
  });
}

for (const kind of ['direct', 'VS Code']) {
  it(`${kind} proxy keeps filtering provider changes and dynamic list notifications`, async () => {
    const config = await resolveConfig({ blockedTools: [hiddenTool, 'browser_navigate'] });
    let context: ServerBackendContext;
    let catalog = [hiddenTool, 'browser_navigate', 'browser_snapshot'];
    const connect = async () => wrapInProcess({
      initialize: async value => { context = value; },
      listTools: async () => catalog.map(name => ({ name, inputSchema: { type: 'object' as const } })),
      callTool: async () => ({ content: [] }),
    });
    const backend = kind === 'direct'
      ? new ProxyBackend([{ name: 'default', description: 'Default', connect }, { name: 'extension', description: 'Extension', connect }], undefined, config)
      : new VSCodeProxyBackend(config, connect);
    const client = new Client({ name: 'policy-list-change-test', version: '1' });
    client.setRequestHandler('ping', () => ({}));
    try {
      await client.connect(await wrapInProcess(backend));
      expect(names((await client.listTools()).tools)).toEqual(['browser_snapshot', 'browser_connect']);
      const changed = Promise.withResolvers<void>();
      client.setNotificationHandler('notifications/tools/list_changed', () => changed.resolve());
      catalog = [hiddenTool, 'browser_navigate', 'browser_tabs'];
      await context!.notifyToolListChanged();
      await changed.promise;
      expect(names((await client.listTools()).tools)).toEqual(['browser_tabs', 'browser_connect']);
      const result = await client.callTool({ name: 'browser_connect', arguments: kind === 'direct' ? { name: 'extension' } : {} });
      expect(result.isError).not.toBe(true);
      expect(names((await client.listTools()).tools)).toEqual(['browser_tabs', 'browser_connect']);
      await expect(client.callTool({ name: hiddenTool, arguments: {} })).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
    } finally {
      await client.close();
    }
  });
}

it('lists exactly the default tools plus allowed names minus blocked names, and recommends only available tools', async () => {
  const defaults = new Set(filteredTools(await resolveConfig({})).map(tool => tool.schema.name));
  const catalog = allTools.map(tool => tool.schema.name);
  await fc.assert(fc.asyncProperty(fc.subarray(catalog), fc.subarray(catalog), async (allowedTools, blockedTools) => {
    const config = await resolveConfig({ allowedTools, blockedTools });
    const backend = new BrowserServerBackend(config, unusedFactory);
    const expected = new Set([...defaults, ...allowedTools].filter(name => !blockedTools.includes(name)));
    expect(new Set(names(await backend.listTools()))).toEqual(expected);
    for (const [, name] of serverInstructions(config).matchAll(/`([a-z_]+)`/g))
      expect(expected.has(name)).toBe(true);
    for (const name of blockedTools)
      await expect(backend.callTool(name, {})).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
  }), { numRuns: 24, examples: [[['browser_install'], ['browser_install']], [[], catalog]] });
});

it('names the real handler for every modal even when the catalog blocks it', async () => {
  const handlers = ['browser_handle_dialog', 'browser_file_upload'];
  await fc.assert(fc.asyncProperty(fc.subarray(handlers), fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async (blockedTools, dialogs) => {
    const registry = new BrowserSessionRegistry();
    const backend = new BrowserServerBackend(await resolveConfig({ blockedTools }), unusedFactory, registry);
    try {
      await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'test', version: '1' });
      const opened = await backend.callTool('browser_session_open', {});
      const details = opened.structuredContent;
      if (!details || typeof details !== 'object' || !('browserSessionId' in details))
        throw new Error('Expected browser_session_open to return a browserSessionId');
      const context = registry.resolve(String(details.browserSessionId));
      const states = dialogs.map((dialog, i) => dialog
        ? { type: 'dialog' as const, description: `event-${i}`, dialog: {} as Dialog }
        : { type: 'fileChooser' as const, description: `event-${i}`, fileChooser: {} as FileChooser });
      const [, ...lines] = renderModalStates(context, states);
      for (const [i, line] of lines.entries()) {
        const handler = handlers[dialogs[i] ? 0 : 1];
        expect(line).toContain(handler);
        expect(line.includes('this server blocks it')).toBe(blockedTools.includes(handler));
      }
    } finally {
      backend.serverClosed();
      await registry.disposeAll();
    }
  }), { numRuns: 16, examples: [[handlers, [true, false]], [[], [false, true]]] });
});
