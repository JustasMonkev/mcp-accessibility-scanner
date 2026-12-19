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

import childProcess, { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import installTools from '../../../src/tools/session/install.js';
import { Response } from '../../../src/response.js';
import type { Context } from '../../../src/browser/context.js';

const mocks = vi.hoisted(() => ({ fork: vi.fn(), execFile: vi.fn() }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  Object.defineProperty(mocks.execFile, promisify.custom, {
    value: (...args: unknown[]) => new Promise((resolve, reject) => {
      mocks.execFile(...args, (error: unknown, stdout: string, stderr: string) => {
        if (error)
          reject(error);
        else
          resolve({ stdout, stderr });
      });
    }),
  });
  return { ...actual, default: { ...actual, fork: mocks.fork, execFile: mocks.execFile }, fork: mocks.fork, execFile: mocks.execFile };
});

const install = installTools[0];
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const architecture = Object.getOwnPropertyDescriptor(process, 'arch')!;
let nativeArchitecture = 'Arm64';
let architectureError: childProcess.ExecException | null = null;

function runInstall(browser: Partial<Context['config']['browser']> = {}) {
  const ctx = { config: { browser } } as Context;
  const response = new Response(ctx, 'browser_install', {});
  return { promise: install.handle(ctx, {}, response), response };
}

describe('browser_install platform selection', () => {
  beforeEach(() => {
    mocks.fork.mockReset().mockImplementation(() => {
      const child = new ChildProcess();
      // Bun exposes these as getters, so they cannot be assigned.
      Object.defineProperty(child, 'stdout', { value: new PassThrough() });
      Object.defineProperty(child, 'stderr', { value: new PassThrough() });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });
    nativeArchitecture = 'Arm64';
    architectureError = null;
    mocks.execFile.mockReset().mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback !== 'function')
        throw new Error('Architecture query must provide a callback');
      queueMicrotask(() => callback(architectureError, `${nativeArchitecture}\r\n`, ''));
      return new ChildProcess();
    });
    vi.stubEnv('SYSTEMROOT', 'C:\\Windows');
    vi.stubEnv('windir', undefined);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    Object.defineProperty(process, 'arch', { value: 'x64' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process, 'arch', architecture);
    vi.unstubAllEnvs();
  });

  it.each(['spawn', 'exit'])('reports installer %s failures', async failure => {
    mocks.fork.mockImplementationOnce(() => {
      const child = new ChildProcess();
      Object.defineProperty(child, 'stderr', { value: new PassThrough() });
      queueMicrotask(() => {
        if (failure === 'spawn') {
          child.emit('error', new Error('spawn failed'));
        } else {
          child.stderr!.emit('data', 'download failed');
          child.emit('close', 1);
        }
      });
      return child;
    });
    await expect(runInstall({ browserName: 'chromium' }).promise)
        .rejects.toThrow(failure === 'spawn' ? 'spawn failed' : 'Failed to install browser: download failed');
  });

  it.each([
    { name: 'ARM64 Windows with arm64 Node', arch: 'arm64', browser: { launchOptions: { channel: 'chrome' } }, error: /Windows ARM64.*native Chrome.*executablePath/ },
    { name: 'ARM64 Windows with x64 Node', arch: 'x64', browser: { launchOptions: { channel: 'chrome-beta' } }, error: /Windows ARM64.*native Chrome.*executablePath/ },
    { name: 'ARM64 Windows with ia32 Node', arch: 'ia32', browser: { launchOptions: { channel: 'chrome' } }, error: /Windows ARM64.*native Chrome.*executablePath/ },
    { name: 'default channel on ARM64 Windows', browser: {}, error: /Windows ARM64/ },
    { name: 'explicit channel precedence over browserName', browser: { launchOptions: { channel: 'chrome' }, browserName: 'chromium' as const }, error: /Windows ARM64/ },
    { name: 'unrecognized native Windows architecture', native: '', browser: { launchOptions: { channel: 'chrome' } }, error: /Cannot verify.*Windows.*executablePath/ },
    { name: 'PowerShell detection failure', execErr: 'PowerShell unavailable', browser: { launchOptions: { channel: 'chrome-beta' } }, error: /Cannot verify.*Windows.*executablePath/ },
    { name: 'relative Windows system directory', systemRoot: 'workspace\\Windows', browser: {}, error: /Cannot verify.*Windows/, noExec: true },
  ])('fails closed before installing: $name', async ({ arch, native, execErr, systemRoot, browser, error, noExec }) => {
    if (arch)
      Object.defineProperty(process, 'arch', { value: arch });
    if (native !== undefined)
      nativeArchitecture = native;
    if (execErr)
      architectureError = Object.assign(new Error(execErr), { cmd: 'powershell.exe' });
    if (systemRoot)
      vi.stubEnv('SYSTEMROOT', systemRoot);
    await expect(runInstall(browser).promise).rejects.toThrow(error);
    expect(mocks.fork).not.toHaveBeenCalled();
    if (noExec)
      expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it.each([
    { platform: 'win32', native: 'X64', browser: { launchOptions: { channel: 'chrome' } }, expected: 'chrome', probe: true },
    { platform: 'win32', native: 'X86', browser: { launchOptions: { channel: 'chrome' } }, expected: 'chrome', probe: true },
    { platform: 'darwin', native: 'Arm64', browser: { launchOptions: { channel: 'chrome' } }, expected: 'chrome', probe: false },
    { platform: 'win32', native: 'Arm64', browser: { launchOptions: { channel: 'chromium' } }, expected: 'chromium', probe: false },
    { platform: 'win32', native: 'Arm64', browser: { browserName: 'chromium' as const }, expected: 'chromium', probe: false },
  ])('delegates installer for $platform/$native/$expected', async ({ platform: osName, native, browser, expected, probe }) => {
    Object.defineProperty(process, 'platform', { value: osName });
    nativeArchitecture = native;
    const { promise, response } = runInstall(browser);
    await promise;
    expect(mocks.fork).toHaveBeenCalledWith(expect.stringMatching(/[/\\]cli\.js$/), ['install', expected], { stdio: 'pipe' });
    expect(response.result()).toContain(`Browser ${expected} installed successfully.`);
    if (!probe)
      expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it.each([
    { systemRoot: 'D:\\Windows with spaces', windir: 'E:\\Windows', expected: 'D:\\Windows with spaces\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
    { systemRoot: undefined, windir: 'E:\\Windows', expected: 'E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
    { systemRoot: undefined, windir: undefined, expected: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
  ])('queries system PowerShell using bounded native OS check (%j)', async ({ systemRoot, windir, expected }) => {
    vi.stubEnv('SYSTEMROOT', systemRoot);
    vi.stubEnv('windir', windir);
    await expect(runInstall().promise).rejects.toThrow(/Windows ARM64/);
    expect(mocks.execFile).toHaveBeenCalledWith(expected, [
      '-NoProfile', '-NonInteractive', '-Command', expect.any(String),
    ], { encoding: 'utf8', timeout: 120000, windowsHide: true }, expect.any(Function));
    const script = mocks.execFile.mock.calls[0][1]?.[3];
    for (const snippet of ['Add-Type', 'IsWow64Process2(currentProcess.Handle, out processMachine, out nativeMachine)', 'switch (nativeMachine)', 'case 0xAA64: return "Arm64";', 'case 0x8664: return "X64";', 'case 0x014c: return "X86";'])
      expect(script).toContain(snippet);
    expect(script).not.toMatch(/RuntimeInformation|process\.arch|os\.machine|\$env:|switch \(processMachine\)/);
    expect(mocks.fork).not.toHaveBeenCalled();
  });

  it('dispatches the requested installer only when its native platform is supported', async () => {
    const os = fc.constantFrom('win32', 'darwin', 'linux');
    const machine = fc.oneof(fc.constantFrom('Arm64', 'X64', 'X86'), fc.string({ maxLength: 8 }));
    const selected = fc.constantFrom('chrome', 'chrome-beta', 'chromium', 'firefox', 'webkit');
    await fc.assert(fc.asyncProperty(os, machine, fc.constantFrom('x64', 'arm64', 'ia32'), selected, async (osName, native, nodeArch, channel) => {
      Object.defineProperty(process, 'platform', { value: osName });
      Object.defineProperty(process, 'arch', { value: nodeArch });
      nativeArchitecture = native;
      mocks.fork.mockClear();
      mocks.execFile.mockClear();
      const { promise } = runInstall({ launchOptions: { channel } });
      const needsProbe = osName === 'win32' && ['chrome', 'chrome-beta'].includes(channel);
      if (needsProbe && !['X64', 'X86'].includes(native.trim())) {
        await expect(promise).rejects.toThrow(/Windows/);
        expect(mocks.fork).not.toHaveBeenCalled();
      } else {
        await promise;
        expect(mocks.fork).toHaveBeenCalledExactlyOnceWith(expect.any(String), ['install', channel], expect.any(Object));
      }
      expect(mocks.execFile).toHaveBeenCalledTimes(needsProbe ? 1 : 0);
    }), { examples: [['win32', 'Arm64', 'x64', 'chrome'], ['win32', ' X64 ', 'arm64', 'chrome-beta']] });
  });
});
