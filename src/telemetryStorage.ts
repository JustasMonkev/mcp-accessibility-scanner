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
import { logUnhandledError } from './utils/log.js';
import { sleep } from './utils/timeout.js';
import { warnOnce } from './utils/telemetry.js';

import type { FullConfig } from './config.js';
import type { Phase } from './utils/telemetry.js';

const mib = 1024 * 1024;
const temporarySummary = /^\.scanner-summary-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;
type Usage = { count: number, bytes: number };
export type Recording = {
  session: Session;
  event: ToolEvent;
  images: Map<PageEvidence, Buffer>;
  requestedImages: number;
};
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
  private _buffered = 0;
  private _pending = 0;
  private _tail = Promise.resolve();

  constructor(outputDir: string, private readonly _options: NonNullable<FullConfig['telemetry']>) {
    this._root = path.resolve(outputDir, 'telemetry');
  }

  flush() {
    return this._tail;
  }

  async reconcileExportFailure(sessions: Set<Session>) {
    if (!sessions.size)
      return;
    try {
      await directory(this._root);
      await withLock(this._root, async () => {
        const limit = (this._options.maxTotalStorageMb ?? 2048) * mib;
        let remaining = 0;
        for (const session of sessions) {
          const dir = path.join(this._root, session.id);
          if (!(await fs.lstat(dir).catch(() => undefined))?.isDirectory() ||
              !(await fs.lstat(path.join(dir, '.scanner-' + process.pid)).catch(() => undefined))?.isFile())
            continue;
          const summary = renderSummary(session.summary(), session, 'degraded', session.skipped);
          // Recount only when we need to reclaim space from prior replacements.
          if (remaining < summary.bytes)
            remaining = limit - await inventory(this._root);
          await writeSummaries(dir, session, summary, remaining);
          remaining -= summary.bytes;
        }
      });
    } catch {
      warnOnce('Could not update telemetry summaries.');
    }
  }

  canCapture(usage: Usage, bytes = 1) {
    return usage.count < (this._options.maxScreenshots ?? 100) &&
        usage.bytes + bytes <= (this._options.maxStorageMb ?? 250) * mib;
  }

  buffer({ session, images }: Recording, page: PageEvidence, png: Buffer) {
    if (!png.length || this._buffered + png.length > 32 * mib || !this.canCapture(session.usage, png.length))
      return;
    images.set(page, png);
    this._buffered += png.length;
  }

  enqueue(record: Recording, exportStatus: string) {
    if (this._pending >= 256) {
      this.release(record);
      warnOnce('Local telemetry queue full; dropping records.');
      return;
    }
    ++this._pending;
    this._tail = this._tail.then(async () => {
      await directory(this._root);
      await withLock(this._root, async () => {
        const used = await inventory(this._root, this._options.retentionDays);
        const remaining = (this._options.maxTotalStorageMb ?? 2048) * mib - used;
        await this._write(record, exportStatus, remaining);
      });
    }).catch(() => {
      record.session.storage = 'degraded';
      this.release(record);
      warnOnce('Local storage unavailable or budget exhausted. Check output permissions, free space and telemetry limits.');
    }).finally(() => --this._pending);
  }

  release({ session, images, requestedImages }: Recording, saved?: Usage) {
    for (const png of images.values())
      this._buffered -= png.length;
    images.clear();
    const captured = saved ? saved.count - session.usage.count : 0;
    session.skipped += requestedImages - captured;
    if (saved)
      session.usage = saved;
    else
      ++session.dropped;
  }

  private async _write(record: Recording, exportStatus: string, remaining: number) {
    const { session, event, images } = record;
    const dir = path.join(this._root, session.id);
    const summary = session.summary();
    const render = (skipped: number) => renderSummary(summary, session, exportStatus, skipped);
    const reserved = render(session.skipped + record.requestedImages);
    remaining -= Buffer.byteLength(JSON.stringify(event)) + 1;
    if (remaining < reserved.bytes)
      throw new Error('Budget exhausted');

    await directory(dir);
    await fs.writeFile(path.join(dir, '.scanner-' + process.pid), '', { flag: 'wx', mode: 0o600 }).catch(error => {
      if (error.code !== 'EEXIST')
        throw error;
    });

    const usage = { ...session.usage };
    remaining -= await this._writeImages(dir, record, usage, remaining - reserved.bytes);
    try {
      await appendEvent(dir, event);
    } catch (error) {
      for (const page of images.keys()) {
        if (page.screenshot)
          await fs.unlink(path.join(dir, page.screenshot)).catch(logUnhandledError);
      }
      throw error;
    }
    this.release(record, usage);
    await writeSummaries(dir, session, render(session.skipped), remaining);
  }

  private async _writeImages(dir: string, { images, session }: Recording, usage: Usage, budget: number) {
    let written = 0;
    for (const [page, png] of images) {
      const name = 'screenshots/' + randomUUID() + '.png';
      const size = png.length + Buffer.byteLength(`,"screenshot":"${name}"`);
      if (written + size > budget || !this.canCapture(usage, png.length))
        continue;
      try {
        await directory(path.join(dir, 'screenshots'));
        await writeArtifact(path.join(dir, name), png);
        page.screenshot = name;
        ++usage.count;
        usage.bytes += png.length;
        written += size;
      } catch {
        session.storage = 'degraded';
        warnOnce('Could not write telemetry screenshot.');
      }
    }
    return written;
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
  let dir = await fs.mkdtemp(path.join(root, '.writer-'));
  try {
    await fs.writeFile(path.join(dir, owner), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; ++attempt) {
      try {
        await fs.rename(dir, lock);
        dir = lock;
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
    await fs.rm(path.join(dir, owner), { force: true }).catch(logUnhandledError);
    await fs.rmdir(dir).catch(logUnhandledError);
  }
}

async function writeSummaries(dir: string, session: Session, { json, markdown, bytes }: ReturnType<typeof renderSummary>, remaining: number) {
  try {
    if (bytes > remaining)
      throw new Error('Summary exceeds storage budget');
    await writeArtifact(path.join(dir, 'summary.json'), json, true);
    await writeArtifact(path.join(dir, 'summary.md'), markdown, true);
  } catch {
    session.storage = 'degraded';
    warnOnce('Could not update telemetry summaries.');
  }
}

async function writeArtifact(file: string, data: string | Buffer, replace = false) {
  const target = replace ? path.join(path.dirname(file), `.scanner-summary-${randomUUID()}.tmp`) : file;
  const handle = await fs.open(target, 'wx', 0o600);
  try {
    await using created = handle;
    await fs.writeFile(created, data);
    if (replace)
      await fs.rename(target, file);
  } catch (error) {
    await fs.unlink(target);
    throw error;
  }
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
    const items = await fs.readdir(dir, { withFileTypes: true });
    const owners = items.filter(item => item.isFile() && /^\.scanner-\d+$/.test(item.name));
    if (!owners.length)
      continue;
    const markers = owners.map(owner => path.join(dir, owner.name));
    const files = items.filter(item => item.isFile() && (/^(events\.jsonl|summary\.(md|json))$/.test(item.name) || temporarySummary.test(item.name)))
        .map(item => path.join(dir, item.name));
    if (items.some(item => item.isDirectory() && item.name === 'screenshots')) {
      for (const shot of await fs.readdir(shotsDir, { withFileTypes: true })) {
        if (shot.isFile() && /^[0-9a-f-]{36}\.png$/.test(shot.name))
          files.push(path.join(shotsDir, shot.name));
      }
    }
    const stats = await Promise.all([...files, ...markers].map(file => fs.lstat(file)));
    const cutoff = retentionDays && Date.now() - retentionDays * 86400000;
    if (cutoff && owners.length === 1 && stats.every(st => st.mtimeMs < cutoff) && !alive(Number(owners[0].name.slice(9)))) {
      for (const file of files)
        await fs.unlink(file);
      await fs.unlink(markers[0]);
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
  usage = { count: 0, bytes: 0 };
  skipped = 0;
  dropped = 0;
  storage = 'healthy';
  last = Date.now();
  private _pages = 0;
  private _violations: Record<string, number> = {};
  private _phases: Record<string, number> = {};
  private _tools: Record<string, { calls: number, success: number, error: number, cancelled: number, timeout: number, totalMs: number, maxMs: number }> = {};

  record(event: ToolEvent) {
    this.last = Date.now();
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
    const calls = tools.reduce((total, tool) => total + tool.calls, 0);
    return { calls, pagesScanned: this._pages, violations: { ...this._violations }, performance: { tools, phaseMs: { ...this._phases }, insights }, errors };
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
