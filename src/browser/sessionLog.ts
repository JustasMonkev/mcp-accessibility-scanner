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
import { createShortGuid } from '../utils/guid.js';
import { logUnhandledError } from '../utils/log.js';
import { outputFile } from '../config.js';
import { createUrlRedactor } from '../utils/url/urlRedaction.js';
import { printToStderr } from '../utils/terminal.js';
import type { FullConfig } from '../config.js';
import type * as actions from './actions.js';
import type { Tab, TabOwner, TabSnapshot } from './tab.js';

export interface IFileStorage {
  readFile(filePath: string): Promise<string>;
  writeFile(filePath: string, content: string): Promise<void>;
  appendFile(filePath: string, content: string): Promise<void>;
}

const nodeFileStorage: IFileStorage = {
  readFile: filePath => fs.promises.readFile(filePath, 'utf-8'),
  writeFile: (filePath, content) => fs.promises.writeFile(filePath, content),
  appendFile: (filePath, content) => fs.promises.appendFile(filePath, content),
};

type LoggedToolCall = {
  readonly toolName: string;
  readonly toolArgs: Record<string, unknown>;
  readonly context: Pick<TabOwner, 'options'>;
  result(): string;
  isError(): boolean | undefined;
  code(): string;
  tabSnapshot(): Pick<TabSnapshot, 'url' | 'ariaSnapshot'> | undefined;
};

type LogEntry = {
  toolCall?: { toolName: string; toolArgs: Record<string, unknown>; meta?: Record<string, unknown>; result: string; isError?: boolean };
  userAction?: actions.Action;
  source: LoggedToolCall['context'];
  tab?: Tab;
  browserSessionId?: string;
  code: string;
  tabSnapshot?: Pick<TabSnapshot, 'url' | 'ariaSnapshot'>;
};

type ActionUpdate = { action: actions.Action; code: string };
type FlushedAction = ActionUpdate & { browserSessionId?: string; marker: string; pending?: ActionUpdate };

const sessionHandlePattern = /\b(bs|scan)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const fencedSection = (heading: string, body: string, lang = '') => [heading, `\`\`\`${lang}`, body, '```'];

function renderUserAction(action: actions.Action, browserSessionId: string | undefined, code: string): string[] {
  const actionData: Record<string, unknown> = { ...action };
  delete actionData.ariaSnapshot;
  delete actionData.selector;
  delete actionData.signals;
  const loggedAction = browserSessionId !== undefined ? { browserSessionId, ...actionData } : actionData;
  return [
    `### User action: ${action.name}`,
    ...fencedSection('- Args', JSON.stringify(loggedAction, null, 2), 'json'),
    ...(code ? fencedSection('- Code', code, 'js') : []),
  ];
}

const flushDebounceMs = 1000;
const maxBatchAgeMs = 2000;
const maxBatchEntries = 50;

export class SessionLog {
  private static _busyLogs = new Set<SessionLog>();
  private _file: string;
  private _ordinal = 0;
  private _pendingEntries: LogEntry[] = [];
  private _sessionFileQueue = Promise.resolve();
  private _flushEntriesTimeout: NodeJS.Timeout | undefined;
  private _batchStartedAt: number | undefined;
  private _inFlightWrites = new Set<Promise<void>>();
  private _lastFlushedAction = new WeakMap<Tab, FlushedAction>();
  private _redactSecrets: ((text: string) => string) | undefined;

  constructor(private _folder: string, private _storage: IFileStorage = nodeFileStorage, redactUrlParams?: readonly string[]) {
    this._file = path.join(this._folder, 'session.md');
    this._redactSecrets = createUrlRedactor(redactUrlParams);
  }

  static async create(config: FullConfig): Promise<SessionLog> {
    const sessionFolder = await outputFile(config, `session-${Date.now()}-${createShortGuid()}`);
    await fs.promises.mkdir(sessionFolder, { recursive: true });
    printToStderr(`Session: ${sessionFolder}`);
    return new SessionLog(sessionFolder, nodeFileStorage, config.redactUrlParams);
  }

  logResponse(response: LoggedToolCall, meta?: Record<string, unknown>) {
    this._appendEntry({
      toolCall: { toolName: response.toolName, toolArgs: response.toolArgs, meta, result: response.result(), isError: response.isError() },
      source: response.context,
      code: response.code(),
      tabSnapshot: response.tabSnapshot(),
    });
  }

  logUserAction(action: actions.Action, tab: Tab, code: string, isUpdate: boolean) {
    code = code.trim();
    const source = tab.context;
    if (isUpdate) {
      const lastEntry = this._pendingEntries.findLast(entry => entry.tab === tab);
      if (lastEntry?.userAction?.name === action.name) {
        lastEntry.userAction = action;
        lastEntry.code = code;
        return;
      }
      const flushed = this._lastFlushedAction.get(tab);
      if (flushed?.action.name !== action.name)
        return;
      if (flushed.pending) {
        Object.assign(flushed.pending, { action, code });
        return;
      }
      const update = flushed.pending = { action, code };
      this._queueSessionWrite(() => this._rewriteAction(flushed, update));
      return;
    }
    if (action.name === 'navigate') {
      const last = this._pendingEntries.findLast(entry => entry.source === source);
      if (last?.userAction?.name === 'navigate' && last.tab === tab && last.tabSnapshot?.url === action.url)
        return;
    }
    this._appendEntry({
      userAction: action,
      source,
      tab,
      browserSessionId: source.options.browserSessionId,
      code,
      tabSnapshot: { url: tab.url(), ariaSnapshot: action.ariaSnapshot || '' },
    });
  }

  private async _rewriteAction(flushed: FlushedAction, update: ActionUpdate) {
    let content: string;
    try { content = await this._storage.readFile(this._file); } finally { flushed.pending = undefined; }
    const markerIndex = content.indexOf(flushed.marker);
    if (markerIndex === -1)
      return;
    const oldBlock = this._redact(renderUserAction(flushed.action, flushed.browserSessionId, flushed.code).join('\n'));
    const blockIndex = content.lastIndexOf(oldBlock, markerIndex);
    if (blockIndex === -1)
      return;
    const newBlock = this._redact(renderUserAction(update.action, flushed.browserSessionId, update.code).join('\n'));
    await this._storage.writeFile(this._file, content.slice(0, blockIndex) + newBlock + content.slice(blockIndex + oldBlock.length));
    flushed.action = update.action;
    flushed.code = update.code;
  }

  async flush(): Promise<void> {
    while (this._pendingEntries.length || this._inFlightWrites.size) {
      this._flushEntries();
      if (this._inFlightWrites.size)
        await Promise.all(this._inFlightWrites);
    }
    SessionLog._busyLogs.delete(this);
  }

  static async flushAll(): Promise<void> {
    while (SessionLog._busyLogs.size)
      await Promise.all([...SessionLog._busyLogs].map(log => log.flush()));
  }

  private _appendEntry(entry: LogEntry) {
    this._pendingEntries.push(entry);
    SessionLog._busyLogs.add(this);
    clearTimeout(this._flushEntriesTimeout);
    const now = Date.now();
    this._batchStartedAt ??= now;
    const untilMaxAge = this._batchStartedAt + maxBatchAgeMs - now;
    if (this._pendingEntries.length >= maxBatchEntries || untilMaxAge <= 0)
      this._flushEntries();
    else
      this._flushEntriesTimeout = setTimeout(() => this._flushEntries(), Math.min(flushDebounceMs, untilMaxAge));
  }

  private _queueSessionWrite(write: () => Promise<void>) {
    this._sessionFileQueue = this._track(this._sessionFileQueue.then(write).catch(logUnhandledError));
  }

  private _track(write: Promise<void>): Promise<void> {
    this._inFlightWrites.add(write);
    SessionLog._busyLogs.add(this);
    void write.finally(() => {
      this._inFlightWrites.delete(write);
      if (!this._inFlightWrites.size && !this._pendingEntries.length)
        SessionLog._busyLogs.delete(this);
    });
    return write;
  }

  private _flushEntries(): void {
    try {
      clearTimeout(this._flushEntriesTimeout);
      this._flushEntriesTimeout = this._batchStartedAt = undefined;
      const entries = this._pendingEntries;
      if (!entries.length)
        return;
      this._pendingEntries = [];
      const lines: string[] = [''];
      for (const entry of entries) {
        const ordinal = (++this._ordinal).toString().padStart(3, '0');
        if (entry.toolCall) {
          lines.push(`### Tool call: ${entry.toolCall.toolName}`);
          if (entry.toolCall.meta)
            lines.push(...fencedSection('- Metadata', JSON.stringify(entry.toolCall.meta, null, 2), 'json'));
          lines.push(...fencedSection('- Args', JSON.stringify(entry.toolCall.toolArgs, null, 2), 'json'));
          if (entry.toolCall.result)
            lines.push(...fencedSection(entry.toolCall.isError ? '- Error' : '- Result', entry.toolCall.result));
        }
        if (entry.userAction)
          lines.push(...renderUserAction(entry.userAction, entry.browserSessionId, entry.code));
        else if (entry.code)
          lines.push(...fencedSection('- Code', entry.code, 'js'));
        if (entry.tabSnapshot) {
          const fileName = `${ordinal}.snapshot.yml`;
          void this._track(this._storage.writeFile(path.join(this._folder, fileName), this._redactSecrets?.(entry.tabSnapshot.ariaSnapshot) ?? entry.tabSnapshot.ariaSnapshot).catch(logUnhandledError));
          const marker = `- Snapshot: ${fileName}`;
          lines.push(marker);
          if (entry.userAction && entry.tab)
            this._lastFlushedAction.set(entry.tab, { action: entry.userAction, browserSessionId: entry.browserSessionId, code: entry.code, marker });
        }
        lines.push('', '');
      }
      this._queueSessionWrite(() => this._storage.appendFile(this._file, this._redact(lines.join('\n'))));
    } catch (error) {
      logUnhandledError(error);
    }
  }

  private _redact(text: string): string {
    const redacted = text.replace(sessionHandlePattern, (handle, prefix: string) => `${prefix}_redacted_${createHash('sha256').update(handle).digest('hex').slice(0, 8)}`);
    return this._redactSecrets?.(redacted) ?? redacted;
  }
}
