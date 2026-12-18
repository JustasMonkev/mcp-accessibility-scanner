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

import fs from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderModalStates } from './browser/tab.js';
import { compressAriaSnapshot } from './utils/ariaCompression.js';
import { formatConsoleMessage, truncateDataUrls } from './utils/dataUrl.js';
import { debug } from './utils/log.js';

import type { Tab, TabSnapshot } from './browser/tab.js';
import type { CallToolResult, ResourceLink } from '@modelcontextprotocol/server';
import type { Context } from './browser/context.js';
import type { CallToolRequestContext } from './mcp/server.js';

const errorsDebug = debug('pw:mcp:errors');

export class Response {
  private _result: string[] = [];
  private _notices: string[] = [];
  private _code: string[] = [];
  private _images: { contentType: string, data: Buffer }[] = [];
  private _resourceLinks: ResourceLink[] = [];
  private _includeSnapshot = false;
  private _includeSnapshotCompress: boolean | undefined;
  private _includeSnapshotBoxes: boolean | undefined;
  private _includeTabs = false;
  private _tabSnapshot: TabSnapshot | undefined;
  private _finishedOnTab: Tab | undefined;
  private _acknowledgedTab: Tab | undefined;
  private _initialModalStates: Set<TabSnapshot['modalStates'][number]>;
  private _opensFileChooser = false;
  private _structuredContent: Record<string, unknown> | undefined;
  private _stagedResult?: { text: string, content: Record<string, unknown>, publish: () => void };
  private _filesToDeleteOnError = new Set<string>();
  private _isError: boolean | undefined;

  constructor(
    private _context: Context,
    readonly toolName: string,
    readonly toolArgs: Record<string, unknown>,
    private _requestContext?: CallToolRequestContext,
    initialModalStates: TabSnapshot['modalStates'] = [],
  ) {
    this._initialModalStates = new Set(initialModalStates);
  }

  get context(): Context { return this._context; }
  isError() { return this._isError; }
  result() { return this._result.join('\n'); }
  addCode(code: string) { this._code.push(code); }
  addImage(image: { contentType: string, data: Buffer }) { this._images.push(image); }
  images() { return this._images; }
  deleteFileOnError(filePath: string) { this._filesToDeleteOnError.add(filePath); }
  resourceLinks() { return this._resourceLinks; }
  stageResult(text: string, content: Record<string, unknown>, publish: () => void) { this._stagedResult = { text, content, publish }; }
  structuredContent() { return this._structuredContent; }
  setIncludeTabs() { this._includeTabs = true; }
  tabSnapshot(): TabSnapshot | undefined { return this._tabSnapshot; }
  acknowledgedTab(): Tab | undefined { return this._acknowledgedTab; }

  addResult(result: string, structuredContent?: Record<string, unknown>) {
    this._result.push(result);
    if (structuredContent)
      this._structuredContent = structuredContent;
  }

  addNotice(notice: string) {
    this._notices.push(notice);
    this._result.push(notice);
  }

  addError(error: string, structuredContent?: Record<string, unknown>) {
    this.addResult(error, structuredContent);
    this._isError = true;
  }

  code() {
    const code = this._code.join('\n');
    return code && this._opensFileChooser
      ? `var fileChooserPromise = page.waitForEvent('filechooser');\n${code}\nvar fileChooser = await fileChooserPromise;`
      : code;
  }

  formatFilePath(filePath: string): string {
    if (this._context.config.filePaths === 'absolute')
      return resolve(filePath);
    if (this._context.config.filePaths === 'relative')
      return relative(process.cwd(), filePath) || '.';
    return filePath;
  }

  addFileResourceLink(filePath: string, options?: { name?: string; title?: string; description?: string; mimeType?: string }) {
    const link: ResourceLink = { type: 'resource_link', uri: pathToFileURL(filePath).toString(), name: options?.name ?? basename(filePath), ...options };
    this._resourceLinks.push(link);
    return link;
  }

  async cleanupFilesOnError() {
    const files = [...this._filesToDeleteOnError];
    this._filesToDeleteOnError.clear();
    const deletions = await Promise.allSettled(files.map(file => fs.promises.rm(file, { force: true })));
    const deletedUris = new Set<string>();
    for (const [index, result] of deletions.entries()) {
      if (result.status === 'fulfilled')
        deletedUris.add(pathToFileURL(files[index]).toString());
      else
        this._filesToDeleteOnError.add(files[index]);
    }
    this._resourceLinks = this._resourceLinks.filter(link => !deletedUris.has(link.uri));
    const failure = deletions.find(result => result.status === 'rejected');
    if (failure)
      throw failure.reason;
  }

  setIncludeSnapshot(compress?: boolean, boxes?: boolean) {
    this._includeSnapshot = true;
    this._includeSnapshotCompress = compress;
    this._includeSnapshotBoxes = boxes ?? this._context.config.snapshot?.boxes;
  }

  async reportProgress(update: { progress: number; total?: number; message?: string }) {
    const progressToken = this._requestContext?._meta?.progressToken;
    if (progressToken === undefined)
      return;
    try {
      await this._requestContext?.sendNotification({ method: 'notifications/progress', params: { progressToken, ...update } });
    } catch (error) {
      errorsDebug('Failed to send progress notification for token %O with update %O: %O', progressToken, update, error);
    }
  }

  async finish() {
    const currentTab = this._context.currentTab();
    if (this._code.length && !this._includeSnapshot && currentTab?.modalStates().length)
      this.setIncludeSnapshot();
    const snapshotRefreshesCurrentTab = this._includeSnapshot ? currentTab : undefined;
    const refreshTitles = this._includeTabs
      ? this._context.updateTabTitles(snapshotRefreshesCurrentTab)
      : currentTab && !snapshotRefreshesCurrentTab && Promise.allSettled([currentTab.updateTitle()]);
    const [snapshot] = await Promise.all([
      this._includeSnapshot && currentTab ? currentTab.captureSnapshot(this._includeSnapshotBoxes) : undefined,
      refreshTitles,
    ]);
    this._tabSnapshot = snapshot;
    this._finishedOnTab = currentTab;
    this._opensFileChooser = !!this._code.length && !!currentTab?.modalStates().some(state => state.type === 'fileChooser' && !this._initialModalStates.has(state));
    this._addDownloadErrors();
  }

  private _addDownloadErrors() {
    for (const error of this._context.takeDownloadErrors())
      this.addError(truncateDataUrls(error));
  }

  serialize(beforePublish?: () => void): Pick<CallToolResult, 'content' | 'structuredContent' | 'isError'> {
    this._addDownloadErrors();
    const staged = this._isError ? undefined : this._stagedResult;
    this._stagedResult = undefined;
    if (staged) {
      this._requestContext?.signal.throwIfAborted();
      this.addResult(staged.text, staged.content);
    }
    const response: string[] = [];
    if (this._result.length)
      response.push('### Result', this._result.join('\n'), '');
    if (this._code.length)
      response.push(`### Ran Playwright code\n\`\`\`js\n${this.code()}\n\`\`\``, '');
    if (this._includeSnapshot || this._includeTabs) {
      const tabs = this._context.tabListing();
      if (!tabs.length)
        response.push('### Open tabs', 'No open tabs. Use the "browser_navigate" tool to navigate to a page first.', '');
      else if (tabs.length > 1 || this._includeTabs)
        response.push('### Open tabs', ...tabs.map((tab, i) => `- ${i}:${tab.current ? ' (current)' : ''} [${truncateDataUrls(tab.title)}] (${truncateDataUrls(tab.url)})`), '');
      if (tabs.length > 1 || this._includeTabs)
        this._acknowledgedTab = this._context.currentTab();
    }
    if (this._tabSnapshot?.modalStates.length) {
      response.push(...renderModalStates(this._context, this._tabSnapshot.modalStates), '');
    } else if (this._tabSnapshot) {
      appendTabSnapshot(response, this._tabSnapshot, file => this.formatFilePath(file), this._includeSnapshotCompress);
      response.push('');
    }
    const imagesOnly = this._context.config.imageResponses === 'only' && this._images.length > 0 && !this._isError;
    this._acknowledgedTab = imagesOnly ? undefined : this._acknowledgedTab ?? this._finishedOnTab;
    const text = imagesOnly ? this._notices.join('\n') : response.join('\n');
    const content: CallToolResult['content'] = !imagesOnly || text ? [{ type: 'text', text }] : [];
    content.push(...this._resourceLinks);
    if (this._context.config.imageResponses !== 'omit')
      content.push(...this._images.map(image => ({ type: 'image' as const, data: image.data.toString('base64'), mimeType: image.contentType })));
    beforePublish?.();
    staged?.publish();
    return { content, structuredContent: this._structuredContent, isError: this._isError };
  }
}

function appendTabSnapshot(lines: string[], tabSnapshot: TabSnapshot, formatFilePath: (file: string) => string, compress?: boolean): void {
  const ariaSnapshot = compress ? compressAriaSnapshot(tabSnapshot.ariaSnapshot).output : tabSnapshot.ariaSnapshot;
  if (tabSnapshot.consoleMessages.length) {
    lines.push('### New console messages');
    if (tabSnapshot.omittedConsoleMessages)
      lines.push(`- ${tabSnapshot.omittedConsoleMessages} earlier console ${tabSnapshot.omittedConsoleMessages === 1 ? 'message' : 'messages'} omitted`);
    for (const message of tabSnapshot.consoleMessages) {
      const formatted = formatConsoleMessage(message);
      lines.push(`- ${formatted.length <= 100 ? formatted : formatted.slice(0, 100) + '...'}`);
    }
    lines.push('');
  }
  if (tabSnapshot.downloads.length) {
    lines.push('### Downloads');
    if (tabSnapshot.omittedDownloads)
      lines.push(`- ${tabSnapshot.omittedDownloads} earlier ${tabSnapshot.omittedDownloads === 1 ? 'download' : 'downloads'} omitted`);
    for (const entry of tabSnapshot.downloads) {
      const name = entry.download.suggestedFilename();
      if (entry.error !== undefined)
        lines.push(`- Failed to download ${name}: ${truncateDataUrls(entry.error)}`);
      else if (entry.finished)
        lines.push(`- Downloaded file ${name} to ${formatFilePath(entry.outputFile)}`);
      else
        lines.push(`- Downloading file ${name} ...`);
    }
    lines.push('');
  }
  lines.push('### Page state', `- Page URL: ${truncateDataUrls(tabSnapshot.url)}`, `- Page Title: ${truncateDataUrls(tabSnapshot.title)}`);
  const status = tabSnapshot.mainDocumentStatus;
  if (status && (status.status < 200 || status.status >= 300))
    lines.push(`- HTTP status: ${status.status}${status.statusText ? ' ' + status.statusText : ''}`);
  lines.push('- Page Snapshot:', '```yaml', truncateDataUrls(ariaSnapshot), '```');
}
