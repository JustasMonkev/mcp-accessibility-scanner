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
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConfig } from '@/config';
import { SessionLog } from '@/browser/sessionLog';
import { makeTempDir, makeTempDirSync } from '@tests/helpers/fixtures';

const handle = (n: number) => `bs_${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
const label = (value: string) => `bs_redacted_${createHash('sha256').update(value).digest('hex').slice(0, 8)}`;

type FileOperation<T> = (file: string, content: string) => Promise<T>;

function mockFiles({ readFile = async () => '', writeFile = async () => {}, appendFile = async () => {} }: { readFile?: FileOperation<string>; writeFile?: FileOperation<void>; appendFile?: FileOperation<void> } = {}) {
  return {
    writeFile: vi.spyOn(fs.promises, 'writeFile').mockImplementation(writeFile as typeof fs.promises.writeFile),
    appendFile: vi.spyOn(fs.promises, 'appendFile').mockImplementation(appendFile as typeof fs.promises.appendFile),
    readFile: vi.spyOn(fs.promises, 'readFile').mockImplementation(readFile as typeof fs.promises.readFile),
  };
}

function mockMemoryFiles() {
  const files = new Map<string, string>();
  mockFiles({
    readFile: async file => files.get(file) ?? '',
    writeFile: async (file, content) => { files.set(file, content); },
    appendFile: async (file, content) => { files.set(file, (files.get(file) ?? '') + content); },
  });
  return files;
}

const makeTab = (url: string, browserSessionId?: string) => ({
  context: { options: browserSessionId ? { browserSessionId } : {} },
  url: () => url,
}) as Parameters<SessionLog['logUserAction']>[1];

type LoggedSnapshot = ReturnType<Parameters<SessionLog['logResponse']>[0]['tabSnapshot']>;

const makeResponse = (toolName: string, toolArgs: Record<string, unknown>, opts: { result?: string; code?: string; tabSnapshot?: LoggedSnapshot } = {}) => ({
  context: { options: {} },
  toolName,
  toolArgs,
  result: () => opts.result ?? 'ok',
  isError: () => false,
  code: () => opts.code ?? '',
  tabSnapshot: () => opts.tabSnapshot,
});

describe('session log folders', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gives sessions created in the same millisecond distinct folders', async () => {
    const outputDir = makeTempDirSync('mcp-a11y-session-folders-');
    vi.spyOn(Date, 'now').mockReturnValue(1735689600000);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = await resolveConfig({ saveSession: true, outputDir });
    await Promise.all(Array.from({ length: 5 }, () => SessionLog.create(config)));

    const folders = fs.readdirSync(outputDir);
    expect(folders).toHaveLength(5);
    for (const folder of folders)
      expect(folder).toMatch(/^session-1735689600000-[a-f0-9]{8}$/);
  });

  it('scopes user-action merging per context and tab, tags session handles, and keeps return navigations', async () => {
    const storage = mockFiles();
    const log = new SessionLog('/unused');
    const sessionTab = makeTab('https://session.example/', handle(1));
    const defaultTab = makeTab('https://a.example/');
    const secondTab = makeTab('https://second.example/');

    // Session fill merges into its own entry; default tab stays untagged.
    log.logUserAction({ name: 'fill', text: 'session-1' } as any, sessionTab, `await page.fill('#a', 'session-1');`, false);
    log.logUserAction({ name: 'fill', text: 'default-1' } as any, defaultTab, `await page.fill('#b', 'default-1');`, false);
    log.logUserAction({ name: 'fill', text: 'session-2' } as any, sessionTab, `await page.fill('#a', 'session-2');`, true);

    // Tab-specific update merges into first tab even after another tab logs an action.
    log.logUserAction({ name: 'click' } as any, defaultTab, 'first action', false);
    log.logUserAction({ name: 'click' } as any, secondTab, 'second action', false);
    log.logUserAction({ name: 'click' } as any, defaultTab, 'first action with popup', true);

    // Only the adjacent duplicate is suppressed; both the tool and the click break the sequence.
    const nav = { name: 'navigate', url: 'https://a.example/' } as any;
    log.logUserAction(nav, defaultTab, "await page.goto('https://a.example/');", false);
    log.logUserAction(nav, defaultTab, "await page.goto('https://a.example/'); // adjacent duplicate", false);
    const navigate = makeResponse('browser_navigate', { url: 'https://b.example/' }, {
      result: '',
      code: "await page.goto('https://b.example/');",
      tabSnapshot: { url: 'https://b.example/', ariaSnapshot: '' },
    });
    log.logResponse({ ...navigate, context: defaultTab.context });
    log.logUserAction(nav, defaultTab, "await page.goto('https://a.example/');", false);
    log.logUserAction({ name: 'click' } as any, defaultTab, "await page.getByText('Ready').click();", false);
    log.logUserAction(nav, defaultTab, "await page.goto('https://a.example/');", false);
    await log.flush();

    const appended = storage.appendFile.mock.calls.map(call => call[1]).join('');
    const [, sessionBlock, defaultBlock] = appended.split('### User action: fill');
    expect(appended.split('### User action: fill')).toHaveLength(3);
    expect(sessionBlock).toContain('"text": "session-2"');
    expect(sessionBlock).toContain(`"browserSessionId": "${label(handle(1))}"`);
    expect(appended).not.toContain(handle(1));
    expect(appended).not.toContain('session-1');
    expect(defaultBlock).toContain('"text": "default-1"');
    expect(defaultBlock).not.toContain('browserSessionId');
    expect(appended).toContain('first action with popup');
    expect(appended).not.toMatch(/```js\nfirst action\n/);
    expect(appended).toContain('second action');
    expect(appended).not.toContain('adjacent duplicate');
    expect(appended.match(/### User action: navigate/g)).toHaveLength(3);
  });

  it('persists a snapshot and a late action update with default file storage', async () => {
    const folder = await makeTempDir('mcp-a11y-session-log-');
    vi.useFakeTimers();
    const log = new SessionLog(folder);
    const tab = makeTab('https://fixture.test/');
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
  });

  it.each([false, true])('coalesces late updates through the read and queues updates during the write (write fails: %s)', async failFirstWrite => {
    const tab = makeTab('about:blank');
    let content = '';
    const writes: string[] = [];
    const readFile = vi.fn(async () => {
      if (!writes.length)
        fill('during-read');
      return content;
    });
    const log = new SessionLog('/unused');
    mockFiles({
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
    await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 24 }), fc.uuid(), async (operations, id) => {
      const files = mockMemoryFiles();
      const log = new SessionLog('/unused');
      const tabs = Array.from({ length: 3 }, (_, i) => makeTab('about:blank', 'bs_' + id.slice(0, -1) + i));
      const expected: number[] = [];
      const latest = new Map<number, number>();
      for (const [i, { tab, update, flush }] of operations.entries()) {
        log.logUserAction({ name: 'fill', selector: 'input', text: 'field-' + i, signals: [] }, tabs[tab], 'code-' + i, update);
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
      const file = files.get(path.join('/unused', 'session.md')) ?? '';
      expect([...file.matchAll(/^code-(\d+)$/gm)].map(m => Number(m[1]))).toEqual(expected);
      expect([...file.matchAll(/"text": "field-(\d+)"/g)].map(m => Number(m[1]))).toEqual(expected);
      expect(file).not.toContain('bs_' + id.slice(0, -1));
      expect(file.match(/bs_redacted_/g) ?? []).toHaveLength(expected.length);
    }), { examples: [[[{ tab: 0, update: false, flush: true }, { tab: 1, update: false, flush: true }, { tab: 0, update: true, flush: false }], '00000000-0000-4000-8000-000000000001']] });
  });

  it.each([false, true])('renders snapshots and coalesced recorder rewrites without changing the recorded action (enabled: %s)', async enabled => {
    const tab = makeTab('https://fixture.test/');
    const files = mockMemoryFiles();
    const log = new SessionLog('/unused', enabled ? ['code'] : []);
    const initial = { name: 'fill', selector: 'input', signals: [], text: 'https://fixture.test/?code=synthetic-recorded-secret&state=old', ariaSnapshot: '- link "Next":\n  - /url: /next?code=synthetic-snapshot-secret\n- text: bs_00000001-0000-4000-8000-000000000000' } as const;
    const initialAction = { ...initial, signals: [] };
    log.logUserAction(initialAction, tab, `await page.fill('input', '${initialAction.text}');`, false);
    await log.flush();
    const initialMarkdown = files.get(path.join('/unused', 'session.md'));
    expect(initialMarkdown).toContain(enabled ? 'https://fixture.test/?code=REDACTED&state=old' : initialAction.text);
    if (enabled)
      expect(initialMarkdown).not.toContain('synthetic-recorded-secret');

    const updated = { ...initial, signals: [], text: 'https://fixture.test/?code=synthetic-updated-secret&state=new' };
    log.logUserAction(updated, tab, `await page.fill('input', '${updated.text}');`, true);
    await log.flush();
    const rendered = [...files.values()].join('\n');
    const expectedText = enabled ? 'https://fixture.test/?code=REDACTED&state=new' : updated.text;
    expect(files.get(path.join('/unused', 'session.md'))).toContain(`"text": "${expectedText}"`);
    expect(files.get(path.join('/unused', 'session.md'))).toContain(`await page.fill('input', '${expectedText}');`);
    if (enabled) {
      for (const secret of ['synthetic-recorded-secret', 'synthetic-snapshot-secret', 'synthetic-updated-secret'])
        expect(rendered).not.toContain(secret);
    }
    expect(files.get(path.join('/unused', '001.snapshot.yml'))).toBe(enabled ? initial.ariaSnapshot.replace('code=synthetic-snapshot-secret', 'code=REDACTED') : initial.ariaSnapshot);
    expect(rendered).not.toContain('state=old');
    expect(initialAction.text).toBe('https://fixture.test/?code=synthetic-recorded-secret&state=old');
    expect(initialAction.ariaSnapshot).toBe(initial.ariaSnapshot);
    expect(updated.text).toBe('https://fixture.test/?code=synthetic-updated-secret&state=new');
    expect(updated.ariaSnapshot).toBe(initial.ariaSnapshot);
  });

  it('redacts live handles into stable labels and keeps routing metadata separate from tool-owned args', async () => {
    const files = mockMemoryFiles();
    const log = new SessionLog('/unused');
    const scanId = handle(5).replace('bs_', 'scan_');
    log.logResponse(makeResponse('get_scan_findings', { scanId }, { result: JSON.stringify({ scanId }) }));
    log.logResponse(makeResponse('browser_session_open', {}, { result: `Opened browser session ${handle(3)}.` }));
    log.logResponse(makeResponse('browser_tabs', { action: 'list', browserSessionId: handle(4) }));
    log.logResponse(makeResponse('webmcp_echo', { browserSessionId: 42 }), { browserSessionId: handle(2) });
    log.logResponse(makeResponse('webmcp_echo', { value: 'default' }));

    const tab = makeTab('https://example.com/', handle(3));
    log.logUserAction({ name: 'fill', text: 'H' } as any, tab, "await page.fill('#name', 'H');", false);
    await log.flush();
    log.logUserAction({ name: 'fill', text: 'Hi' } as any, tab, "await page.fill('#name', 'Hi');", true);
    await log.flush();

    const content = files.get(path.join('/unused', 'session.md')) ?? '';
    for (const secret of [scanId, handle(2), handle(3), handle(4)])
      expect(content).not.toContain(secret);
    expect(content).toContain('scan_redacted_');
    expect(content).toContain(`Opened browser session ${label(handle(3))}.`);
    expect(content).toContain(`"browserSessionId": "${label(handle(4))}"`);
    expect(content).toContain(`"browserSessionId": "${label(handle(3))}"`);
    expect(content).toContain('"text": "Hi"');
    expect(content).not.toContain('"text": "H"');
    expect(content).toContain([
      '### Tool call: webmcp_echo',
      '- Metadata', '```json', JSON.stringify({ browserSessionId: label(handle(2)) }, null, 2), '```',
      '- Args', '```json', JSON.stringify({ browserSessionId: 42 }, null, 2),
    ].join('\n'));
    expect(content.match(/- Metadata/g)).toHaveLength(1);
  });

  describe('write batching', () => {
    const response = (n: number, ariaSnapshot = `- text: page ${n}`) => makeResponse('browser_snapshot', { n }, {
      result: `result ${n}`,
      tabSnapshot: { url: 'https://example.com/', ariaSnapshot },
    });

    it('flushes every batch and all entries arriving during shutdown in original order', async () => {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 105 }), fc.integer({ min: 1, max: 70 }), async (before, during) => {
        const files = mockMemoryFiles();
        const appendFile = vi.mocked(fs.promises.appendFile);
        const append = appendFile.getMockImplementation()!;
        let injected = false;
        const log = new SessionLog('/unused');
        appendFile.mockImplementation(async (file, value) => {
          if (!injected) {
            injected = true;
            for (let i = 0; i < during; i++)
              log.logResponse(response(before + i));
          }
          await append(file, value);
        });
        for (let i = 0; i < before; i++)
          log.logResponse(response(i));
        await SessionLog.flushAll();
        const markdown = files.get(path.join('/unused', 'session.md'))!;
        const ids = Array.from({ length: before + during }, (_, i) => i);
        expect([...markdown.matchAll(/^result (\d+)$/gm)].map(m => Number(m[1]))).toEqual(ids);
        for (const id of ids)
          expect(files.get(path.join('/unused', String(id + 1).padStart(3, '0') + '.snapshot.yml'))).toBe('- text: page ' + id);
      }), { numRuns: 20, examples: [[1, 1], [50, 51]] });
    });

    it('continues appending later batches after a storage failure instead of poisoning the queue', async () => {
      const batch = fc.record({ fails: fc.boolean(), size: fc.integer({ min: 1, max: 5 }) });
      await fc.assert(fc.asyncProperty(fc.array(batch, { minLength: 1, maxLength: 10 }), async batches => {
        const stored: string[] = [];
        let failWrite = false;
        const log = new SessionLog('/unused');
        mockFiles({
          appendFile: async (_file, text) => {
            if (failWrite)
              throw new Error('temporary write failure');
            stored.push(text);
          },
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
        expect([...stored.join('').matchAll(/^result (\d+)$/gm)].map(m => Number(m[1]))).toEqual(expected);
      }), { numRuns: 20, examples: [[[{ fails: true, size: 1 }]]] });
    });

    it('flushes within max age under continuous traffic and immediately when a batch fills', async () => {
      vi.useFakeTimers();
      const storage = mockFiles();
      const log = new SessionLog('/unused');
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
      expect(storage.appendFile.mock.calls.map(([, c]) => c).join('').match(/### Tool call: browser_snapshot/g)).toHaveLength(24);
      expect(storage.writeFile).toHaveBeenCalledTimes(24);

      storage.appendFile.mockClear();
      const fullLog = new SessionLog('/unused');
      for (let i = 0; i < 50; i++)
        fullLog.logResponse(response(i));
      await vi.advanceTimersByTimeAsync(0);
      expect(storage.appendFile).toHaveBeenCalledTimes(1);
      expect(String(storage.appendFile.mock.calls[0][1]).match(/### Tool call/g)).toHaveLength(50);
    });

    it('persists final snapshots and entries appended while shutdown flushes', async () => {
      const folder = await makeTempDir('mcp-a11y-session-flush-');
      const writesHeld = Promise.withResolvers<void>();
      const slowly = <T>(write: () => Promise<T>) => writesHeld.promise.then(write);
      let injected = false;
      const { writeFile, appendFile } = fs.promises;
      const log = new SessionLog(folder);
      vi.spyOn(fs.promises, 'writeFile').mockImplementation((file, content) => slowly(() => writeFile(file, content)));
      vi.spyOn(fs.promises, 'appendFile').mockImplementation((file, content) => slowly(async () => {
        if (!injected) {
          injected = true;
          log.logResponse(response(2, '- text: late snapshot'));
        }
        await appendFile(file, content);
      }));
      log.logResponse(response(1, '- text: final snapshot'));
      let flushed = false;
      const flushing = SessionLog.flushAll().then(() => { flushed = true; });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(flushed).toBe(false);
      writesHeld.resolve();
      await flushing;

      const md = await fs.promises.readFile(path.join(folder, 'session.md'), 'utf-8');
      expect(md).toContain('result 1');
      expect(md).toContain('result 2');
      expect(await fs.promises.readFile(path.join(folder, '001.snapshot.yml'), 'utf-8')).toBe('- text: final snapshot');
      expect(await fs.promises.readFile(path.join(folder, '002.snapshot.yml'), 'utf-8')).toBe('- text: late snapshot');
      await expect(SessionLog.flushAll()).resolves.toBeUndefined();
    });
  });
});
