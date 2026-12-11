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

import type { FullConfig } from '../config.js';
import type * as actions from './actions.js';
import type { Tab, TabOwner, TabSnapshot } from './tab.js';
import { printToStderr } from '../utils/terminal.js';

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
  readonly context: TabOwner;
  result(): string;
  isError(): boolean | undefined;
  code(): string;
  tabSnapshot(): Pick<TabSnapshot, 'url' | 'ariaSnapshot'> | undefined;
};

type LogEntry = {
  toolCall?: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    meta?: Record<string, unknown>;
    result: string;
    isError?: boolean;
  };
  userAction?: actions.Action;
  source: TabOwner;
  tab?: Tab;
  browserSessionId?: string;
  code: string;
  tabSnapshot?: Pick<TabSnapshot, 'url' | 'ariaSnapshot'>;
};

type ActionUpdate = { action: actions.Action; code: string };
type FlushedAction = ActionUpdate & {
  browserSessionId?: string;
  marker: string;
  pending?: ActionUpdate;
};

const sessionHandlePattern = /\b(bs|scan)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function redactSessionHandles(text: string): string {
  return text.replace(sessionHandlePattern, (handle, prefix: string) => `${prefix}_redacted_${createHash('sha256').update(handle).digest('hex').slice(0, 8)}`);
}

function renderUserAction(action: actions.Action, browserSessionId: string | undefined, code: string): string[] {
  const actionData: Record<string, unknown> = { ...action };
  delete actionData.ariaSnapshot;
  delete actionData.selector;
  delete actionData.signals;
  const loggedAction = browserSessionId !== undefined
    ? { browserSessionId, ...actionData }
    : actionData;
  const lines = [
    `### User action: ${action.name}`,
    `- Args`,
    '```json',
    JSON.stringify(loggedAction, null, 2),
    '```',
  ];
  if (code)
    lines.push(`- Code`, '```js', code, '```');
  return lines;
}

// Entries are batched: each new entry restarts a short debounce, but a batch is
// written once its oldest entry reaches the maximum age or it holds the maximum
// number of entries, so continuous traffic cannot postpone writes forever.
const flushDebounceMs = 1000;
const maxBatchAgeMs = 2000;
const maxBatchEntries = 50;

export class SessionLog {
  // Logs with unwritten entries or writes in flight, awaited at shutdown.
  private static _busyLogs = new Set<SessionLog>();
  private _folder: string;
  private _file: string;
  private _ordinal = 0;
  private _pendingEntries: LogEntry[] = [];
  private _sessionFileQueue = Promise.resolve();
  private _flushEntriesTimeout: NodeJS.Timeout | undefined;
  private _batchStartedAt: number | undefined;
  private _inFlightWrites = new Set<Promise<void>>();
  private _storage: IFileStorage;
  private _lastFlushedAction = new WeakMap<Tab, FlushedAction>();

  private _redactSecrets: ((text: string) => string) | undefined;

  constructor(sessionFolder: string, storage: IFileStorage = nodeFileStorage, redactUrlParams?: readonly string[]) {
    this._folder = sessionFolder;
    this._file = path.join(this._folder, 'session.md');
    this._storage = storage;
    this._redactSecrets = createUrlRedactor(redactUrlParams);
  }

  static async create(config: FullConfig): Promise<SessionLog> {
    const sessionFolder = await outputFile(config, `session-${Date.now()}-${createShortGuid()}`);
    await fs.promises.mkdir(sessionFolder, { recursive: true });
    printToStderr(`Session: ${sessionFolder}`);
    return new SessionLog(sessionFolder, nodeFileStorage, config.redactUrlParams);
  }

  logResponse(response: LoggedToolCall, meta?: Record<string, unknown>) {
    const entry: LogEntry = {
      toolCall: {
        toolName: response.toolName,
        toolArgs: response.toolArgs,
        meta,
        result: response.result(),
        isError: response.isError(),
      },
      source: response.context,
      code: response.code(),
      tabSnapshot: response.tabSnapshot(),
    };
    this._appendEntry(entry);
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
        flushed.pending.action = action;
        flushed.pending.code = code;
        return;
      }
      const update = { action, code };
      flushed.pending = update;
      this._sessionFileQueue = this._track(this._sessionFileQueue
          .catch(logUnhandledError)
          .then(() => this._rewriteAction(flushed, update))
          .catch(logUnhandledError));
      return;
    }
    if (action.name === 'navigate') {
      const lastContextEntry = this._pendingEntries.findLast(entry => entry.source === source);
      if (lastContextEntry?.userAction?.name === 'navigate' && lastContextEntry.tab === tab && lastContextEntry.tabSnapshot?.url === action.url)
        return;
    }
    const entry: LogEntry = {
      userAction: action,
      source,
      tab,
      browserSessionId: source.options.browserSessionId,
      code,
      tabSnapshot: {
        url: tab.url(),
        ariaSnapshot: action.ariaSnapshot || '',
      },
    };
    this._appendEntry(entry);
  }

  private async _rewriteAction(flushed: FlushedAction, update: ActionUpdate) {
    let content: string;
    try {
      content = await this._storage.readFile(this._file);
    } finally {
      // Merge updates through the read. Once the write starts, later updates
      // need their own turn on the file queue, even if this write fails.
      flushed.pending = undefined;
    }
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

  /**
   * Writes every pending entry and waits until all writes reach storage,
   * including entries appended while earlier writes were still in flight.
   */
  async flush(): Promise<void> {
    while (this._pendingEntries.length || this._inFlightWrites.size) {
      this._flushEntries();
      if (this._inFlightWrites.size)
        await Promise.all(this._inFlightWrites);
    }
    // Idle now even if a batch failed before any write was tracked.
    SessionLog._busyLogs.delete(this);
  }

  /** Flushes every session log that still has unwritten entries or writes in flight. */
  static async flushAll(): Promise<void> {
    // A log can become busy while another one is being flushed.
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
    if (this._pendingEntries.length >= maxBatchEntries || untilMaxAge <= 0) {
      this._flushEntries();
      return;
    }
    this._flushEntriesTimeout = setTimeout(() => this._flushEntries(), Math.min(flushDebounceMs, untilMaxAge));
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
      this._flushEntriesTimeout = undefined;
      this._batchStartedAt = undefined;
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
            lines.push(`- Metadata`, '```json', JSON.stringify(entry.toolCall.meta, null, 2), '```');
          lines.push(
              `- Args`,
              '```json',
              JSON.stringify(entry.toolCall.toolArgs, null, 2),
              '```',
          );
          if (entry.toolCall.result) {
            lines.push(
                entry.toolCall.isError ? `- Error` : `- Result`,
                '```',
                entry.toolCall.result,
                '```',
            );
          }
        }

        if (entry.userAction)
          lines.push(...renderUserAction(entry.userAction, entry.browserSessionId, entry.code));
        else if (entry.code)
          lines.push(`- Code`, '```js', entry.code, '```');

        if (entry.tabSnapshot) {
          const fileName = `${ordinal}.snapshot.yml`;
          void this._track(this._storage.writeFile(path.join(this._folder, fileName), this._redactSecrets?.(entry.tabSnapshot.ariaSnapshot) ?? entry.tabSnapshot.ariaSnapshot).catch(logUnhandledError));
          const marker = `- Snapshot: ${fileName}`;
          lines.push(marker);
          if (entry.userAction && entry.tab) {
            this._lastFlushedAction.set(entry.tab, {
              action: entry.userAction,
              browserSessionId: entry.browserSessionId,
              code: entry.code,
              marker,
            });
          }
        }

        lines.push('', '');
      }

      this._sessionFileQueue = this._track(this._sessionFileQueue
          .catch(logUnhandledError)
          .then(() => this._storage.appendFile(this._file, this._redact(lines.join('\n'))))
          .catch(logUnhandledError));
    } catch (error) {
      logUnhandledError(error);
    }
  }

  private _redact(text: string): string {
    const redacted = redactSessionHandles(text);
    return this._redactSecrets?.(redacted) ?? redacted;
  }
}
