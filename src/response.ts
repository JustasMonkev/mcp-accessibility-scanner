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
import debug from 'debug';

import { renderModalStates } from './browser/tab.js';
import { compressAriaSnapshot } from './utils/ariaCompression.js';
import { formatConsoleMessage, truncateDataUrls } from './utils/dataUrl.js';

import type { Tab, TabSnapshot } from './browser/tab.js';
import type { CallToolResult, ResourceLink } from '@modelcontextprotocol/server';
import type { Context } from './browser/context.js';
import type { FullConfig } from './config.js';
import type { CallToolRequestContext } from './mcp/server.js';

type ProgressUpdate = {
  progress: number;
  total?: number;
  message?: string;
};

const errorsDebug = debug('pw:mcp:errors');

export class Response {
  private _result: string[] = [];
  private _notices: string[] = [];
  private _code: string[] = [];
  private _images: { contentType: string, data: Buffer }[] = [];
  private _resourceLinks: ResourceLink[] = [];
  private _context: Context;
  private readonly _config: FullConfig;
  private _includeSnapshot = false;
  private _includeSnapshotCompress: boolean | undefined;
  private _includeSnapshotBoxes: boolean | undefined;
  private _includeTabs = false;
  private _tabSnapshot: TabSnapshot | undefined;
  private _initialModalStates: Set<TabSnapshot['modalStates'][number]>;
  private _opensFileChooser = false;
  private _requestContext: CallToolRequestContext | undefined;
  private _structuredContent: Record<string, unknown> | undefined;
  private _stagedResult?: { text: string, content: Record<string, unknown>, publish: () => void };
  private _filesToDeleteOnError = new Set<string>();

  readonly toolName: string;
  readonly toolArgs: Record<string, unknown>;
  private _isError: boolean | undefined;

  constructor(context: Context, toolName: string, toolArgs: Record<string, unknown>, requestContext?: CallToolRequestContext, initialModalStates: TabSnapshot['modalStates'] = []) {
    this._context = context;
    this._config = context.config;
    this._initialModalStates = new Set(initialModalStates);
    this.toolName = toolName;
    this.toolArgs = toolArgs;
    this._requestContext = requestContext;
  }

  get context(): Context {
    return this._context;
  }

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

  isError() {
    return this._isError;
  }

  result() {
    return this._result.join('\n');
  }

  addCode(code: string) {
    this._code.push(code);
  }

  code() {
    const code = this._code.join('\n');
    if (code && this._opensFileChooser)
      return `var fileChooserPromise = page.waitForEvent('filechooser');\n${code}\nvar fileChooser = await fileChooserPromise;`;
    return code;
  }

  addImage(image: { contentType: string, data: Buffer }) {
    this._images.push(image);
  }

  images() {
    return this._images;
  }

  addResourceLink(link: ResourceLink) {
    this._resourceLinks.push(link);
    return link;
  }

  formatFilePath(filePath: string): string {
    if (this._config.filePaths === 'absolute')
      return resolve(filePath);
    if (this._config.filePaths === 'relative')
      return relative(process.cwd(), filePath) || '.';
    return filePath;
  }

  addFileResourceLink(filePath: string, options?: {
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }) {
    return this.addResourceLink({
      type: 'resource_link',
      uri: pathToFileURL(filePath).toString(),
      name: options?.name ?? basename(filePath),
      title: options?.title,
      description: options?.description,
      mimeType: options?.mimeType,
    });
  }

  deleteFileOnError(filePath: string) {
    this._filesToDeleteOnError.add(filePath);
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

  resourceLinks() {
    return this._resourceLinks;
  }

  // Only expose a handle and publish its backing state when this call can return it.
  stageResult(text: string, content: Record<string, unknown>, publish: () => void) {
    this._stagedResult = { text, content, publish };
  }

  structuredContent() {
    return this._structuredContent;
  }

  setIncludeSnapshot(compress?: boolean, boxes?: boolean) {
    this._includeSnapshot = true;
    this._includeSnapshotCompress = compress;
    this._includeSnapshotBoxes = boxes ?? this._config.snapshot?.boxes;
  }

  setIncludeTabs() {
    this._includeTabs = true;
  }

  async reportProgress(update: ProgressUpdate) {
    const progressToken = this._requestContext?._meta?.progressToken;
    if (progressToken === undefined)
      return;
    try {
      await this._requestContext?.sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken,
          progress: update.progress,
          total: update.total,
          message: update.message,
        },
      });
    } catch (error) {
      errorsDebug('Failed to send progress notification for token %o with update %o: %o', progressToken, update, error);
    }
  }

  async finish() {
    const currentTab = this._context.currentTab();
    // Report a dialog or file chooser opened by an action, even by one that returns no snapshot.
    if (this._code.length && !this._includeSnapshot && currentTab?.modalStates().length)
      this.setIncludeSnapshot();
    const [snapshot] = await Promise.all([
      this._includeSnapshot && currentTab ? currentTab.captureSnapshot(this._includeSnapshotBoxes) : undefined,
      this._refreshTabTitles(currentTab),
    ]);
    this._tabSnapshot = snapshot;
    this._opensFileChooser = !!this._code.length && !!currentTab?.modalStates().some(state => state.type === 'fileChooser' && !this._initialModalStates.has(state));
    this._addDownloadErrors();
  }

  private async _refreshTabTitles(currentTab: Tab | undefined): Promise<void> {
    const snapshotRefreshesCurrentTab = this._includeSnapshot ? currentTab : undefined;
    if (this._includeTabs)
      await this._context.updateTabTitles(snapshotRefreshesCurrentTab);
    else if (currentTab && !snapshotRefreshesCurrentTab)
      await Promise.allSettled([currentTab.updateTitle()]);
  }

  private _addDownloadErrors() {
    for (const error of this._context.takeDownloadErrors())
      this.addError(truncateDataUrls(error));
  }

  tabSnapshot(): TabSnapshot | undefined {
    return this._tabSnapshot;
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

    if (this._result.length) {
      response.push('### Result');
      response.push(this._result.join('\n'));
      response.push('');
    }

    if (this._code.length) {
      response.push(`### Ran Playwright code
\`\`\`js
${this.code()}
\`\`\``);
      response.push('');
    }

    if (this._includeSnapshot || this._includeTabs)
      response.push(...renderTabsMarkdown(this._context.tabListing(), this._includeTabs));

    if (this._tabSnapshot?.modalStates.length) {
      response.push(...renderModalStates(this._context, this._tabSnapshot.modalStates));
      response.push('');
    } else if (this._tabSnapshot) {
      response.push(renderTabSnapshot(this._tabSnapshot, file => this.formatFilePath(file), { compress: this._includeSnapshotCompress }));
      response.push('');
    }

    const imagesOnly = this._config.imageResponses === 'only' && this._images.length > 0 && !this._isError;
    const text = imagesOnly ? this._notices.join('\n') : response.join('\n');
    const content: CallToolResult['content'] = !imagesOnly || text ? [{ type: 'text', text }] : [];

    for (const link of this._resourceLinks)
      content.push(link);

    if (this._config.imageResponses !== 'omit') {
      for (const image of this._images)
        content.push({ type: 'image', data: image.data.toString('base64'), mimeType: image.contentType });
    }

    beforePublish?.();
    staged?.publish();
    return {
      content,
      structuredContent: this._structuredContent,
      isError: this._isError,
    };
  }
}

function renderTabSnapshot(tabSnapshot: TabSnapshot, formatFilePath: (file: string) => string, options: { compress?: boolean } = {}): string {
  const lines: string[] = [];
  const ariaSnapshot = options.compress ? compressAriaSnapshot(tabSnapshot.ariaSnapshot).output : tabSnapshot.ariaSnapshot;

  if (tabSnapshot.consoleMessages.length) {
    lines.push(`### New console messages`);
    if (tabSnapshot.omittedConsoleMessages)
      lines.push(`- ${tabSnapshot.omittedConsoleMessages} earlier console ${tabSnapshot.omittedConsoleMessages === 1 ? 'message' : 'messages'} omitted`);
    for (const message of tabSnapshot.consoleMessages)
      lines.push(`- ${trim(formatConsoleMessage(message), 100)}`);
    lines.push('');
  }

  if (tabSnapshot.downloads.length) {
    lines.push(`### Downloads`);
    for (const entry of tabSnapshot.downloads) {
      if (entry.error !== undefined)
        lines.push(`- Failed to download ${entry.download.suggestedFilename()}: ${truncateDataUrls(entry.error)}`);
      else if (entry.finished)
        lines.push(`- Downloaded file ${entry.download.suggestedFilename()} to ${formatFilePath(entry.outputFile)}`);
      else
        lines.push(`- Downloading file ${entry.download.suggestedFilename()} ...`);
    }
    lines.push('');
  }

  lines.push(`### Page state`);
  lines.push(`- Page URL: ${truncateDataUrls(tabSnapshot.url)}`);
  lines.push(`- Page Title: ${truncateDataUrls(tabSnapshot.title)}`);
  const status = tabSnapshot.mainDocumentStatus;
  if (status && (status.status < 200 || status.status >= 300))
    lines.push(`- HTTP status: ${status.status}${status.statusText ? ' ' + status.statusText : ''}`);
  lines.push(`- Page Snapshot:`);
  lines.push('```yaml');
  lines.push(truncateDataUrls(ariaSnapshot));
  lines.push('```');

  return lines.join('\n');
}

function renderTabsMarkdown(tabs: ReturnType<Context['tabListing']>, force = false): string[] {
  if (tabs.length === 1 && !force)
    return [];

  if (!tabs.length) {
    return [
      '### Open tabs',
      'No open tabs. Use the "browser_navigate" tool to navigate to a page first.',
      '',
    ];
  }

  const lines: string[] = ['### Open tabs'];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    const current = tab.current ? ' (current)' : '';
    lines.push(`- ${i}:${current} [${truncateDataUrls(tab.title)}] (${truncateDataUrls(tab.url)})`);
  }
  lines.push('');
  return lines;
}

function trim(text: string, maxLength: number) {
  if (text.length <= maxLength)
    return text;
  return text.slice(0, maxLength) + '...';
}
