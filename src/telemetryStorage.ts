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

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveOutputDir } from './config.js';
import { logUnhandledError } from './utils/log.js';
import { sleep } from './utils/timeout.js';
import { warnOnce } from './utils/telemetry.js';

import type { FullConfig } from './config.js';
import type { Phase } from './utils/telemetry.js';

const mib = 1024 * 1024;
export type Screenshots = Map<PageEvidence, Buffer>;
export type PageEvidence = { spanId: string, url?: string, screenshot?: string };
export type ToolEvent = {
  tool: string;
  timestamp: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  browser: string;
  status: 'success' | 'error' | 'cancelled' | 'timeout';
  errorCategory?: string;
  durationMs: number;
  pagesScanned: number;
  violations: Record<string, number>;
  pages: PageEvidence[];
  phases: { name: Phase, spanId: string, parentSpanId: string, startMs: number, durationMs: number, failed: boolean }[];
};

export class TelemetryStorage {
  private readonly _root: string;
  private readonly _options: NonNullable<FullConfig['telemetry']>;
  private _buffered = 0;
  private _pending = 0;
  private _tail = Promise.resolve();

  constructor(config: FullConfig) {
    this._root = path.resolve(resolveOutputDir(config), 'telemetry');
    this._options = config.telemetry ?? {};
  }

  flush() {
    return this._tail;
  }

  canCapture(usage: Pick<Session, 'count' | 'bytes'>, bytes = 1) {
    return usage.count < (this._options.maxScreenshots ?? 100) &&
        usage.bytes + bytes <= (this._options.maxStorageMb ?? 250) * mib;
  }

  buffer(images: Screenshots, page: PageEvidence, png: Buffer) {
    if (!png.length || this._buffered + png.length > 32 * mib)
      return;
    images.set(page, png);
    this._buffered += png.length;
  }

  enqueue(session: Session, event: ToolEvent, images: Screenshots, exportStatus: string) {
    if (this._pending >= 256) {
      this.discard(session, images);
      warnOnce('Local telemetry queue full; dropping records.');
      return;
    }
    ++this._pending;
    this._tail = this._tail.then(async () => {
      await directory(this._root);
      await withLock(this._root, async () => {
        const used = await inventory(this._root, this._options.retentionDays);
        const remaining = (this._options.maxTotalStorageMb ?? 2048) * mib - used;
        await this._write(session, event, images, exportStatus, remaining);
      });
    }).catch(() => {
      session.storage = 'degraded';
      this.discard(session, images);
      warnOnce('Local storage unavailable or budget exhausted. Check output permissions, free space and telemetry limits.');
    }).finally(() => --this._pending);
  }

  discard(session: Session, images: Screenshots) {
    ++session.dropped;
    session.skipped += images.size;
    this._release(images);
  }

  private _release(images: Screenshots) {
    for (const png of images.values())
      this._buffered -= png.length;
    images.clear();
  }

  private async _write(session: Session, event: ToolEvent, images: Screenshots, exportStatus: string, remaining: number) {
    const dir = path.join(this._root, session.id);
    const summary = session.summary();
    const render = (skipped: number) => renderSummary(summary, session, exportStatus, skipped);
    const reserved = render(session.skipped + images.size);
    remaining -= Buffer.byteLength(JSON.stringify(event)) + 1;
    if (remaining < reserved.bytes)
      throw new Error('Budget exhausted');

    await directory(dir);
    await fs.writeFile(path.join(dir, '.scanner-' + process.pid), '', { flag: 'wx', mode: 0o600 }).catch(error => {
      if (error.code !== 'EEXIST')
        throw error;
    });

    const usage = { count: session.count, bytes: session.bytes };
    for (const [page, png] of images) {
      const name = 'screenshots/' + randomUUID() + '.png';
      const size = png.length + Buffer.byteLength(`,"screenshot":"${name}"`);
      if (size + reserved.bytes > remaining || !this.canCapture(usage, png.length))
        continue;
      try {
        await directory(path.join(dir, 'screenshots'));
        await writeNew(path.join(dir, name), png);
        page.screenshot = name;
        ++usage.count;
        usage.bytes += png.length;
        remaining -= size;
      } catch {
        session.storage = 'degraded';
        warnOnce('Could not write telemetry screenshot.');
      }
    }

    try {
      await appendEvent(dir, event);
    } catch (error) {
      for (const page of images.keys()) {
        if (page.screenshot)
          await fs.unlink(path.join(dir, page.screenshot)).catch(logUnhandledError);
      }
      throw error;
    }
    session.skipped += images.size - (usage.count - session.count);
    session.count = usage.count;
    session.bytes = usage.bytes;
    this._release(images);
    try {
      const { json, markdown, bytes } = render(session.skipped);
      if (bytes > remaining)
        throw new Error('Summary exceeds storage budget');
      await replace(dir, 'summary.json', json);
      await replace(dir, 'summary.md', markdown);
    } catch {
      session.storage = 'degraded';
      warnOnce('Could not update telemetry summaries.');
    }
  }
}

function isContention(error: unknown) {
  return error instanceof Error && 'code' in error && ['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(String(error.code));
}

async function recoverLock(lock: string) {
  try {
    if (!(await fs.lstat(lock)).isDirectory())
      return;
    const entries = await fs.readdir(lock);
    if (entries.length === 1) {
      const match = /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]);
      if (!match || alive(Number(match[1])))
        return;
      await fs.unlink(path.join(lock, match[0]));
    }
    await fs.rmdir(lock);
  } catch (error) {
    if (!isContention(error) && !(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
}

async function withLock(root: string, write: () => Promise<void>) {
  const lock = path.join(root, '.write-lock');
  const owner = `${process.pid}-${randomUUID()}`;
  const staging = await fs.mkdtemp(path.join(root, '.writer-'));
  let held = false;
  try {
    await fs.writeFile(path.join(staging, owner), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; ++attempt) {
      try {
        await fs.rename(staging, lock);
        held = true;
        break;
      } catch (error) {
        if (attempt >= 40 || !isContention(error))
          throw error;
        if (!attempt)
          await recoverLock(lock);
        await sleep(20);
      }
    }
    await write();
  } finally {
    const dir = held ? lock : staging;
    await fs.rm(path.join(dir, owner), { force: true }).catch(logUnhandledError);
    await fs.rmdir(dir).catch(logUnhandledError);
  }
}

async function writeNew(file: string, data: string | Buffer) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await using created = handle;
    await fs.writeFile(created, data);
  } catch (error) {
    await fs.unlink(file);
    throw error;
  }
}

async function replace(dir: string, name: string, text: string) {
  const temp = path.join(dir, '.' + randomUUID());
  await writeNew(temp, text);
  await fs.rename(temp, path.join(dir, name)).catch(async error => {
    await fs.unlink(temp);
    throw error;
  });
}

async function appendEvent(dir: string, event: ToolEvent) {
  await using file = await fs.open(path.join(dir, 'events.jsonl'), constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  const { size } = await file.stat();
  try {
    await fs.appendFile(file, JSON.stringify(event) + '\n');
  } catch (error) {
    await file.truncate(size);
    throw error;
  }
}

async function directory(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(dir)).isDirectory())
    throw new Error('Invalid telemetry directory');
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

async function inventory(root: string, retentionDays?: number) {
  let total = 0;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^run-[0-9T.Z-]+-[0-9a-f-]{36}$/.test(entry.name))
      continue;
    const dir = path.join(root, entry.name);
    const shotsDir = path.join(dir, 'screenshots');
    const files: string[] = [];
    let pid = 0;
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory() && item.name === 'screenshots') {
        for (const shot of await fs.readdir(shotsDir, { withFileTypes: true })) {
          if (shot.isFile() && /^[0-9a-f-]{36}\.png$/.test(shot.name))
            files.push(path.join(shotsDir, shot.name));
        }
      } else if (item.isFile() && /^(events\.jsonl|summary\.(md|json)|\.scanner-\d+)$/.test(item.name)) {
        if (item.name.startsWith('.scanner-'))
          pid = Number(item.name.slice(9));
        files.push(path.join(dir, item.name));
      }
    }
    if (!pid)
      continue;
    const stats = await Promise.all(files.map(file => fs.lstat(file)));
    if (retentionDays && Date.now() - stats.reduce((max, st) => Math.max(max, st.mtimeMs), 0) > retentionDays * 86400000 && !alive(pid)) {
      await Promise.all(files.map(file => fs.unlink(file)));
      await fs.rmdir(shotsDir).catch(logUnhandledError);
      await fs.rmdir(dir).catch(logUnhandledError);
    } else {
      total += stats.reduce((sum, st) => sum + st.size, 0);
    }
  }
  return total;
}

export class Session {
  readonly id = 'run-' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID();
  count = 0;
  bytes = 0;
  skipped = 0;
  dropped = 0;
  storage = 'healthy';
  active = 0;
  last = Date.now();
  private _calls = 0;
  private _pages = 0;
  private _violations: Record<string, number> = {};
  private _phases: Record<string, number> = {};
  private _tools: Record<string, { calls: number, success: number, error: number, cancelled: number, timeout: number, totalMs: number, maxMs: number }> = {};

  record(event: ToolEvent) {
    this.last = Date.now();
    ++this._calls;
    const stats = this._tools[event.tool] ??= { calls: 0, success: 0, error: 0, cancelled: 0, timeout: 0, totalMs: 0, maxMs: 0 };
    ++stats.calls;
    ++stats[event.status];
    stats.totalMs += event.durationMs;
    stats.maxMs = Math.max(stats.maxMs, event.durationMs);
    this._pages += event.pagesScanned;
    for (const [impact, count] of Object.entries(event.violations))
      this._violations[impact] = (this._violations[impact] ?? 0) + count;
    for (const phase of event.phases)
      this._phases[phase.name] = (this._phases[phase.name] ?? 0) + phase.durationMs;
  }

  summary() {
    const tools = Object.entries(this._tools)
        .map(([tool, stats]) => ({ tool, ...stats, averageMs: Math.round(stats.totalMs / stats.calls) }))
        .sort((a, b) => b.totalMs - a.totalMs);
    const errors: { tool: string, error: number, cancelled: number, timeout: number }[] = [];
    const insights = tools.length ? [`${tools[0].tool} used the most cumulative time (${tools[0].totalMs} ms).`] : [];
    for (const t of tools) {
      if (t.error || t.cancelled || t.timeout)
        errors.push({ tool: t.tool, error: t.error, cancelled: t.cancelled, timeout: t.timeout });
      if (t.error + t.timeout >= 2)
        insights.push(`${t.tool} failed or timed out ${t.error + t.timeout} times in ${t.calls} calls.`);
      if (t.maxMs >= 5000)
        insights.push(`${t.tool} took up to ${t.maxMs} ms.`);
    }
    return { calls: this._calls, pagesScanned: this._pages, violations: { ...this._violations }, performance: { tools, phaseMs: { ...this._phases }, insights }, errors };
  }
}

function renderSummary(summary: ReturnType<Session['summary']>, { dropped, storage }: Session, otlp: string, skipped: number) {
  const { tools, insights, phaseMs } = summary.performance;
  const markdown = [
    '# Scanner performance', '',
    `${summary.calls} calls · ${summary.pagesScanned} Axe page/variant scans`,
    'Affected nodes by impact: ' + JSON.stringify(summary.violations), '',
    '| Tool | Calls | Mean ms | Max ms | Errors | Timeouts | Cancelled |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...tools.map(t => `| ${t.tool} | ${t.calls} | ${t.averageMs} | ${t.maxMs} | ${t.error} | ${t.timeout} | ${t.cancelled} |`),
    '', '## Insights', '', ...insights.map(line => '- ' + line),
    '', '## Phases (nested durations can overlap)', '',
    ...Object.entries(phaseMs).map(([name, ms]) => `- ${name}: ${ms} ms`),
    '', '## Telemetry health', '', `Storage: ${storage}. Export: ${otlp}. Dropped events: ${dropped}. Skipped screenshots: ${skipped}.`, '',
  ].join('\n');
  const health = { eventsDropped: dropped, screenshotsSkipped: skipped, storage, otlp };
  const json = JSON.stringify({ ...summary, health }, null, 2) + '\n';
  return { json, markdown, bytes: Buffer.byteLength(json) + Buffer.byteLength(markdown) };
}
