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

import { renderModalStates, unavailableSnapshotPrefix } from './tab.js';
import { compressAriaSnapshot } from './utils/ariaCompression.js';
import { diffAriaSnapshots, elideAriaSnapshot } from './utils/ariaTree.js';
import { formatConsoleMessage, truncateDataUrls } from './utils/dataUrl.js';
import { safeIsoTimestampForFileName } from './utils/fileUtils.js';
import { createUrlRedactor } from './utils/urlRedaction.js';

import type { Tab, TabSnapshot } from './tab.js';
import type { Tool } from './tools/tool.js';
import type { CallToolResult, ResourceLink } from '@modelcontextprotocol/server';
import type { Context } from './context.js';
import type { CallToolRequestContext } from './mcp/server.js';

export type DeliveredSnapshot = { captureOrder: number, pageGeneration: number, ariaSnapshot: string | undefined };

type SnapshotView =
  | { kind: 'full' }
  | { kind: 'compressed', yaml: string }
  | { kind: 'elided', yaml: string, file: string }
  | { kind: 'incremental', changed: string, removed: string[] }
  | { kind: 'superseded', reason: 'newer' | 'tab' | 'closed' };
type TreeView = Exclude<SnapshotView, { kind: 'superseded' }>;

type ProgressUpdate = {
  progress: number;
  total?: number;
  message?: string;
};

const errorsDebug = debug('pw:mcp:errors');
const snapshotPublications = new WeakMap<Tab, Promise<void>>();
let snapshotCaptures = 0;

export class Response {
  private _result: string[] = [];
  private _notices: string[] = [];
  private _code: string[] = [];
  private _images: { contentType: string, data: Buffer }[] = [];
  private _resourceLinks: ResourceLink[] = [];
  private _context: Context;
  private _includeSnapshot = false;
  private _includeSnapshotCompress: boolean | undefined;
  private _includeSnapshotBoxes: boolean | undefined;
  private _includeSnapshotComplete = false;
  private _includeTabs = false;
  private _tabSnapshot: TabSnapshot | undefined;
  private _captureOrder = 0;
  private _snapshotTab: Tab | undefined;
  private _snapshotView: SnapshotView = { kind: 'full' };
  private _snapshotBaselines: WeakMap<Tab, DeliveredSnapshot> | undefined;
  private _elideSnapshot = true;
  private _viewBaseline: DeliveredSnapshot | undefined;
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
    this._initialModalStates = new Set(initialModalStates);
    this.toolName = toolName;
    this.toolArgs = toolArgs;
    this._requestContext = requestContext;
  }

  get context(): Context {
    return this._context;
  }

  addResult(result: string) {
    this._result.push(result);
  }

  addNotice(notice: string) {
    this._notices.push(notice);
    this._result.push(notice);
  }

  addError(error: string) {
    this._result.push(error);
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
    if (this._context.config.filePaths === 'absolute')
      return resolve(filePath);
    if (this._context.config.filePaths === 'relative')
      return relative(process.cwd(), filePath) || '.';
    return filePath;
  }

  addFileResourceLink(filePath: string, options?: {
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }) {
    return this.addResourceLink(fileResourceLink(filePath, options));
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

  setStructuredContent(content: Record<string, unknown>) {
    this._structuredContent = content;
  }

  // Only expose a handle and publish its backing state when this call can return it.
  stageResult(text: string, content: Record<string, unknown>, publish: () => void) {
    this._stagedResult = { text, content, publish };
  }

  structuredContent() {
    return this._structuredContent;
  }

  setIncludeSnapshot(compress?: boolean, boxes?: boolean, complete = false) {
    this._includeSnapshot = true;
    this._includeSnapshotCompress = compress;
    this._includeSnapshotBoxes = boxes ?? this._context.config.snapshot?.boxes;
    this._includeSnapshotComplete = complete;
  }

  setSnapshotBaselines(baselines: WeakMap<Tab, DeliveredSnapshot>) {
    this._snapshotBaselines = baselines;
  }

  disableSnapshotElision() {
    this._elideSnapshot = false;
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
    const fileChoosers = () => currentTab?.modalStates().filter(state => state.type === 'fileChooser') ?? [];
    if (this._code.length && !this._includeSnapshot && fileChoosers().length)
      this.setIncludeSnapshot();
    const tabsToUpdate = this._tabsNeedingTitleRefresh(currentTab);
    this._captureOrder = ++snapshotCaptures;
    const [snapshot] = await Promise.all([
      this._includeSnapshot && currentTab ? currentTab.captureSnapshot(this._includeSnapshotBoxes) : undefined,
      Promise.allSettled(tabsToUpdate.map(tab => tab.updateTitle())),
    ]);
    this._tabSnapshot = snapshot;
    if (snapshot && currentTab && !snapshot.modalStates.length && !snapshot.ariaSnapshot.startsWith(unavailableSnapshotPrefix)) {
      this._snapshotTab = currentTab;
      this._snapshotView = await this._snapshotViewFor(currentTab, snapshot);
    }
    this._opensFileChooser = !!this._code.length && fileChoosers().some(state => !this._initialModalStates.has(state));
    this._addDownloadErrors();
  }

  async serializeFresh(beforePublish?: () => void): Promise<ReturnType<Response['serialize']>> {
    const tab = this._snapshotTab;
    const snapshot = this._tabSnapshot;
    if (!tab || !snapshot)
      return this.serialize(beforePublish);
    const published = (snapshotPublications.get(tab) ?? Promise.resolve()).then(() => this._serializeRightView(tab, snapshot, beforePublish));
    snapshotPublications.set(tab, published.then(() => {}, () => {}));
    return await published;
  }

  private async _serializeRightView(tab: Tab, snapshot: TabSnapshot, beforePublish?: () => void): Promise<ReturnType<Response['serialize']>> {
    for (;;) {
      const supersededBy = this._supersededBy(tab);
      const staged = this._snapshotView;
      if (supersededBy ? staged.kind === 'superseded' && staged.reason === supersededBy : staged.kind !== 'superseded' && (staged.kind !== 'elided' || this._publishesSnapshot()) && (!this._choosesSnapshotForm() || this._baselineFor(tab) === this._viewBaseline))
        return this.serialize(beforePublish);
      this._snapshotView = supersededBy ? { kind: 'superseded', reason: supersededBy } : await this._snapshotViewFor(tab, snapshot);
      if (staged.kind === 'elided')
        await this._discardElidedFile(staged.file);
    }
  }

  private _supersededBy(tab: Tab): 'newer' | 'tab' | 'closed' | undefined {
    if (!this._context.tabs().includes(tab))
      return 'closed';
    if (!tab.isCurrentTab())
      return 'tab';
    const published = this._snapshotBaselines?.get(tab);
    return published && published.captureOrder > this._captureOrder && this._context.config.snapshot?.mode !== 'full' ? 'newer' : undefined;
  }

  private _publishesSnapshot(): boolean {
    return !this._imagesOnly() && !this._requestContext?.signal.aborted;
  }

  private _imagesOnly(): boolean {
    return this._context.config.imageResponses === 'only' && this._images.length > 0 && !this._isError;
  }

  private _choosesSnapshotForm(): boolean {
    return this._context.config.snapshot?.mode !== 'full' && !this._includeSnapshotComplete && (!!this._snapshotBaselines || this._elideSnapshot);
  }

  private _baselineFor(tab: Tab): DeliveredSnapshot | undefined {
    return this._initialModalStates.size ? undefined : this._snapshotBaselines?.get(tab);
  }

  private async _discardElidedFile(file: string) {
    const uri = pathToFileURL(file).toString();
    this._resourceLinks = this._resourceLinks.filter(link => link.uri !== uri);
    await fs.promises.rm(file, { force: true }).catch(error => errorsDebug('Failed to remove the unsent full page snapshot %s: %o', file, error));
  }

  private async _snapshotViewFor(tab: Tab, snapshot: TabSnapshot): Promise<TreeView> {
    const compressed = this._includeSnapshotCompress ? compressAriaSnapshot(snapshot.ariaSnapshot).output : snapshot.ariaSnapshot;
    const full: TreeView = compressed === snapshot.ariaSnapshot ? { kind: 'full' } : { kind: 'compressed', yaml: compressed };
    if (!this._choosesSnapshotForm())
      return full;
    this._viewBaseline = this._baselineFor(tab);
    const fullBytes = this._snapshotBytes(snapshot, full);
    const best = this._incrementalView(snapshot, this._viewBaseline, fullBytes) ?? { view: full, bytes: fullBytes };
    if (!this._elideSnapshot || !this._publishesSnapshot() || (best.view.kind === 'incremental' && !best.view.changed && !best.view.removed.length))
      return best.view;
    const elided = elideAriaSnapshot(snapshot.ariaSnapshot);
    if (!elided.elided || this._snapshotBytes(snapshot, { kind: 'compressed', yaml: elided.yaml }) >= best.bytes)
      return best.view;
    let file: string | undefined;
    try {
      file = await this._context.outputFile(`page-${safeIsoTimestampForFileName()}.yml`);
      const view: TreeView = { kind: 'elided', yaml: elided.yaml, file };
      if (this._snapshotBytes(snapshot, view, fileResourceLink(file)) >= best.bytes)
        return best.view;
      await fs.promises.writeFile(file, this._deliveredTree(snapshot.ariaSnapshot));
      this.addFileResourceLink(file);
      return view;
    } catch (error) {
      errorsDebug('Failed to save the full page snapshot, sending it inline instead: %o', error);
      if (file)
        await this._discardElidedFile(file);
      return best.view;
    }
  }

  private _incrementalView(snapshot: TabSnapshot, baseline: DeliveredSnapshot | undefined, limit: number): { view: TreeView, bytes: number } | undefined {
    if (baseline?.ariaSnapshot === undefined || baseline.pageGeneration !== snapshot.pageGeneration)
      return undefined;
    const before = this._deliveredTree(baseline.ariaSnapshot);
    const after = this._deliveredTree(snapshot.ariaSnapshot);
    const delta = before === after ? { changed: '', removed: [] } : diffAriaSnapshots(before, after);
    if (!delta)
      return undefined;
    const view: TreeView = { kind: 'incremental', ...delta };
    const bytes = this._snapshotBytes(snapshot, view);
    return bytes < limit ? { view, bytes } : undefined;
  }

  private _deliveredTree(ariaSnapshot: string): string {
    return this._redacted(truncateDataUrls(ariaSnapshot));
  }

  private _redacted(text: string): string {
    return createUrlRedactor(this._context.config.redactUrlParams)?.(text) ?? text;
  }

  private _snapshotBytes(snapshot: TabSnapshot, view: TreeView, link?: ResourceLink): number {
    const text = renderSnapshotBody(snapshot, view, file => this.formatFilePath(file)).join('\n');
    const content: CallToolResult['content'] = [{ type: 'text', text: this._redacted(text) }];
    if (link)
      content.push(link);
    return Buffer.byteLength(JSON.stringify(content));
  }

  private _tabsNeedingTitleRefresh(currentTab: Tab | undefined): Tab[] {
    const snapshotRefreshesCurrentTab = this._includeSnapshot ? currentTab : undefined;
    if (this._includeTabs)
      return this._context.tabs().filter(tab => tab !== snapshotRefreshesCurrentTab);
    return currentTab && !snapshotRefreshesCurrentTab ? [currentTab] : [];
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
      this.addResult(staged.text);
      this.setStructuredContent(staged.content);
    }
    const publishedBaseline = this._snapshotTab && this._snapshotBaselines?.get(this._snapshotTab);
    if (this._snapshotView.kind === 'incremental' && this._tabSnapshot && publishedBaseline !== this._viewBaseline)
      this._snapshotView = this._incrementalView(this._tabSnapshot, publishedBaseline, this._snapshotBytes(this._tabSnapshot, { kind: 'full' }))?.view ?? { kind: 'full' };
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
      response.push(...renderTabsMarkdown(this._context.tabs(), this._includeTabs));

    if (this._tabSnapshot?.modalStates.length) {
      response.push(...renderModalStates(this._context, this._tabSnapshot.modalStates));
      response.push('');
    } else if (this._tabSnapshot) {
      response.push(renderTabSnapshot(this._tabSnapshot, this._snapshotView, file => this.formatFilePath(file), this._context.tools));
      response.push('');
    }

    const imagesOnly = this._imagesOnly();
    const text = imagesOnly ? this._notices.join('\n') : response.join('\n');
    const content: CallToolResult['content'] = !imagesOnly || text ? [{ type: 'text', text }] : [];

    for (const link of this._resourceLinks)
      content.push(link);

    if (this._context.config.imageResponses !== 'omit') {
      for (const image of this._images)
        content.push({ type: 'image', data: image.data.toString('base64'), mimeType: image.contentType });
    }

    beforePublish?.();
    staged?.publish();
    if (this._snapshotTab && this._tabSnapshot && this._snapshotView.kind !== 'superseded' && this._publishesSnapshot()) {
      this._snapshotBaselines?.set(this._snapshotTab, {
        captureOrder: this._captureOrder,
        pageGeneration: this._tabSnapshot.pageGeneration,
        ariaSnapshot: this._snapshotView.kind === 'compressed' ? undefined : this._tabSnapshot.ariaSnapshot,
      });
    }
    return {
      content,
      structuredContent: this._structuredContent,
      isError: this._isError,
    };
  }
}

function fileResourceLink(filePath: string, options?: { name?: string, title?: string, description?: string, mimeType?: string }): ResourceLink {
  return {
    type: 'resource_link',
    uri: pathToFileURL(filePath).toString(),
    name: options?.name ?? basename(filePath),
    title: options?.title,
    description: options?.description,
    mimeType: options?.mimeType,
  };
}

function renderTabSnapshot(tabSnapshot: TabSnapshot, view: SnapshotView, formatFilePath: (file: string) => string, tools: Tool[]): string {
  const lines: string[] = [];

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
  lines.push(...(view.kind === 'superseded' ? [omittedSnapshotLine(view.reason, tools)] : renderSnapshotBody(tabSnapshot, view, formatFilePath)));
  return lines.join('\n');
}

function omittedSnapshotLine(reason: 'newer' | 'tab' | 'closed', tools: Tool[]): string {
  if (reason === 'newer')
    return '- Page Snapshot: omitted; a newer snapshot of this page was already sent. browser_snapshot returns the current tree.';
  if (reason === 'closed')
    return '- Page Snapshot: omitted; this tab was closed.';
  const callable = (name: string) => tools.some(tool => tool.schema.name === name);
  const omitted = '- Page Snapshot: omitted; this tab is no longer the current tab.';
  if (!callable('browser_tabs'))
    return `${omitted} Its tree is not available through this server.`;
  if (!callable('browser_snapshot'))
    return `${omitted} Select it with browser_tabs, which returns its tree.`;
  return `${omitted} Select it with browser_tabs, then browser_snapshot returns its tree.`;
}

function renderSnapshotBody(tabSnapshot: TabSnapshot, view: TreeView, formatFilePath: (file: string) => string): string[] {
  if (view.kind === 'incremental') {
    if (!view.changed && !view.removed.length)
      return ['- Page Snapshot (incremental): no changes since the previous snapshot of this page. browser_snapshot returns the full tree.'];
    const lines = ['- Page Snapshot (incremental): only nodes that changed since the previous snapshot of this page, with their ancestors and the sibling right before each added node; an element shown with text lines is shown with all of them. browser_snapshot returns the full tree.'];
    if (view.changed)
      lines.push('```yaml', view.changed, '```');
    if (view.removed.length)
      lines.push('- Removed since the previous snapshot:', '```yaml', view.removed.join('\n'), '```');
    return lines;
  }
  if (view.kind === 'elided')
    return ['- Page Snapshot:', '```yaml', truncateDataUrls(view.yaml), '```', `- Full snapshot (elided nodes included): ${formatFilePath(view.file)}. browser_snapshot returns the full tree.`];
  return ['- Page Snapshot:', '```yaml', truncateDataUrls(view.kind === 'compressed' ? view.yaml : tabSnapshot.ariaSnapshot), '```'];
}

function renderTabsMarkdown(tabs: Tab[], force = false): string[] {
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
    const current = tab.isCurrentTab() ? ' (current)' : '';
    lines.push(`- ${i}:${current} [${truncateDataUrls(tab.lastTitle())}] (${truncateDataUrls(tab.page.url())})`);
  }
  lines.push('');
  return lines;
}

function trim(text: string, maxLength: number) {
  if (text.length <= maxLength)
    return text;
  return text.slice(0, maxLength) + '...';
}
