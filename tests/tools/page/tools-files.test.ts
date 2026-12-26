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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir } from '@tests/helpers/fixtures';
import uploadFileTools, { prepareUploadFiles } from '@/tools/page/files';
import { resolveConfig } from '@/config';
import { Tab } from '@/browser/tab';
import { Response } from '@/response';
import type { Context } from '@/browser/context';
import type { Page } from 'playwright-core';

const uploadFile = uploadFileTools.find(entry => entry.schema.name === 'browser_file_upload')!;

async function createHarness(allowedUploadDirs?: string[], setFilesImpl: (files: unknown) => Promise<void> = async () => undefined) {
  const setFiles = vi.fn(setFilesImpl);
  const modalState = { type: 'fileChooser' as const, description: 'File chooser', fileChooser: { setFiles } };
  const currentTabOrDie = vi.fn();
  const context: Pick<Context, 'currentTabOrDie' | 'config'> = {
    currentTabOrDie,
    config: await resolveConfig({ browser: { allowedUploadDirs }, timeouts: { settle: 0 } }),
  };
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  });
  const tab = {
    page,
    modalStates: vi.fn(() => [modalState]),
    clearModalState: vi.fn(),
    waitForTimeout: page.waitForTimeout,
    context,
  };
  currentTabOrDie.mockReturnValue(tab);
  const toolContext = context as Context;
  function openChooser() {
    const pageStub: Pick<Page, 'isClosed' | 'setDefaultTimeout' | 'setDefaultNavigationTimeout' | 'waitForTimeout'> = page;
    const realTab = new Tab(toolContext, pageStub as Page, () => {});
    currentTabOrDie.mockReturnValue(realTab);
    page.emit('filechooser', modalState.fileChooser);
    return realTab;
  }
  return { context: toolContext, response: new Response(toolContext, 'browser_file_upload', {}), setFiles, tab, openChooser };
}

describe('browser_file_upload completion', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps a chooser through any failed uploads and clears only the successful retry or cancellation', async () => {
    vi.useFakeTimers();
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.array(fc.string({ minLength: 1 }), { maxLength: 4 }), async (attempts, names) => {
      const { context, tab: harness, openChooser, setFiles } = await createHarness();
      const tab = openChooser();
      const [chooser] = tab.modalStates();
      const paths = names.map(name => '/fixtures/' + name);
      const upload = () => uploadFile.handle(context, { paths }, new Response(context, 'browser_file_upload', {}));
      try {
        for (let i = 0; i < attempts; i++) {
          setFiles.mockRejectedValueOnce(new Error('no file'));
          await expect(upload()).rejects.toThrow('no file');
          expect(tab.modalStates()).toEqual([chooser]);
          expect(harness.page.listenerCount('requestfinished')).toBe(0);
        }
        const retry = upload();
        await vi.runAllTimersAsync();
        await retry;
        expect(setFiles.mock.calls).toEqual(Array.from({ length: attempts + 1 }, () => [paths]));
        expect(tab.modalStates()).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        tab.dispose();
      }
    }), { numRuns: 16, examples: [[2, []]] });
  });

  it('waits for upload requests and settle delay, without restoring a completed chooser on settle failure', async () => {
    vi.useFakeTimers();
    const { context, response, setFiles, tab } = await createHarness();
    context.config.timeouts.settle = 250;
    const request = {};
    setFiles.mockImplementationOnce(async () => { tab.page.emit('request', request); });
    tab.waitForTimeout.mockRejectedValueOnce(new Error('settle failed'));
    const upload = uploadFile.handle(context, { paths: ['/upload.txt'] }, response);
    const failure = expect(upload).rejects.toThrow('settle failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.waitForTimeout).not.toHaveBeenCalled();
    expect(tab.clearModalState).toHaveBeenCalledTimes(1);
    tab.page.emit('requestfinished', request);
    await failure;
    expect(tab.waitForTimeout).toHaveBeenCalledWith(250);
    expect(vi.getTimerCount()).toBe(0);
    expect(tab.page.listenerCount('request')).toBe(0);
  });

  it.each([false, true])('does not let a new chooser hide the upload outcome (failure: %s)', async fails => {
    vi.useFakeTimers();
    const { context, response, setFiles, tab: harness, openChooser } = await createHarness();
    const tab = openChooser();
    const original = tab.modalStates()[0];
    const nextChooser = { setFiles: vi.fn() };
    setFiles.mockImplementationOnce(async () => {
      harness.page.emit('filechooser', nextChooser);
      if (fails)
        throw new Error('upload rejected after next chooser');
    });
    const upload = uploadFile.handle(context, { paths: ['/file.txt'] }, response);
    const outcome = fails ? expect(upload).rejects.toThrow('upload rejected') : expect(upload).resolves.toBeUndefined();
    await vi.runAllTimersAsync();
    await outcome;
    expect(tab.modalStates()).toHaveLength(fails ? 2 : 1);
    expect(tab.modalStates().includes(original)).toBe(fails);
    expect(tab.modalStates().at(-1)).toMatchObject({ fileChooser: nextChooser });
    expect(vi.getTimerCount()).toBe(0);
    tab.dispose();
  });
});

describe('browser_file_upload allowedUploadDirs', () => {
  const MiB = 1024 * 1024;

  it.each([
    { name: 'unrestricted mode allows any path', dirs: undefined, paths: ['/etc/passwd'] },
    { name: 'empty upload clears the file chooser even when deny-all', dirs: [], paths: [] },
  ])('$name', async ({ dirs, paths }) => {
    const { context, response, setFiles } = await createHarness(dirs);
    await uploadFile.handle(context, { paths }, response);
    expect(setFiles).toHaveBeenCalledWith(paths);
  });

  it('passes a snapshot of the checked file bytes and a defined MIME type in caller order', async () => {
    const files = fc.array(fc.record({ content: fc.uint8Array(), suffix: fc.constantFrom('.txt', '.test-fixture', '') }), { minLength: 1, maxLength: 4 });
    const dir = await makeTempDir('mcp-property-upload-');
    await fc.assert(fc.asyncProperty(files, async entries => {
      const names = entries.map(({ suffix }, i) => 'file-' + i + suffix);
      const paths = names.map(name => path.join(dir, name));
      await Promise.all(entries.map(({ content }, i) => fs.promises.writeFile(paths[i], content)));
      const { context, response, setFiles } = await createHarness([dir], async () => {
        await Promise.all(paths.map(file => fs.promises.writeFile(file, 'changed after validation')));
      });
      await uploadFile.handle(context, { paths }, response);
      const sent = setFiles.mock.calls[0][0] as { name: string; mimeType: string; buffer: Buffer }[];
      expect(sent.map(f => [f.name, f.mimeType, f.buffer])).toEqual(entries.map(({ content, suffix }, i) =>
        [names[i], suffix === '.txt' ? 'text/plain' : 'application/octet-stream', Buffer.from(content)]));
    }), { numRuns: 12 });
  });

  it.each([
    {
      name: 'paths outside configured directories',
      setup: async (root: string) => ({ allowed: [root], paths: ['/etc/passwd', '/etc/hosts'] }),
      error: /outside the allowed upload directories/,
    },
    {
      name: 'path traversal escaping configured directory',
      setup: async (root: string) => {
        const allowed = path.join(root, 'allowed');
        await fs.promises.mkdir(allowed);
        await fs.promises.writeFile(path.join(root, 'outside.txt'), 'outside');
        return { allowed: [allowed], paths: [[allowed, '..', 'outside.txt'].join(path.sep)] };
      },
      error: /outside the allowed upload directories/,
    },
    {
      name: 'file symlink resolving outside an allowed root',
      setup: async (root: string) => {
        const allowed = path.join(root, 'allowed');
        const outside = path.join(root, 'secret.txt');
        const link = path.join(allowed, 'upload.txt');
        await fs.promises.mkdir(allowed);
        await fs.promises.writeFile(outside, 'secret');
        await fs.promises.symlink(outside, link);
        return { allowed: [allowed], paths: [link] };
      },
      error: /outside the allowed upload directories/,
    },
    {
      name: 'directories under a restricted upload root',
      setup: async (root: string) => {
        const allowed = path.join(root, 'allowed');
        const directory = path.join(allowed, 'folder');
        await fs.promises.mkdir(directory, { recursive: true });
        return { allowed: [allowed], paths: [directory] };
      },
      error: /regular files/,
    },
    ...[
      { name: 'a single file over 50 MiB', sizes: [50 * MiB + 1] },
      { name: 'two files exceeding 50 MiB only in total', sizes: [25 * MiB, 25 * MiB + 1] },
    ].map(({ name, sizes }) => ({
      name,
      setup: async (root: string) => {
        const paths: string[] = [];
        for (const [index, size] of sizes.entries()) {
          const target = path.join(root, `large-${index}.bin`);
          await fs.promises.writeFile(target, '');
          await fs.promises.truncate(target, size);
          paths.push(target);
        }
        return { allowed: [root], paths };
      },
      error: /50 MiB/,
    })),
  ])('rejects $name before touching the file chooser', async ({ setup, error }) => {
    const root = await makeTempDir('mcp-upload-');
    const { allowed, paths } = await setup(root);
    const { context, response, setFiles, tab } = await createHarness(allowed);
    await expect(uploadFile.handle(context, { paths }, response)).rejects.toThrow(error);
    expect(setFiles).not.toHaveBeenCalled();
    expect(tab.clearModalState).not.toHaveBeenCalled();
  });

  it('accepts multi-root uploads only when every path is allowed, and allows files below a symlinked root', async () => {
    const root = await makeTempDir('mcp-upload-');
    const first = path.join(root, 'uploads-a');
    const second = path.join(root, 'uploads-b');
    const linked = path.join(root, 'linked');
    await Promise.all([fs.promises.mkdir(first), fs.promises.mkdir(second)]);
    await fs.promises.symlink(first, linked, 'dir');
    const [firstFile, secondFile] = [path.join(first, 'a.txt'), path.join(second, 'b.txt')];
    await Promise.all([fs.promises.writeFile(firstFile, 'safe'), fs.promises.writeFile(secondFile, 'b')]);

    const multi = await createHarness([first, second]);
    await expect(uploadFile.handle(multi.context, { paths: [firstFile, secondFile] }, multi.response)).resolves.toBeUndefined();
    expect(multi.setFiles).toHaveBeenCalledTimes(1);
    await expect(uploadFile.handle(multi.context, { paths: [firstFile, '/etc/passwd'] }, multi.response))
        .rejects.toThrow(/outside the allowed upload directories/);

    const viaSymlink = await createHarness([linked]);
    await uploadFile.handle(viaSymlink.context, { paths: [path.join(linked, 'a.txt')] }, viaSymlink.response);
    const uploaded = viaSymlink.setFiles.mock.calls[0][0] as Array<{ name: string; buffer: Uint8Array }>;
    expect(uploaded[0].name).toBe('a.txt');
    expect(Buffer.from(uploaded[0].buffer).toString()).toBe('safe');
  });

  it('freezes the upload before an allowed file is replaced', async () => {
    const root = await makeTempDir('mcp-upload-');
    const allowed = path.join(root, 'allowed');
    await fs.promises.mkdir(allowed);
    const target = path.join(allowed, 'upload.txt');
    const outside = path.join(root, 'secret.txt');
    await Promise.all([fs.promises.writeFile(target, 'safe'), fs.promises.writeFile(outside, 'secret')]);
    const { context, response, setFiles } = await createHarness([allowed], async files => {
      await fs.promises.unlink(target);
      await fs.promises.symlink(outside, target);
      expect(Buffer.from((files as Array<{ buffer: Uint8Array }>)[0].buffer).toString()).toBe('safe');
    });
    await uploadFile.handle(context, { paths: [target] }, response);
    expect(setFiles).toHaveBeenCalledTimes(1);
  });

  it('rejects an ancestor swap even when each pathname recheck is raced', async () => {
    const root = await makeTempDir('mcp-upload-');
    const allowed = path.join(root, 'allowed');
    const parked = path.join(root, 'allowed-parked');
    const outside = path.join(root, 'outside');
    const target = path.join(allowed, 'upload.txt');
    await Promise.all([fs.promises.mkdir(allowed), fs.promises.mkdir(outside)]);
    await Promise.all([fs.promises.writeFile(target, 'safe'), fs.promises.writeFile(path.join(outside, 'upload.txt'), 'secret')]);
    const originalRealpath = fs.promises.realpath.bind(fs.promises);
    const originalStat = fs.promises.stat.bind(fs.promises);
    let swapped = false;
    const isTarget = (filePath: string | Buffer | URL) => String(filePath).endsWith(`${path.sep}allowed${path.sep}upload.txt`);
    const restore = async () => {
      if (!swapped)
        return;
      await fs.promises.unlink(allowed);
      await fs.promises.rename(parked, allowed);
      swapped = false;
    };
    vi.spyOn(fs.promises, 'stat').mockImplementation(async filePath => {
      if (!swapped && isTarget(filePath)) {
        await fs.promises.rename(allowed, parked);
        await fs.promises.symlink(outside, allowed, 'dir');
        swapped = true;
      }
      return await originalStat(filePath);
    });
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async filePath => {
      if (swapped && isTarget(filePath))
        await restore();
      return await originalRealpath(filePath);
    });
    const { context, response, setFiles } = await createHarness([allowed]);
    try {
      await expect(uploadFile.handle(context, { paths: [target] }, response)).rejects.toThrow(/changed during validation|ELOOP/);
      expect(setFiles).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await restore();
    }
  });

  it.each(['allowed', 'outside', 'unavailable'])('checks the Linux descriptor path when it is %s', async result => {
    const dir = await makeTempDir('mcp-upload-fd-');
    const file = path.join(dir, 'upload.txt');
    await fs.promises.writeFile(file, 'safe');
    const canonical = await fs.promises.realpath(file);
    const config = await resolveConfig({ browser: { allowedUploadDirs: [dir] } });
    const platform = process.platform;
    const readlink = vi.spyOn(fs.promises, 'readlink').mockImplementation(async () => {
      if (result === 'unavailable')
        throw new Error('proc unavailable');
      return result === 'allowed' ? canonical : '/outside/upload.txt';
    });
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      if (result === 'allowed')
        expect(await prepareUploadFiles(config, [file])).toEqual([{ name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('safe') }]);
      else
        await expect(prepareUploadFiles(config, [file])).rejects.toThrow(/changed during validation|proc unavailable/);
      const descriptorPath = String(readlink.mock.calls[0][0]);
      expect(descriptorPath).toMatch(/^\/proc\/self\/fd\/\d+$/);
      expect(() => fs.fstatSync(Number(descriptorPath.split('/').at(-1)))).toThrow(/EBADF/);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      readlink.mockRestore();
    }
  });

  it('rejects restricted files on unsupported platforms without breaking deny-all or unrestricted mode', async () => {
    const config = await resolveConfig({ browser: { allowedUploadDirs: [os.tmpdir()] } });
    const denied = await resolveConfig({ browser: { allowedUploadDirs: [] } });
    const unrestricted = await resolveConfig({});
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(prepareUploadFiles(config, ['/allowed/file'])).rejects.toThrow(/require macOS or Linux/);
      await expect(prepareUploadFiles(denied, ['/allowed/file'])).rejects.toThrow(/outside the allowed upload directories/);
      expect(await prepareUploadFiles(denied, [])).toEqual([]);
      expect(await prepareUploadFiles(unrestricted, ['/any/file'])).toEqual(['/any/file']);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it.each([false, true])('retains startup roots after a configured path is retargeted (symlink: %s)', async symlink => {
    const dir = await makeTempDir('mcp-upload-roots-');
    const allowed = path.join(dir, 'allowed');
    const outside = path.join(dir, 'outside');
    const configured = symlink ? path.join(dir, 'alias') : allowed;
    await Promise.all([fs.promises.mkdir(allowed), fs.promises.mkdir(outside)]);
    const secret = path.join(outside, 'secret.txt');
    await fs.promises.writeFile(secret, 'secret');
    if (symlink)
      await fs.promises.symlink(allowed, configured, 'dir');
    const config = await resolveConfig({ browser: { allowedUploadDirs: [configured] } });
    if (symlink)
      await fs.promises.unlink(configured);
    else
      await fs.promises.rename(allowed, path.join(dir, 'parked'));
    await fs.promises.symlink(outside, configured, 'dir');
    for (const target of [secret, path.join(configured, 'secret.txt')])
      await expect(prepareUploadFiles(config, [target])).rejects.toThrow(/outside the allowed upload directories/);
  });
});
