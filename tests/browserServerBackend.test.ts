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
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { BrowserServerBackend } from '@/browserServerBackend';
import { Context } from '@/browser/context';
import { BrowserSessionRegistry } from '@/browser/browserSessions';
import { resolveConfig } from '@/config';
import { allTools } from '@/tools';
import { makeTempDirSync, textOf } from '@tests/helpers/fixtures';
import { openedSessionId, toolByName } from '@tests/helpers/tool';
import type { ToolCapability } from '@root/config';

const unusedFactory = {
  createContext: async () => {
    throw new Error('browser should not be launched in this test');
  },
};

async function initializeBackend(backend: BrowserServerBackend) {
  onTestFinished(() => backend.serverClosed());
  await backend.initialize({ notifyToolListChanged: async () => {} }, { name: 'vitest', version: '1.0.0' });
  return backend;
}

function sharedRegistry() {
  const registry = new BrowserSessionRegistry();
  onTestFinished(() => registry.disposeAll());
  return registry;
}

describe('BrowserServerBackend.listTools', () => {
  it('keeps built-in schemas and routing properties separate across backends', async () => {
    const config = await resolveConfig({});
    const list = () => new BrowserServerBackend(config, unusedFactory).listTools();
    const first = (await list()).find(tool => tool.name === 'browser_navigate')!;
    const second = (await list()).find(tool => tool.name === 'browser_navigate')!;

    expect(second).toEqual(first);
    expect(second.inputSchema.properties!.url).not.toBe(first.inputSchema.properties!.url);
    expect(second.inputSchema.properties!.browserSessionId).not.toBe(first.inputSchema.properties!.browserSessionId);
  });
});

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

  it('does not expose or dispatch browser_install without install capability', async () => {
    const config = await resolveConfig({});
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

  it('reports invalid tool input as a readable execution error', async () => {
    const config = await resolveConfig({});
    const backend = new BrowserServerBackend(config, unusedFactory);
    await expect(backend.callTool('browser_navigate', { url: 123 }))
        .rejects.toThrow(/Invalid input for tool "browser_navigate"/);
  });

  it.each([0, -1, 1.5])('rejects browser_find maxResults %s before invoking the handler', async maxResults => {
    const config = await resolveConfig({});
    const backend = new BrowserServerBackend(config, unusedFactory);
    const tool = toolByName(allTools, 'browser_find');
    const handle = vi.spyOn(tool, 'handle');

    await expect(backend.callTool('browser_find', { text: 'Target', maxResults }))
        .rejects.toThrow(/Invalid input for tool "browser_find"/);
    expect(handle).not.toHaveBeenCalled();
  });

  it.each([{ offset: -1 }, { offset: 0.5 }, { limit: 0 }, { limit: 51 }, { outcome: 'pass' }, { ruleId: ' ' }])('rejects invalid findings lookup %j before dispatch', async invalid => {
    const backend = new BrowserServerBackend(await resolveConfig({}), unusedFactory);
    await expect(backend.callTool('get_scan_findings', { scanId: 'unknown', ruleId: 'image-alt', outcome: 'violation', ...invalid }))
        .rejects.toThrow('Invalid input');
  });

  it('rejects retention on a stateless default context rather than returning an immediately expired ID', async () => {
    const backend = await initializeBackend(new BrowserServerBackend(await resolveConfig({}), unusedFactory, undefined, { ephemeralDefaultContext: true }));
    await expect(backend.callTool('scan_page', { retainFindings: true })).rejects.toThrow('explicit browserSessionId');
  });

  it.each([['browser_resize', { width: 390, height: 844 }], ['browser_emulate_media', { colorScheme: 'dark' }]])('rejects %s on a stateless default context, because the next call would not see it', async (name, args) => {
    const backend = await initializeBackend(new BrowserServerBackend(await resolveConfig({}), unusedFactory, undefined, { ephemeralDefaultContext: true }));
    await expect(backend.callTool(name, args)).rejects.toThrow('explicit browserSessionId');
  });

  it('does not wake an idle browser or inspect its tab for a findings lookup', async () => {
    const backend = await initializeBackend(new BrowserServerBackend(await resolveConfig({}), unusedFactory));
    const resume = vi.spyOn(Context.prototype, 'resumeAfterIdle');
    const tab = vi.spyOn(Context.prototype, 'currentTab');
    const result = await backend.callTool('get_scan_findings', { scanId: 'unknown', ruleId: 'image-alt', outcome: 'violation' });
    expect(result.isError).toBe(true);
    expect(resume).not.toHaveBeenCalled();
    expect(tab).not.toHaveBeenCalled();
  });

  it('removes reserved output files when a tool fails', async () => {
    const outputDir = makeTempDirSync('mcp-a11y-reservation-');
    const tool = toolByName(allTools, 'browser_default_timeout');
    let reservedPath: string | undefined;
    vi.spyOn(tool, 'handle').mockImplementation(async (context, _params, response) => {
      const filePath = await context.outputFile('reserved.json', true);
      if (fs.existsSync(filePath))
        reservedPath = filePath;
      response.deleteFileOnError(filePath);
      throw new Error('write failed');
    });
    const config = await resolveConfig({ outputDir });
    const backend = await initializeBackend(new BrowserServerBackend(config, unusedFactory));
    const result = await backend.callTool('browser_default_timeout', { timeout: 30000 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('write failed');
    expect(reservedPath).toBe(path.join(outputDir, 'reserved.json'));
    expect(fs.existsSync(reservedPath!)).toBe(false);
  });

  it('logs a routed no-browser call made before the session launches a browser', async () => {
    // The opener backend supplies the session's log.
    const outputDir = makeTempDirSync('mcp-a11y-routed-log-');
    // Silence SessionLog.create()'s `Session: <folder>` announcement.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = await resolveConfig({ saveSession: true, outputDir });
    const registry = sharedRegistry();
    const opener = await initializeBackend(new BrowserServerBackend(config, unusedFactory, registry));
    const browserSessionId = openedSessionId(await opener.callTool('browser_session_open', {}));

    // Route through a SECOND backend sharing the registry, as stateless
    // HTTP does: the call must land in the OPENER backend's log, not mint
    // one for the router.
    const router = await initializeBackend(new BrowserServerBackend(config, unusedFactory, registry));
    const result = await router.callTool('browser_default_timeout', { timeout: 30000, browserSessionId });
    expect(result.isError).not.toBe(true);

    // Flush the log's debounced buffer deterministically.
    const sessionLog = opener.peekSession(browserSessionId)?.sessionLog;
    expect(sessionLog).toBeDefined();
    await sessionLog!.flush();

    const sessionFolders = fs.readdirSync(outputDir).filter(name => name.startsWith('session-'));
    // The routing backend minted no log of its own.
    expect(sessionFolders).toHaveLength(1);
    const sessionMd = fs.readFileSync(path.join(outputDir, sessionFolders[0], 'session.md'), 'utf-8');
    expect(sessionMd).toContain('browser_default_timeout');
    // Attributed to the session by label; the live bearer handle is never written.
    expect(sessionMd).toContain(`bs_redacted_${createHash('sha256').update(browserSessionId).digest('hex').slice(0, 8)}`);
    expect(sessionMd).not.toContain(browserSessionId);
  });

  it('logs calls that throw, once each, in the log of the session they ran in', async () => {
    const outputDir = makeTempDirSync('mcp-a11y-failed-log-');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = await resolveConfig({ saveSession: true, outputDir });
    const registry = sharedRegistry();
    const opener = await initializeBackend(new BrowserServerBackend(config, unusedFactory, registry));
    const browserSessionId = openedSessionId(await opener.callTool('browser_session_open', {}));
    const router = await initializeBackend(new BrowserServerBackend(config, unusedFactory, registry));

    const routed = await router.callTool('browser_navigate', { url: 'about:blank', browserSessionId });
    expect(textOf(routed)).toContain('browser should not be launched in this test');
    const canceled = await opener.callTool('browser_tabs', { action: 'list' }, { signal: AbortSignal.abort(new Error('client \x1b[2mcanceled\x1b[22m')) } as Parameters<typeof opener.callTool>[2]);
    expect(textOf(canceled)).toContain('client \x1b[2mcanceled\x1b[22m');
    const unknownSession = await opener.callTool('browser_session_close', { browserSessionId: 'bs_1' });
    expect(textOf(unknownSession)).toContain('Unknown browserSessionId "bs_1"');

    await opener.peekSession(browserSessionId)!.sessionLog!.flush();
    const sessionFolders = fs.readdirSync(outputDir).filter(name => name.startsWith('session-'));
    expect(sessionFolders).toHaveLength(1);
    const sessionMd = fs.readFileSync(path.join(outputDir, sessionFolders[0], 'session.md'), 'utf-8');
    const entries = sessionMd.split('### Tool call: ').slice(1);
    expect(entries.map(entry => entry.split('\n')[0])).toEqual(['browser_session_open', 'browser_navigate', 'browser_tabs', 'browser_session_close']);
    expect(entries[1]).toContain('- Error\n```\nError: browser should not be launched in this test\n```');
    expect(entries[2]).toContain('- Error\n```\nError: client canceled\n```');
    expect(entries[3]).toContain('- Error\n```\nError: Unknown browserSessionId "bs_1"');
  });

  it('keeps the tool error when the session log cannot be created', async () => {
    const outputDir = path.join(makeTempDirSync('mcp-a11y-unwritable-log-'), 'file');
    fs.writeFileSync(outputDir, '');
    const config = await resolveConfig({ saveSession: true, outputDir });
    const backend = await initializeBackend(new BrowserServerBackend(config, unusedFactory));
    const result = await backend.callTool('browser_navigate', { url: 'about:blank' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('browser should not be launched in this test');
    expect(textOf(result)).not.toContain(outputDir);
  });

  it('does not create a session log for closing an unknown session', async () => {
    const outputDir = makeTempDirSync('mcp-a11y-unknown-close-');
    const config = await resolveConfig({ saveSession: true, outputDir });
    const backend = await initializeBackend(new BrowserServerBackend(config, unusedFactory));
    expect((await backend.callTool('browser_session_close', { browserSessionId: 'bs_1' })).isError).toBe(true);
    expect(fs.readdirSync(outputDir)).toEqual([]);
  });

  it('leaves download errors with a session that a busy or cancelled close did not close', async () => {
    const backend = await initializeBackend(new BrowserServerBackend(await resolveConfig({}), unusedFactory));
    const browserSessionId = openedSessionId(await backend.callTool('browser_session_open', {}));
    const session = backend.peekSession(browserSessionId)!;
    const takeDownloadErrors = vi.spyOn(session, 'takeDownloadErrors').mockReturnValue(['Failed to save download: disk full']);

    const endToolCall = session.beginToolCall('browser_wait_for');
    expect(textOf(await backend.callTool('browser_session_close', { browserSessionId }))).toContain('still has a tool call running');
    endToolCall();
    const canceled = await backend.callTool('browser_session_close', { browserSessionId }, { signal: AbortSignal.abort(new Error('client canceled')) } as Parameters<typeof backend.callTool>[2]);
    expect(textOf(canceled)).toContain('client canceled');
    expect(takeDownloadErrors).not.toHaveBeenCalled();

    expect(textOf(await backend.callTool('browser_session_close', { browserSessionId }))).toContain('Failed to save download: disk full');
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
