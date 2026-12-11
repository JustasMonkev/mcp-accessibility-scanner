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
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConfig } from '../../../src/config.js';
import { type IFileStorage, SessionLog } from '../../../src/browser/sessionLog.js';
import type { TabOwner } from '../../../src/browser/tab.js';

const handle = (n: number) => `bs_${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
const label = (value: string) => `bs_redacted_${createHash('sha256').update(value).digest('hex').slice(0, 8)}`;

function createMockStorage() {
  return {
    readFile: vi.fn<IFileStorage['readFile']>().mockResolvedValue(''),
    writeFile: vi.fn<IFileStorage['writeFile']>().mockResolvedValue(undefined),
    appendFile: vi.fn<IFileStorage['appendFile']>().mockResolvedValue(undefined),
  };
}

describe('session log folders', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives sessions created in the same millisecond distinct folders', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-session-folders-'));
    vi.spyOn(Date, 'now').mockReturnValue(1735689600000);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const config = await resolveConfig({ saveSession: true, outputDir });
      await Promise.all(Array.from({ length: 5 }, () => SessionLog.create(config)));

      const folders = fs.readdirSync(outputDir);
      expect(folders).toHaveLength(5);
      for (const folder of folders)
        expect(folder).toMatch(/^session-1735689600000-[a-f0-9]{8}$/);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('scopes user-action merging per context and tags session actions with their handle', async () => {
    // Default and explicit sessions share one log.
    vi.useFakeTimers();
    try {
      const storage = createMockStorage();
      const log = new SessionLog('/unused', storage);
      const sessionContext = { options: { browserSessionId: handle(1) } } as any;
      const defaultContext = { options: {} } as any;
      const sessionTab = { context: sessionContext, url: () => 'https://session.example/' } as any;
      const defaultTab = { context: defaultContext, url: () => 'https://default.example/' } as any;

      log.logUserAction({ name: 'fill', text: 'session-1' } as any, sessionTab, `await page.fill('#a', 'session-1');`, false);
      log.logUserAction({ name: 'fill', text: 'default-1' } as any, defaultTab, `await page.fill('#b', 'default-1');`, false);
      log.logUserAction({ name: 'fill', text: 'session-2' } as any, sessionTab, `await page.fill('#a', 'session-2');`, true);

      await vi.advanceTimersByTimeAsync(1000);

      const appended = storage.appendFile.mock.calls.map(call => call[1]).join('');
      const blocks = appended.split('### User action: fill');
      // Two entries, not three: the update merged into the session's own entry.
      expect(blocks).toHaveLength(3);
      const [, sessionBlock, defaultBlock] = blocks;
      expect(sessionBlock).toContain('"text": "session-2"');
      expect(sessionBlock).toContain(`"browserSessionId": "${label(handle(1))}"`);
      expect(appended).not.toContain(handle(1));
      expect(appended).not.toContain('session-1');
      expect(defaultBlock).toContain('"text": "default-1"');
      expect(defaultBlock).not.toContain('browserSessionId');
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies an action update to its original tab', async () => {
    vi.useFakeTimers();
    try {
      const storage = createMockStorage();
      const log = new SessionLog('/unused', storage);
      const context = { options: {} } as any;
      const firstTab = { context, url: () => 'https://first.example/' } as any;
      const secondTab = { context, url: () => 'https://second.example/' } as any;

      log.logUserAction({ name: 'click' } as any, firstTab, 'first action', false);
      log.logUserAction({ name: 'click' } as any, secondTab, 'second action', false);
      log.logUserAction({ name: 'click' } as any, firstTab, 'first action with popup', true);
      await vi.advanceTimersByTimeAsync(1000);

      const appended = storage.appendFile.mock.calls.map(call => call[1]).join('');
      expect(appended).toContain('first action with popup');
      expect(appended).not.toMatch(/```js\nfirst action\n/);
      expect(appended).toContain('second action');
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists a snapshot and a late action update with default file storage', async () => {
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcp-a11y-session-log-'));
    vi.useFakeTimers();
    try {
      const log = new SessionLog(folder);
      const tab = {
        context: { options: {} },
        url: () => 'https://fixture.test/',
      } as Parameters<SessionLog['logUserAction']>[1];
      const sessionFile = path.join(folder, 'session.md');

      log.logUserAction({ name: 'fill', text: 'draft', ariaSnapshot: '- textbox' } as Parameters<SessionLog['logUserAction']>[0], tab, '', false);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(async () => {
        expect(await fs.promises.readFile(sessionFile, 'utf8')).toContain('"text": "draft"');
        expect(await fs.promises.readFile(path.join(folder, '001.snapshot.yml'), 'utf8')).toBe('- textbox');
      });

      log.logUserAction({ name: 'fill', text: 'final' } as Parameters<SessionLog['logUserAction']>[0], tab, '', true);
      await vi.waitFor(async () => {
        const content = await fs.promises.readFile(sessionFile, 'utf8');
        expect(content).toContain('"text": "final"');
        expect(content).not.toContain('"text": "draft"');
        expect(content.match(/### User action: fill/g)).toHaveLength(1);
        expect(content).toContain('- Snapshot: 001.snapshot.yml');
      });
    } finally {
      vi.useRealTimers();
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  });

  it.each([false, true])('coalesces late updates through the read and queues updates during the write (write fails: %s)', async failFirstWrite => {
    const tab = { context: { options: {} }, url: () => 'about:blank' } as Parameters<SessionLog['logUserAction']>[1];
    let content = '';
    const writes: string[] = [];
    const readFile = vi.fn(async () => {
      if (!writes.length)
        fill('during-read');
      return content;
    });
    const log = new SessionLog('/unused', {
      readFile,
      appendFile: async (_file, text) => { content += text; },
      writeFile: async (file, text) => {
        if (!file.endsWith('session.md'))
          return;
        writes.push(text);
        if (writes.length === 1) {
          fill('during-write');
          fill('final');
          if (failFirstWrite)
            throw new Error('temporary write failure');
        }
        content = text;
      },
    });
    const fill = (text: string, update = true) => log.logUserAction({ name: 'fill', selector: 'input', signals: [], text }, tab, 'code-' + text, update);
    fill('initial', false);
    await log.flush();
    fill('one');
    fill('two');
    await SessionLog.flushAll();

    expect(readFile).toHaveBeenCalledTimes(2);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toContain('code-during-read');
    expect(content).toContain('"text": "final"');
    expect(content).toContain('code-final');
    expect(content.match(/### User action: fill/g)).toHaveLength(1);
  });

  it('keeps each session’s latest action update on its original tab on either side of a log flush', async () => {
    const operation = fc.record({ tab: fc.integer({ min: 0, max: 2 }), flush: fc.boolean(), update: fc.boolean() });
    await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 24 }), fc.uuid(), async (operations, handle) => {
      const files = new Map<string, string>();
      const log = new SessionLog('/unused', {
        readFile: async file => files.get(file) ?? '',
        writeFile: async (file, text) => { files.set(file, text); },
        appendFile: async (file, text) => { files.set(file, (files.get(file) ?? '') + text); },
      });
      const tabs = Array.from({ length: 3 }, (_, i) => ({
        context: { options: { browserSessionId: 'bs_' + handle.slice(0, -1) + i } }, url: () => 'about:blank',
      } as Parameters<SessionLog['logUserAction']>[1]));
      const expected: number[] = [];
      const latest = new Map<number, number>();
      for (const [i, { tab, update, flush }] of operations.entries()) {
        const action = { name: 'fill' as const, selector: 'input', text: 'field-' + i, signals: [] };
        log.logUserAction(action, tabs[tab], 'code-' + i, update);
        if (!update) {
          latest.set(tab, expected.length);
          expected.push(i);
        } else if (latest.has(tab)) {
          expected[latest.get(tab)!] = i;
        }
        if (flush)
          await log.flush();
      }
      await log.flush();
      const file = files.get('/unused/session.md') ?? '';
      expect([...file.matchAll(/^code-(\d+)$/gm)].map(match => Number(match[1]))).toEqual(expected);
      expect([...file.matchAll(/"text": "field-(\d+)"/g)].map(match => Number(match[1]))).toEqual(expected);
      expect(file).not.toContain('bs_' + handle.slice(0, -1));
      expect(file.match(/bs_redacted_/g) ?? []).toHaveLength(expected.length);
    }), { examples: [[[{ tab: 0, update: false, flush: true }, { tab: 1, update: false, flush: true }, { tab: 0, update: true, flush: false }], '00000000-0000-4000-8000-000000000001']] });
  });

  it.each([false, true])('renders snapshots and coalesced recorder rewrites without changing the recorded action (enabled: %s)', async enabled => {
    vi.useFakeTimers();
    try {
      const tab = { context: { options: {} }, url: () => 'https://fixture.test/' } as Parameters<SessionLog['logUserAction']>[1];
      const files = new Map<string, string>();
      const storage = {
        readFile: async (file: string) => files.get(file) ?? '',
        writeFile: async (file: string, content: string) => { files.set(file, content); },
        appendFile: async (file: string, content: string) => { files.set(file, (files.get(file) ?? '') + content); },
      };
      const log = new SessionLog('/unused', storage, enabled ? ['code'] : []);
      const initial = { name: 'fill', selector: 'input', signals: [], text: 'https://fixture.test/?code=synthetic-recorded-secret&state=old', ariaSnapshot: '- link "Next":\n  - /url: /next?code=synthetic-snapshot-secret\n- text: bs_00000001-0000-4000-8000-000000000000' } as const;
      const initialAction = { ...initial, signals: [] };
      log.logUserAction(initialAction, tab, `await page.fill('input', '${initialAction.text}');`, false);
      await vi.advanceTimersByTimeAsync(1000);
      const initialMarkdown = files.get('/unused/session.md');
      expect(initialMarkdown).toContain(enabled ? 'https://fixture.test/?code=REDACTED&state=old' : initialAction.text);
      if (enabled)
        expect(initialMarkdown).not.toContain('synthetic-recorded-secret');
      const updated = { ...initial, signals: [], text: 'https://fixture.test/?code=synthetic-updated-secret&state=new' };
      log.logUserAction(updated, tab, `await page.fill('input', '${updated.text}');`, true);
      await vi.advanceTimersByTimeAsync(0);
      const rendered = [...files.values()].join('\n');
      const expectedText = enabled ? 'https://fixture.test/?code=REDACTED&state=new' : updated.text;
      expect(files.get('/unused/session.md')).toContain(`"text": "${expectedText}"`);
      expect(files.get('/unused/session.md')).toContain(`await page.fill('input', '${expectedText}');`);
      if (enabled) {
        expect(rendered).not.toContain('synthetic-recorded-secret');
        expect(rendered).not.toContain('synthetic-snapshot-secret');
        expect(rendered).not.toContain('synthetic-updated-secret');
        expect(rendered).toContain('REDACTED');
      } else {
        expect(rendered).toContain('synthetic-snapshot-secret');
        expect(rendered).toContain('synthetic-updated-secret');
      }
      expect(files.get('/unused/001.snapshot.yml')).toBe(enabled ? initial.ariaSnapshot.replace('code=synthetic-snapshot-secret', 'code=REDACTED') : initial.ariaSnapshot);
      expect(rendered).not.toContain('state=old');
      expect(initialAction.text).toBe('https://fixture.test/?code=synthetic-recorded-secret&state=old');
      expect(initialAction.ariaSnapshot).toBe(initial.ariaSnapshot);
      expect(updated.text).toBe('https://fixture.test/?code=synthetic-updated-secret&state=new');
      expect(updated.ariaSnapshot).toBe(initial.ariaSnapshot);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never writes a live session handle, keeping sessions distinguishable by label', async () => {
    vi.useFakeTimers();
    try {
      let content = '';
      const storage = {
        readFile: vi.fn(async () => content),
        writeFile: vi.fn(async (filePath: string, value: string) => {
          if (filePath.endsWith('session.md'))
            content = value;
        }),
        appendFile: vi.fn(async (_filePath: string, value: string) => { content += value; }),
      };
      const log = new SessionLog('/unused', storage);
      const context: TabOwner = {
        config: await resolveConfig({}),
        options: {},
        modalStateTools: [],
        currentTab: () => undefined,
        outputFile: async name => name,
        trackPendingDownload: () => {},
      };
      const scanId = handle(5).replace('bs_', 'scan_');
      log.logResponse({
        context, toolName: 'get_scan_findings', toolArgs: { scanId },
        result: () => JSON.stringify({ scanId }), isError: () => false, code: () => '', tabSnapshot: () => undefined,
      });
      log.logResponse({
        context, toolName: 'browser_session_open', toolArgs: {},
        result: () => `Opened browser session ${handle(3)}.`, isError: () => false, code: () => '', tabSnapshot: () => undefined,
      });
      log.logResponse({
        context, toolName: 'browser_tabs', toolArgs: { action: 'list', browserSessionId: handle(4) },
        result: () => 'ok', isError: () => false, code: () => '', tabSnapshot: () => undefined,
      });
      const tab = { context: { options: { browserSessionId: handle(3) } }, url: () => 'https://example.com/' } as any;
      log.logUserAction({ name: 'fill', text: 'H' } as any, tab, "await page.fill('#name', 'H');", false);
      await vi.advanceTimersByTimeAsync(1000);
      log.logUserAction({ name: 'fill', text: 'Hi' } as any, tab, "await page.fill('#name', 'Hi');", true);
      await (log as any)._sessionFileQueue;

      expect(content).not.toContain(scanId);
      expect(content).toContain('scan_redacted_');
      expect(content).not.toContain(handle(3));
      expect(content).not.toContain(handle(4));
      expect(content).toContain(`Opened browser session ${label(handle(3))}.`);
      expect(content).toContain(`"browserSessionId": "${label(handle(4))}"`);
      expect(content).toContain(`"browserSessionId": "${label(handle(3))}"`);
      expect(content).toContain('"text": "Hi"');
      expect(content).not.toContain('"text": "H"');
      expect(label(handle(3))).not.toBe(label(handle(4)));
    } finally {
      vi.useRealTimers();
    }
  });

  it('records routing metadata apart from tool-owned arguments', async () => {
    // A page-registered WebMCP tool may define its own browserSessionId
    // argument, so the metadata route cannot be merged into the logged args.
    vi.useFakeTimers();
    try {
      const storage = createMockStorage();
      const log = new SessionLog('/unused', storage);
      const response = (toolArgs: Record<string, unknown>) => ({
        context: { options: {} },
        toolName: 'webmcp_echo',
        toolArgs,
        result: () => 'ok',
        isError: () => false,
        code: () => '',
        tabSnapshot: () => undefined,
      }) as any;
      log.logResponse(response({ browserSessionId: 42 }), { browserSessionId: handle(2) });
      log.logResponse(response({ value: 'default' }));
      await vi.advanceTimersByTimeAsync(1000);
      await (log as any)._sessionFileQueue;

      const appended = storage.appendFile.mock.calls.map(call => call[1]).join('');
      expect(appended).toContain([
        '### Tool call: webmcp_echo',
        '- Metadata',
        '```json',
        JSON.stringify({ browserSessionId: label(handle(2)) }, null, 2),
        '```',
        '- Args',
        '```json',
        JSON.stringify({ browserSessionId: 42 }, null, 2),
      ].join('\n'));
      expect(appended.match(/- Metadata/g)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a return navigation after intervening log entries', async () => {
    vi.useFakeTimers();
    try {
      const storage = createMockStorage();
      const log = new SessionLog('/unused', storage);
      const context = { options: {} } as any;
      const tab = { context, url: () => 'https://a.example/' } as any;
      const navigate = { name: 'navigate', url: 'https://a.example/' } as any;

      log.logUserAction(navigate, tab, "await page.goto('https://a.example/');", false);
      log.logResponse({
        context,
        toolName: 'browser_navigate',
        toolArgs: { url: 'https://b.example/' },
        result: () => '',
        isError: () => false,
        code: () => "await page.goto('https://b.example/');",
        tabSnapshot: () => ({ url: 'https://b.example/', ariaSnapshot: '' }),
      });
      log.logUserAction(navigate, tab, "await page.goto('https://a.example/');", false);
      log.logUserAction({ name: 'click' } as any, tab, "await page.getByText('Ready').click();", false);
      log.logUserAction(navigate, tab, "await page.goto('https://a.example/');", false);
      await vi.advanceTimersByTimeAsync(1000);

      const appended = storage.appendFile.mock.calls.map(call => call[1]).join('');
      expect(appended.match(/### User action: navigate/g)).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('write batching', () => {
    const response = (n: number, ariaSnapshot = `- text: page ${n}`) => ({
      context: { options: {} }, toolName: 'browser_snapshot', toolArgs: { n },
      result: () => `result ${n}`, isError: () => false, code: () => '',
      tabSnapshot: () => ({ url: 'https://example.com/', title: '', ariaSnapshot, modalStates: [], consoleMessages: [], downloads: [] }),
    } as any);

    afterEach(() => {
      vi.useRealTimers();
    });

    it('flushes every batch and all entries arriving during shutdown in original order', async () => {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 105 }), fc.integer({ min: 1, max: 70 }), async (before, during) => {
        const files = new Map<string, string>();
        let injected = false;
        const log = new SessionLog('/unused', {
          readFile: async file => files.get(file) ?? '',
          writeFile: async (file, value) => { files.set(file, value); },
          appendFile: async (file, value) => {
            if (!injected) {
              injected = true;
              for (let i = 0; i < during; i++)
                log.logResponse(response(before + i));
            }
            files.set(file, (files.get(file) ?? '') + value);
          },
        });
        for (let i = 0; i < before; i++)
          log.logResponse(response(i));
        await SessionLog.flushAll();
        const markdown = files.get('/unused/session.md')!;
        const ids = Array.from({ length: before + during }, (_, i) => i);
        expect([...markdown.matchAll(/^result (\d+)$/gm)].map(match => Number(match[1]))).toEqual(ids);
        for (const id of ids)
          expect(files.get('/unused/' + String(id + 1).padStart(3, '0') + '.snapshot.yml')).toBe('- text: page ' + id);
      }), { numRuns: 20, examples: [[1, 1], [50, 51]] });
    });

    it('continues appending later batches after a storage failure instead of poisoning the queue', async () => {
      const batch = fc.record({ fails: fc.boolean(), size: fc.integer({ min: 1, max: 5 }) });
      await fc.assert(fc.asyncProperty(fc.array(batch, { minLength: 1, maxLength: 10 }), async batches => {
        const stored: string[] = [];
        let failWrite = false;
        const log = new SessionLog('/unused', {
          appendFile: async (_file, text) => {
            if (failWrite)
              throw new Error('temporary write failure');
            stored.push(text);
          },
          readFile: async () => '', writeFile: async () => {},
        });
        let id = 0;
        const expected: number[] = [];
        for (const { fails, size } of [...batches, { fails: false, size: 1 }]) {
          failWrite = fails;
          for (let i = 0; i < size; i++) {
            log.logResponse(response(id));
            if (!fails)
              expected.push(id);
            id++;
          }
          await log.flush();
        }
        expect([...stored.join('').matchAll(/^result (\d+)$/gm)].map(match => Number(match[1]))).toEqual(expected);
      }), { numRuns: 20, examples: [[[{ fails: true, size: 1 }]]] });
    });

    it('writes a batch within the maximum age under continuous traffic', async () => {
      // Each entry restarted a one-second debounce, so 24 responses 250ms apart
      // produced no write at all for six seconds.
      vi.useFakeTimers();
      const storage = createMockStorage();
      const log = new SessionLog('/unused', storage);
      let firstWriteAt: number | undefined;
      for (let i = 0; i < 24; i++) {
        log.logResponse(response(i));
        await vi.advanceTimersByTimeAsync(250);
        if (firstWriteAt === undefined && storage.appendFile.mock.calls.length)
          firstWriteAt = (i + 1) * 250;
      }
      expect(firstWriteAt).toBeLessThanOrEqual(2000);
      expect(storage.appendFile.mock.calls.length).toBeGreaterThanOrEqual(3);
      await vi.advanceTimersByTimeAsync(1000);
      const written = storage.appendFile.mock.calls.map(([, content]) => content).join('');
      expect(written.match(/### Tool call: browser_snapshot/g)).toHaveLength(24);
      expect(storage.writeFile).toHaveBeenCalledTimes(24);
    });

    it('writes a full batch without waiting for the debounce', async () => {
      vi.useFakeTimers();
      const storage = createMockStorage();
      const log = new SessionLog('/unused', storage);
      for (let i = 0; i < 50; i++)
        log.logResponse(response(i));
      await vi.advanceTimersByTimeAsync(0);
      expect(storage.appendFile).toHaveBeenCalledTimes(1);
      expect(storage.appendFile.mock.calls[0][1].match(/### Tool call/g)).toHaveLength(50);
    });

    it('persists the final call and its snapshot when shutdown flushes right after it', async () => {
      // Shutdown exited before the debounced batch, and before snapshot writes
      // that were never awaited, reached disk.
      const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcp-a11y-session-flush-'));
      try {
        const writesHeld = Promise.withResolvers<void>();
        const slowly = <T>(write: () => Promise<T>) => writesHeld.promise.then(write);
        const storage = {
          readFile: (file: string) => fs.promises.readFile(file, 'utf-8'),
          writeFile: (file: string, content: string) => slowly(() => fs.promises.writeFile(file, content)),
          appendFile: (file: string, content: string) => slowly(() => fs.promises.appendFile(file, content)),
        };
        const log = new SessionLog(folder, storage);
        log.logResponse(response(1, '- text: final snapshot'));
        let flushed = false;
        const flushing = SessionLog.flushAll().then(() => { flushed = true; });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(flushed).toBe(false);
        writesHeld.resolve();
        await flushing;
        expect(await fs.promises.readFile(path.join(folder, 'session.md'), 'utf-8')).toContain('### Tool call: browser_snapshot');
        expect(await fs.promises.readFile(path.join(folder, '001.snapshot.yml'), 'utf-8')).toBe('- text: final snapshot');
        // Nothing is left for a later flush.
        await expect(SessionLog.flushAll()).resolves.toBeUndefined();
      } finally {
        await fs.promises.rm(folder, { recursive: true, force: true });
      }
    });

    it('persists an entry appended while shutdown waits for an earlier write', async () => {
      // flush() wrote the pending batch once and then only awaited in-flight
      // writes, so an entry logged during that wait stayed pending behind its
      // debounce and flushAll() resolved without it.
      const appended: string[] = [];
      const storage = {
        readFile: vi.fn(async () => ''),
        writeFile: vi.fn(async () => {}),
        appendFile: vi.fn(async (_file: string, content: string) => {
          if (!appended.length)
            log.logResponse(response(2));
          await new Promise(resolve => setTimeout(resolve, 0));
          appended.push(content);
        }),
      };
      const log = new SessionLog('/unused', storage);
      log.logResponse(response(1));
      await SessionLog.flushAll();
      const written = appended.join('');
      expect(written).toContain('result 1');
      expect(written).toContain('result 2');
      expect(storage.writeFile).toHaveBeenCalledTimes(2);
    });
  });
});
