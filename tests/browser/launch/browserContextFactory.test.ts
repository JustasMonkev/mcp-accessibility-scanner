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
import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const { connectOverCDP, spawnMock, startTraceViewerServerMock } = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  spawnMock: vi.fn(),
  startTraceViewerServerMock: vi.fn(async () => ({ urlPrefix: () => 'http://127.0.0.1:0' })),
}));

vi.mock('@/utils/cdpConnection', () => ({ connectOverCDP }));

vi.mock('playwright-core', () => {
  const makeBrowserType = () => ({
    connect: vi.fn(),
    launch: vi.fn(),
    launchPersistentContext: vi.fn(),
  });
  return {
    chromium: makeBrowserType(),
    firefox: makeBrowserType(),
    webkit: makeBrowserType(),
    devices: {},
  };
});

vi.mock('node:child_process', () => ({ spawn: spawnMock }));

vi.mock('playwright-core/lib/coreBundle', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  return {
    default: {
      registry: { registryDirectory: path.join(os.tmpdir(), 'mcp-a11y-test-registry'), registry: {} },
      server: { startTraceViewerServer: startTraceViewerServerMock, traceViewerPath: () => '/trace/index.html' },
    },
  };
});

import * as playwright from 'playwright-core';
import type { Browser, BrowserContext, BrowserContextOptions } from 'playwright-core';
import { assertStorageStateDoesNotResetUserProfile, assertStorageStateSupported, contextFactory } from '@/browser/browserContextFactory';
import { ExtensionContextFactory } from '@/extension/extensionContextFactory';
import { VSCodeBrowserContextFactory } from '@/vscode/browserContextFactory';
import { resolveConfig } from '@/config';
import type { Config } from '@root/config';
import { makeTempDirSync } from '@tests/helpers/fixtures';
import { settlesWithin } from '@tests/helpers/settlesWithin';

const workspaceHash = (cwd: string) => crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 7);
const stableProfileName = () => `mcp-chrome-${workspaceHash(process.cwd())}`;
const clientInfo = { name: 'vitest', version: '1.0.0' };
const makeSignal = () => new AbortController().signal;

beforeEach(() => vi.clearAllMocks());

function temporaryProfiles() {
  const directory = makeTempDirSync('mcp-a11y-profiles-');
  vi.stubEnv('PWMCP_PROFILES_DIR_FOR_TEST', directory);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  return directory;
}

function createMockBrowserContext() {
  return {
    clearCookies: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    newPage: vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) }),
    pages: vi.fn().mockReturnValue([]),
    on: vi.fn(),
    off: vi.fn(),
    setStorageState: vi.fn().mockResolvedValue(undefined),
    storageState: vi.fn().mockResolvedValue({ cookies: [], origins: [] }),
  } as any;
}

function createMockBrowser(browserContext: any) {
  return {
    close: vi.fn().mockResolvedValue(undefined),
    contexts: vi.fn().mockReturnValue([browserContext]),
    newContext: vi.fn().mockResolvedValue(browserContext),
    on: vi.fn(),
  } as any;
}

function createMockPage(url: string) {
  return {
    url: () => url,
    goto: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockChildProcess() {
  const childProcess = new EventEmitter() as any;
  childProcess.stderr = new EventEmitter();
  childProcess.exitCode = null;
  childProcess.kill = vi.fn().mockImplementation(() => {
    childProcess.exitCode = 0;
    childProcess.emit('exit', 0);
    return true;
  });
  return childProcess;
}

const makeFactory = async (browser: Config['browser'] = {}) => contextFactory(await resolveConfig({ browser }));

describe('browserContextFactory', () => {
  async function attachFactory(browser: Browser, options: { isolated?: boolean; contextOptions?: BrowserContextOptions } = {}) {
    connectOverCDP.mockResolvedValue(browser);
    return makeFactory({ cdpEndpoint: 'http://127.0.0.1:9222', ...options });
  }

  it.each([
    { mode: 'attach', browser: { cdpEndpoint: 'http://127.0.0.1:9222' } },
    { mode: 'launch', browser: { cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 } } },
  ])('rejects storage imports into existing CDP $mode contexts before capture or mutation', async ({ browser: browserOptions }) => {
    const page = createMockPage('https://app.example');
    const browserContext = createMockBrowserContext();
    browserContext.pages.mockReturnValue([page]);
    const browser = createMockBrowser(browserContext);
    connectOverCDP.mockResolvedValue(browser);
    spawnMock.mockImplementation(createMockChildProcess);
    for (const storageState of ['/missing/auth.json', { cookies: [], origins: [] }]) {
      const factory = await makeFactory({ ...browserOptions, contextOptions: { storageState } });
      await expect(factory.createContext({ name: 'vitest' }, makeSignal()))
          .rejects.toThrow(/Cannot apply --storage-state.*existing browser context.*No storage snapshot or reset/);
    }
    for (const fn of [browserContext.storageState, browserContext.setStorageState, browserContext.clearCookies, browserContext.newPage, browserContext.close, page.close, page.goto])
      expect(fn).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledTimes(2);
  });

  it('imports generated state only into a new context, never into a preexisting CDP tab or its profile', async () => {
    const item = fc.record({ name: fc.stringMatching(/^[a-z]{1,10}$/), value: fc.string({ maxLength: 30 }) });
    await fc.assert(fc.asyncProperty(fc.array(item, { maxLength: 4 }), fc.boolean(), fc.boolean(), async (localStorage, isolated, existing) => {
      const original = createMockBrowserContext();
      const fresh = createMockBrowserContext();
      const browser = createMockBrowser(original);
      browser.contexts.mockReturnValue(existing ? [original] : []);
      browser.newContext.mockResolvedValue(fresh);
      connectOverCDP.mockResolvedValue(browser);
      const storageState = { cookies: [], origins: [{ origin: 'https://app.example', localStorage }] };
      const config = await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222', isolated, contextOptions: { storageState } } });
      const result = contextFactory(config).createContext({}, makeSignal());
      if (!isolated && existing) {
        await expect(result).rejects.toThrow('Cannot apply --storage-state');
        expect(browser.newContext).not.toHaveBeenCalled();
      } else {
        const handle = await result;
        try {
          expect(handle.browserContext).toBe(fresh);
          expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState }));
        } finally {
          await handle.close();
        }
      }
      expect(original.storageState).not.toHaveBeenCalled();
      expect(original.setStorageState).not.toHaveBeenCalled();
      expect(original.close).not.toHaveBeenCalled();
      expect(connectOverCDP).toHaveBeenLastCalledWith(config.browser.cdpEndpoint, expect.objectContaining({ noDefaults: true }));
    }), { numRuns: 24 });
  });

  it.each([
    {
      label: 'endpoint attach',
      browser: { cdpEndpoint: 'http://127.0.0.1:9222', cdpHeaders: { Authorization: 'Bearer token:with:colons' }, cdpTimeout: 1234 },
      expectedHeaders: { 'User-Agent': 'vitest/1.0.0', 'Authorization': 'Bearer token:with:colons' },
      expectedTimeout: 1234,
    },
    {
      label: 'launch path',
      browser: { cdpTimeout: 4321, cdpHeaders: { Authorization: 'Bearer abc' }, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 10000 } },
      expectedHeaders: { 'User-Agent': 'vitest/1.0.0', 'Authorization': 'Bearer abc' },
      expectedTimeout: 4321,
    },
  ])('forwards configured CDP headers and timeout on $label', async ({ browser: browserOptions, expectedHeaders, expectedTimeout }) => {
    spawnMock.mockReturnValue(createMockChildProcess());
    connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
    await (await makeFactory(browserOptions)).createContext(clientInfo, makeSignal());
    expect(connectOverCDP).toHaveBeenLastCalledWith('http://127.0.0.1:9222', {
      headers: expectedHeaders,
      timeout: expectedTimeout,
      noDefaults: true,
    });
  });

  it('launches a desktop app, retries CDP attach, and terminates the child on close', async () => {
    const browser = createMockBrowser(createMockBrowserContext());
    const childProcess = createMockChildProcess();
    spawnMock.mockReturnValue(childProcess);
    connectOverCDP.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:9222')).mockResolvedValue(browser);

    const factory = await makeFactory({
      cdpLaunch: { command: 'open', args: ['-a', 'Slack', '--args', '--remote-debugging-port={port}'], cwd: '/tmp/slack', env: { SLACK_ENV: 'test' }, port: 9222, startupTimeoutMs: 500 },
    });
    const result = await factory.createContext(clientInfo, makeSignal());

    expect(spawnMock).toHaveBeenCalledWith('open', ['-a', 'Slack', '--args', '--remote-debugging-port=9222'], expect.objectContaining({
      cwd: '/tmp/slack',
      env: expect.objectContaining({ SLACK_ENV: 'test' }),
      stdio: ['ignore', 'ignore', 'pipe'],
    }));
    expect(connectOverCDP).toHaveBeenCalledTimes(2);
    expect(connectOverCDP).toHaveBeenLastCalledWith('http://127.0.0.1:9222', {
      headers: { 'User-Agent': 'vitest/1.0.0' },
      timeout: expect.any(Number),
      noDefaults: true,
    });

    await result.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(childProcess.kill).toHaveBeenCalledWith('SIGTERM');
  });

  describe('launched application failures', () => {
    const missingExecutable = () => Object.assign(new Error('spawn missing-app ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn missing-app' });

    it.each([
      ['an automatically allocated port', undefined],
      ['a pinned port', 9222],
    ])('fails the attach promptly instead of the server when the command is missing, on %s', async (_label, port) => {
      const missing = createMockChildProcess();
      spawnMock.mockImplementationOnce(() => missing);
      connectOverCDP.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const factory = await makeFactory({ isolated: true, cdpLaunch: { command: 'missing-app', port, startupTimeoutMs: 60_000 } });
      const failure = expect(factory.createContext(clientInfo, makeSignal()))
          .rejects.toThrow(/^Failed to start CDP launch command "missing-app": spawn missing-app ENOENT\. Check that the application is installed/);
      await vi.waitFor(() => expect(missing.listenerCount('error')).toBeGreaterThan(0));
      missing.emit('error', missingExecutable());
      await settlesWithin(5_000, failure);

      spawnMock.mockImplementation(createMockChildProcess);
      connectOverCDP.mockReset().mockResolvedValue(createMockBrowser(createMockBrowserContext()));
      await (await factory.createContext(clientInfo, makeSignal())).close();
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it('fails promptly when the launched command exits unsuccessfully, and keeps waiting after a clean hand-off exit', async () => {
      const crashed = createMockChildProcess();
      spawnMock.mockImplementationOnce(() => crashed);
      connectOverCDP.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const factory = await makeFactory({ cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 60_000 } });
      const failure = expect(factory.createContext(clientInfo, makeSignal()))
          .rejects.toThrow('CDP launch command "open" exited with code 3 before its CDP endpoint http://127.0.0.1:9222 became available.');
      await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalled());
      crashed.emit('exit', 3, null);
      await failure;

      const launcher = createMockChildProcess();
      spawnMock.mockImplementationOnce(() => launcher);
      const firstAttach = Promise.withResolvers<never>();
      connectOverCDP.mockReset().mockImplementationOnce(() => firstAttach.promise).mockResolvedValue(createMockBrowser(createMockBrowserContext()));
      const attaching = factory.createContext(clientInfo, makeSignal());
      await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledTimes(1));
      launcher.emit('exit', 0, null);
      await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('pinned --cdp-launch-port 9222');
      firstAttach.reject(new Error('connect ECONNREFUSED'));
      const handle = await attaching;
      await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('pinned --cdp-launch-port 9222');
      await handle.close();
      expect(connectOverCDP).toHaveBeenCalledTimes(2);
    });

    it('reclaims the launch endpoint after process death or a clean hand-off, including a late attach', async () => {
      const outcome = fc.oneof(fc.constantFrom('missing', 'SIGTERM', 'SIGKILL', 'handoff'), fc.integer({ min: 1, max: 255 }));
      await fc.assert(fc.asyncProperty(outcome, fc.boolean(), fc.integer({ min: 1024, max: 65000 }), async (event, pinned, port) => {
        let probes = 0;
        const probe = vi.spyOn(net, 'createServer').mockImplementation((() => {
          if (++probes > 2)
            throw new Error('The previous launch still reserves the offered port');
          return {
            listen: (_port: number, ready: () => void) => ready(), address: () => ({ port }),
            close: (done: () => void) => done(), on: () => {},
          };
        }) as unknown as typeof net.createServer);
        try {
          const firstChild = createMockChildProcess();
          const secondChild = createMockChildProcess();
          spawnMock.mockReset().mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
          const lateBrowser = createMockBrowser(createMockBrowserContext());
          const attach = Promise.withResolvers<typeof lateBrowser>();
          const entered = Promise.withResolvers<void>();
          connectOverCDP.mockReset().mockImplementationOnce(() => {
            entered.resolve();
            return attach.promise;
          });
          const factory = await makeFactory({ isolated: true, cdpLaunch: { command: 'open', port: pinned ? port : undefined, args: ['--port={port}'] } });
          const signal = makeSignal();
          const pending = factory.createContext(clientInfo, signal);
          await entered.promise;
          if (event === 'handoff') {
            firstChild.emit('exit', 0, null);
            attach.resolve(lateBrowser);
            const first = await pending;
            expect(lateBrowser.close).not.toHaveBeenCalled();
            await first.close();
          } else {
            if (event === 'missing')
              firstChild.emit('error', missingExecutable());
            else if (typeof event === 'number')
              firstChild.emit('exit', event, null);
            else
              firstChild.emit('exit', null, event);
            const reason = event === 'missing' ? 'ENOENT' : typeof event === 'number' ? 'code ' + event : 'signal ' + event;
            await expect(pending).rejects.toThrow(reason);
            attach.resolve(lateBrowser);
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          expect(lateBrowser.close).toHaveBeenCalledTimes(1);

          const nextBrowser = createMockBrowser(createMockBrowserContext());
          connectOverCDP.mockResolvedValueOnce(nextBrowser);
          const next = await factory.createContext(clientInfo, signal);
          expect(connectOverCDP.mock.calls.map(([endpoint]) => endpoint)).toEqual(Array(2).fill('http://127.0.0.1:' + port));
          expect(spawnMock).toHaveBeenLastCalledWith('open', ['--port=' + port], expect.anything());
          expect(probes).toBe(pinned ? 0 : 2);
          await next.close();
          expect(nextBrowser.close).toHaveBeenCalledTimes(1);
          expect(secondChild.kill).toHaveBeenCalledWith('SIGTERM');
        } finally {
          probe.mockRestore();
        }
      }), { numRuns: 12, examples: [['SIGKILL', true, 9222], [3, false, 9400], ['missing', false, 9400], ['handoff', true, 9222]] });
    });
  });

  describe('CDP attach timeouts (#244)', () => {
    const attachHint = 'Playwright did not finish attaching before the timeout';

    it('bounds each launch attach attempt by the default --cdp-timeout', async () => {
      spawnMock.mockReturnValue(createMockChildProcess());
      connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
      const factory = await makeFactory({ cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 60000 } });
      await factory.createContext(clientInfo, makeSignal());
      expect(connectOverCDP.mock.calls[0][1].timeout).toBe(30000);
    });

    function timeoutError(callLog: string[]) {
      const error = new Error(['browserType.connectOverCDP: Timeout 1000ms exceeded.', 'Call log:', ...callLog.map(line => `  - ${line}`)].join('\n'));
      error.name = 'TimeoutError';
      return error;
    }
    const connected = ['<ws preparing> retrieving websocket url from http://127.0.0.1:9222', '<ws connecting> ws://127.0.0.1:9222/devtools/browser/x', '<ws connected> ws://127.0.0.1:9222/devtools/browser/x'];

    it('only appends tab recovery advice to timeouts after the WebSocket actually connected', async () => {
      const factory = await makeFactory({ cdpEndpoint: 'http://localhost:9222' });
      await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: connected.length }), fc.boolean(), fc.nat(9000), async (steps, timedOut, sequence) => {
        const events = [...connected.slice(0, steps), 'attempt ' + sequence];
        const failure = timeoutError(events);
        if (!timedOut)
          failure.name = 'Error';
        connectOverCDP.mockRejectedValueOnce(failure);
        const attempt = factory.createContext({ name: 'vitest', version: '1' }, makeSignal());
        await expect(attempt).rejects.toMatchObject({ name: failure.name, message: expect.stringContaining(events.at(-1)!) });
        if (timedOut && steps === connected.length)
          await expect(attempt).rejects.toThrow(attachHint);
        else
          await expect(attempt).rejects.not.toThrow(attachHint);
      }), { numRuns: 12, examples: [[3, true, 1], [3, false, 2], [2, true, 3]] });
    });

    it('leaves other endpoint errors unchanged', async () => {
      connectOverCDP.mockRejectedValue(new Error('browserType.connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222'));
      const factory = await makeFactory({ cdpEndpoint: 'http://127.0.0.1:9222' });
      await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow(/^browserType\.connectOverCDP: connect ECONNREFUSED 127\.0\.0\.1:9222$/);
    });

    it.each([
      ['explains a launched app whose attach timed out after the WebSocket connected', timeoutError(connected), true],
      ['does not blame a tab when the launched app never answered', timeoutError(connected.slice(0, 1)), false],
      ['explains a launched app whose attach timed out before a last attempt cut short by the deadline', [timeoutError(connected), timeoutError(connected.slice(0, 1))], true],
      ['does not blame a tab when the launched app refused connections', new Error('connect ECONNREFUSED'), false],
    ])('%s', async (_label, errors, explained) => {
      const childProcess = createMockChildProcess();
      spawnMock.mockReturnValue(childProcess);
      const [firstError, lastError] = Array.isArray(errors) ? errors : [errors, errors];
      connectOverCDP.mockRejectedValueOnce(firstError).mockRejectedValue(lastError);
      const startupTimeoutMs = Array.isArray(errors) ? 60 : 10;
      const factory = await makeFactory({ cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs } });
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      const pending = factory.createContext(clientInfo, makeSignal()).catch(e => e);
      childProcess.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(startupTimeoutMs);
      expect(vi.getTimerCount()).toBe(0);
      const error = await pending;
      expect(connectOverCDP).toHaveBeenCalledTimes(Array.isArray(errors) ? 2 : 1);
      expect(error.cause).toBe(lastError);
      expect(error.message.startsWith('Timed out waiting for CDP endpoint http://127.0.0.1:9222.')).toBe(true);
      expect(error.message.includes(attachHint)).toBe(explained);
      expect(childProcess.kill).toHaveBeenCalledWith('SIGTERM');
      spawnMock.mockReturnValueOnce(createMockChildProcess());
      connectOverCDP.mockResolvedValueOnce(createMockBrowser(createMockBrowserContext()));
      await (await factory.createContext(clientInfo, makeSignal())).close();
    });
  });

  it('never hands two concurrent --cdp-launch sessions the same endpoint', async () => {
    const probePorts = [9400, 9400, 9401];
    let probeIndex = 0;
    const probeSpy = vi.spyOn(net, 'createServer').mockImplementation((() => {
      const port = probePorts[Math.min(probeIndex++, probePorts.length - 1)];
      return { listen: (_p: number, cb: () => void) => cb(), address: () => ({ port }), close: (cb?: () => void) => cb?.(), on: () => {} };
    }) as any);
    try {
      const browserA = createMockBrowser(createMockBrowserContext());
      const browserB = createMockBrowser(createMockBrowserContext());
      spawnMock.mockImplementation(() => createMockChildProcess());
      const gateA = Promise.withResolvers<Browser>();
      connectOverCDP.mockImplementationOnce(() => gateA.promise).mockResolvedValueOnce(browserB);

      const factory = await makeFactory({ isolated: true, cdpLaunch: { command: 'open', args: ['--remote-debugging-port={port}'], startupTimeoutMs: 500 } });
      const signal = makeSignal();
      const pendingA = factory.createContext(clientInfo, signal);
      await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledWith('http://127.0.0.1:9400', expect.anything()));

      const sessionB = await factory.createContext(clientInfo, signal);
      gateA.resolve(browserA);
      const sessionA = await pendingA;

      expect(spawnMock).toHaveBeenCalledWith('open', ['--remote-debugging-port=9400'], expect.anything());
      expect(spawnMock).toHaveBeenCalledWith('open', ['--remote-debugging-port=9401'], expect.anything());
      expect(connectOverCDP).toHaveBeenCalledWith('http://127.0.0.1:9401', expect.anything());
      await sessionA.close();
      await sessionB.close();
    } finally {
      probeSpy.mockRestore();
    }
  });

  it('uses one application per pinned port, enforcing both attach deadlines and admitting a successor only after close', async () => {
    const port = fc.integer({ min: 1024, max: 65535 });
    const budget = fc.integer({ min: 250, max: 10000 });
    await fc.assert(fc.asyncProperty(port, budget, fc.oneof(fc.constant(0), budget), fc.integer({ min: 1, max: 4 }), async (launchPort, startupTimeoutMs, cdpTimeout, overlaps) => {
      const spawn = spawnMock.mockClear().mockImplementation(createMockChildProcess);
      connectOverCDP.mockClear().mockResolvedValue(createMockBrowser(createMockBrowserContext()));
      const factory = await makeFactory({ isolated: true, cdpTimeout, cdpLaunch: { command: 'app', port: launchPort, startupTimeoutMs } });
      const open = () => factory.createContext({}, makeSignal());
      const first = await open();
      try {
        for (const refusal of await Promise.allSettled(Array.from({ length: overlaps }, open)))
          expect(refusal).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining(`pinned --cdp-launch-port ${launchPort}`) }) });
        expect(spawn).toHaveBeenCalledTimes(1);
        const [endpoint, options] = connectOverCDP.mock.calls[0];
        expect(endpoint).toBe(`http://127.0.0.1:${launchPort}`);
        expect(options.noDefaults).toBe(true);
        expect(options.timeout).toBeGreaterThan(0);
        expect(options.timeout).toBeLessThanOrEqual(Math.min(startupTimeoutMs, cdpTimeout || startupTimeoutMs));
      } finally {
        await first.close();
      }
      await (await open()).close();
      expect(spawn).toHaveBeenCalledTimes(2);
    }), { numRuns: 16, examples: [[9222, 500, 0, 2]] });
  });

  it('waits for a closing pinned child to exit before launching its successor', async () => {
    const childA = createMockChildProcess();
    childA.kill.mockImplementation(() => true);
    spawnMock.mockReturnValueOnce(childA).mockReturnValue(createMockChildProcess());
    connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
    const factory = await makeFactory({ isolated: true, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 } });
    const signal = makeSignal();
    await (await factory.createContext(clientInfo, signal)).close();

    let settled = false;
    let second: Awaited<ReturnType<typeof factory.createContext>> | undefined;
    const pending = factory.createContext(clientInfo, signal).then(r => { second = r; settled = true; return null; }, e => { settled = true; return e; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      childA.exitCode = 0;
      childA.emit('exit', 0);
      expect(await pending).toBeNull();
      expect(spawnMock).toHaveBeenCalledTimes(2);
    } finally {
      childA.exitCode = 0;
      childA.emit('exit', 0);
      await pending;
      await second?.close();
    }
  });

  it('releases a pinned child on error without letting its later exit untrack a successor', async () => {
    const childA = createMockChildProcess();
    spawnMock.mockReturnValueOnce(childA).mockReturnValue(createMockChildProcess());
    connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
    const factory = await makeFactory({ isolated: true, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 } });
    const signal = makeSignal();
    const first = await factory.createContext(clientInfo, signal);
    let second: Awaited<ReturnType<typeof factory.createContext>> | undefined;
    try {
      expect(() => childA.emit('error', new Error('spawn failed'))).not.toThrow();
      second = await factory.createContext(clientInfo, signal);
      await first.close();
      await expect(factory.createContext(clientInfo, signal))
          .rejects.toThrow(/pinned --cdp-launch-port 9222 already serves a launched application/);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    } finally {
      await first.close();
      await second?.close();
    }
  });

  describe('disposal before the browser is ready', () => {
    const disposed = new Error('MCP context disposed');

    it.each([
      { label: 'launched application', build: () => makeFactory({ cdpLaunch: { command: 'app', port: 9222 } }), connect: connectOverCDP },
      { label: 'CDP endpoint', build: () => makeFactory({ cdpEndpoint: 'http://127.0.0.1:9222' }), connect: connectOverCDP },
      { label: 'remote endpoint', build: () => makeFactory({ remoteEndpoint: 'ws://127.0.0.1:9222' }), connect: playwright.chromium.connect },
      { label: 'VS Code', build: async () => new VSCodeBrowserContextFactory(await resolveConfig({}), playwright, 'ws://127.0.0.1:1234'), connect: playwright.chromium.connect },
    ])('stops waiting for the $label and closes a connection that arrives late', async ({ build, connect }) => {
      const app = createMockChildProcess();
      spawnMock.mockReturnValue(app);
      const late = createMockBrowser(createMockBrowserContext());
      const attach = Promise.withResolvers<typeof late>();
      vi.mocked(connect).mockReset().mockReturnValueOnce(attach.promise);
      const controller = new AbortController();
      const failure = expect((await build()).createContext(clientInfo, controller.signal)).rejects.toBe(disposed);
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
      controller.abort(disposed);
      await failure;
      expect(app.kill).toHaveBeenCalledTimes(spawnMock.mock.calls.length);

      attach.resolve(late);
      await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
      expect(connect).toHaveBeenCalledOnce();
    });

    it('waits for an isolated launch, so that the browser closes cleanly before the server exits', async () => {
      const browserContext = createMockBrowserContext();
      const launched = Promise.withResolvers<ReturnType<typeof createMockBrowser>>();
      const launch = vi.mocked(playwright.chromium.launch).mockReset().mockReturnValueOnce(launched.promise);
      const controller = new AbortController();
      const creating = (await makeFactory({ isolated: true })).createContext(clientInfo, controller.signal);
      await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
      controller.abort(disposed);
      launched.resolve(createMockBrowser(browserContext));
      await expect(creating).resolves.toMatchObject({ browserContext });
    });

    it('kills a launched application that hangs while opening a context', async () => {
      const app = createMockChildProcess();
      spawnMock.mockReturnValue(app);
      const browser = createMockBrowser(createMockBrowserContext());
      browser.newContext.mockReturnValue(new Promise(() => {}));
      connectOverCDP.mockResolvedValue(browser);
      const factory = await makeFactory({ isolated: true, cdpLaunch: { command: 'app' } });
      const controller = new AbortController();
      const failure = expect(factory.createContext(clientInfo, controller.signal)).rejects.toBe(disposed);
      await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledOnce());
      controller.abort(disposed);
      await failure;
      expect(app.kill).toHaveBeenCalledOnce();
    });

    it('closes a VS Code connection that hangs while opening a context', async () => {
      const browser = createMockBrowser(createMockBrowserContext());
      browser.contexts.mockReturnValue([]);
      browser.newContext.mockReturnValue(new Promise(() => {}));
      vi.mocked(playwright.chromium.connect).mockReset().mockResolvedValueOnce(browser);
      const factory = new VSCodeBrowserContextFactory(await resolveConfig({}), playwright, 'ws://127.0.0.1:1234');
      const controller = new AbortController();
      const failure = expect(factory.createContext(clientInfo, controller.signal)).rejects.toBe(disposed);
      await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledOnce());
      controller.abort(disposed);
      await failure;
      expect(browser.close).toHaveBeenCalledOnce();
    });

    it('lets the last client close the connection after another client left while its context was opening', async () => {
      const late = createMockBrowserContext();
      const opening = Promise.withResolvers<typeof late>();
      const browser = createMockBrowser(createMockBrowserContext());
      connectOverCDP.mockResolvedValue(browser);
      const factory = await makeFactory({ isolated: true, cdpEndpoint: 'http://127.0.0.1:9222' });
      const staying = await factory.createContext(clientInfo, makeSignal());
      browser.newContext.mockReturnValueOnce(opening.promise);
      const controller = new AbortController();
      const failure = expect(factory.createContext(clientInfo, controller.signal)).rejects.toBe(disposed);
      await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledTimes(2));
      controller.abort(disposed);
      await failure;
      expect(browser.close).not.toHaveBeenCalled();
      await staying.close();
      expect(browser.close).toHaveBeenCalledOnce();

      opening.resolve(late);
      await vi.waitFor(() => expect(late.close).toHaveBeenCalledOnce());
    });

    it('does not launch a persistent browser for a client that already left', async () => {
      temporaryProfiles();
      const launch = vi.mocked(playwright.chromium.launchPersistentContext).mockReset().mockResolvedValue(createMockBrowserContext());
      await expect((await makeFactory({})).createContext(clientInfo, AbortSignal.abort(disposed))).rejects.toBe(disposed);
      expect(launch).not.toHaveBeenCalled();
    });

    it('stops retrying a locked profile', async () => {
      const factory = await makeFactory({ browserName: 'firefox', userDataDir: temporaryProfiles() });
      const launch = vi.mocked(playwright.firefox.launchPersistentContext).mockRejectedValue(new Error('ProcessSingleton'));
      onTestFinished(() => { launch.mockReset(); });
      const controller = new AbortController();
      const failure = expect(factory.createContext(clientInfo, controller.signal)).rejects.toBe(disposed);
      await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
      controller.abort(disposed);
      await failure;
      expect(launch).toHaveBeenCalledOnce();
    });

    it.each(['pinned port', 'stable profile'])('stops waiting for a predecessor that still holds the %s', async held => {
      temporaryProfiles();
      const app = createMockChildProcess();
      app.kill.mockReturnValue(true);
      spawnMock.mockReturnValue(app);
      connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
      const browserContext = createMockBrowserContext();
      const launch = vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
      const factory = await makeFactory(held === 'pinned port' ? { isolated: true, cdpLaunch: { command: 'app', port: 9222 } } : {});
      const predecessor = await factory.createContext(clientInfo, makeSignal());
      browserContext.close.mockReturnValue(new Promise(() => {}));
      predecessor.closeStarting?.();
      void predecessor.close();

      const controller = new AbortController();
      const failure = expect(factory.createContext(clientInfo, controller.signal)).rejects.toBe(disposed);
      await new Promise(resolve => setTimeout(resolve, 50));
      controller.abort(disposed);
      await failure;
      expect(spawnMock.mock.calls.length + launch.mock.calls.length).toBe(1);
    });
  });

  it.each([true, false])('leaves shutdown signals to the scanner for owned browsers (isolated=%s)', async isolated => {
    temporaryProfiles();
    const browserContext = createMockBrowserContext();
    if (isolated)
      vi.mocked(playwright.chromium.launch).mockResolvedValueOnce(createMockBrowser(browserContext));
    else
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValueOnce(browserContext);
    const signals = { handleSIGINT: true, handleSIGTERM: true, handleSIGHUP: true };
    const factory = await makeFactory({ isolated, launchOptions: signals, contextOptions: { viewport: null, ...signals } });
    const result = await factory.createContext(clientInfo, makeSignal());
    await result.close();
    const options = expect.objectContaining({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    if (isolated)
      expect(playwright.chromium.launch).toHaveBeenCalledWith(options);
    else
      expect(playwright.chromium.launchPersistentContext).toHaveBeenCalledWith(expect.any(String), options);
  });

  it('delays only between persistent launch attempts when a profile stays locked', async () => {
    const factory = await makeFactory({ browserName: 'firefox', userDataDir: temporaryProfiles() });
    const launch = vi.mocked(playwright.firefox.launchPersistentContext).mockRejectedValue(new Error('ProcessSingleton'));
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); launch.mockReset(); });
    const failure = expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('Browser is already in use');
    await vi.advanceTimersByTimeAsync(4000);
    expect(launch).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
    await failure;
  });

  it('reports an unusable proxy server at once instead of a locked profile', async () => {
    const factory = await makeFactory({ browserName: 'firefox', userDataDir: temporaryProfiles() });
    const launch = vi.mocked(playwright.firefox.launchPersistentContext).mockRejectedValue(new Error('browserType.launchPersistentContext: Invalid URL'));
    onTestFinished(() => { launch.mockReset(); });
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('Invalid URL');
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('falls back to the generic not-installed message when no executable path is present', async () => {
    vi.mocked(playwright.chromium.launchPersistentContext).mockRejectedValue(new Error(`Executable doesn't exist`));
    await expect((await makeFactory()).createContext(clientInfo, makeSignal()))
        .rejects.toThrow('Browser specified in your config is not installed. Either install it (likely) or change the config.');
  });

  it('preserves the missing executable path but not the rest of the launch log in both launch modes', async () => {
    const segment = fc.constantFrom('chrome', 'Program Files', 'browsers', 'Chromium.app', '測試');
    const remove = vi.spyOn(fs.promises, 'rm');
    await fc.assert(fc.asyncProperty(fc.array(segment, { minLength: 1, maxLength: 6 }), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), async (parts, windows, isolated, restoreState, withLogs) => {
      remove.mockClear();
      const executable = windows ? 'C:\\' + parts.join('\\') : '/' + parts.join('/');
      const failure = new Error(`Executable doesn't exist at ${executable}${withLogs ? '\r\nadditional browser logs' : ''}`);
      const launch = isolated ? playwright.chromium.launch : playwright.chromium.launchPersistentContext;
      vi.mocked(launch).mockRejectedValueOnce(failure);
      const storageState = restoreState ? { cookies: [], origins: [] } : undefined;
      const factory = await makeFactory({ isolated, contextOptions: { storageState } });
      const attempt = factory.createContext({ name: 'vitest', version: '1' }, makeSignal());
      await expect(attempt).rejects.toThrow(`Browser specified in your config is not installed; expected executable at ${executable}. Either install it (likely) or change the config.`);
      await expect(attempt).rejects.not.toThrow('additional browser logs');
      if (!isolated) {
        const profile = vi.mocked(playwright.chromium.launchPersistentContext).mock.lastCall![0];
        if (restoreState)
          expect(remove).toHaveBeenCalledWith(profile, { recursive: true, force: true });
        else
          expect(remove).not.toHaveBeenCalled();
      }
    }), {
      numRuns: 12,
      examples: [
        [['Program Files', 'chrome'], true, false, true, true],
        [['chrome'], false, false, false, false],
        [['browsers', 'chrome'], false, true, false, false],
        [['browsers', 'chrome'], false, true, false, true],
      ],
    });
  });

  it('applies storage state to fresh per-context disposable profiles and cleans them up on close', async () => {
    const browserContext = createMockBrowserContext();
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
    const rmSpy = vi.spyOn(fs.promises, 'rm');
    const factory = await makeFactory({ contextOptions: { storageState: '/tmp/auth.json' } });

    const first = await factory.createContext(clientInfo, makeSignal());
    expect(vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[0][1]).not.toHaveProperty('storageState');
    expect(browserContext.setStorageState).toHaveBeenCalledWith('/tmp/auth.json');
    expect(first.browserContext).toBe(browserContext);
    const firstDir = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[0][0];
    expect(firstDir).toMatch(/-storage-state-[0-9a-f]+$/);

    const second = await factory.createContext(clientInfo, makeSignal());
    const secondDir = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[1][0];
    expect(secondDir).not.toBe(firstDir);

    await first.close();
    expect(rmSpy).toHaveBeenCalledWith(firstDir, { recursive: true, force: true });
    await second.close();
    expect(rmSpy).toHaveBeenCalledWith(secondDir, { recursive: true, force: true });
  });

  it('gives each explicit browser session its own disposable profile while the default context keeps the stable one', async () => {
    const profilesDir = temporaryProfiles();
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(createMockBrowserContext());
    const rmSpy = vi.spyOn(fs.promises, 'rm');
    const factory = await makeFactory();
    expect(factory.sessionsUnsupportedReason).toBeUndefined();

    const signal = makeSignal();
    const defaultResult = await factory.createContext(clientInfo, signal);
    const first = await factory.createContext(clientInfo, signal, { browserSession: true });
    const second = await factory.createContext(clientInfo, signal, { browserSession: true });

    const dirs = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls.map(([directory]) => directory);
    expect(dirs[0]).toBe(path.join(profilesDir, stableProfileName()));
    expect(dirs[1]).toMatch(/-session-[0-9a-f]+$/);
    expect(dirs[2]).toMatch(/-session-[0-9a-f]+$/);
    expect(dirs[1]).not.toBe(dirs[2]);

    await first.close();
    expect(rmSpy).toHaveBeenCalledWith(dirs[1], { recursive: true, force: true });
    await second.close();
    expect(rmSpy).toHaveBeenCalledWith(dirs[2], { recursive: true, force: true });
    await defaultResult.close();
    expect(rmSpy).not.toHaveBeenCalledWith(dirs[0], expect.anything());
  });

  function trackProfileLaunches() {
    const stableDir = path.join(temporaryProfiles(), stableProfileName());
    const launchedDirs = new Map<BrowserContext, string>();
    vi.mocked(playwright.chromium.launchPersistentContext).mockImplementation(async (dir: string) => {
      const browserContext = createMockBrowserContext();
      launchedDirs.set(browserContext, dir);
      return browserContext;
    });
    return { stableDir, launchedDirs };
  }

  it('hands the stable profile to the first default context and a disposable fallback to a concurrent second', async () => {
    const { stableDir, launchedDirs } = trackProfileLaunches();
    const rmSpy = vi.spyOn(fs.promises, 'rm');
    const factory = await makeFactory();
    const signal = makeSignal();

    const [first, second] = await Promise.all([factory.createContext(clientInfo, signal), factory.createContext(clientInfo, signal)]);
    const dirs = [launchedDirs.get(first.browserContext)!, launchedDirs.get(second.browserContext)!];
    expect(dirs.filter(dir => dir === stableDir)).toHaveLength(1);
    const disposableDir = dirs.find(dir => dir !== stableDir)!;
    expect(disposableDir).toMatch(/-concurrent-[0-9a-f]+$/);

    const stableHolder = dirs[0] === stableDir ? first : second;
    const disposableHolder = stableHolder === first ? second : first;
    await stableHolder.close();
    const third = await factory.createContext(clientInfo, signal);
    expect(launchedDirs.get(third.browserContext)).toBe(stableDir);

    await disposableHolder.close();
    expect(rmSpy).toHaveBeenCalledWith(disposableDir, { recursive: true, force: true });
    await third.close();
    expect(rmSpy).not.toHaveBeenCalledWith(stableDir, expect.anything());
  });

  it('hands the stable profile to a default context arriving while the previous holder is closing', async () => {
    const { stableDir, launchedDirs } = trackProfileLaunches();
    const factory = await makeFactory();
    const signal = makeSignal();

    const holder = await factory.createContext(clientInfo, signal);
    expect(launchedDirs.get(holder.browserContext)).toBe(stableDir);
    expect(holder.closeStarting).toBeDefined();

    const shutdown = Promise.withResolvers<void>();
    vi.mocked(holder.browserContext.close).mockReturnValue(shutdown.promise);
    holder.closeStarting!();
    const closing = holder.close();

    const probe = net.createServer();
    const probed = once(probe, 'close');
    const createServer = vi.spyOn(net, 'createServer').mockReturnValueOnce(probe);
    const mkdir = vi.spyOn(fs.promises, 'mkdir');
    const pendingSuccessor = factory.createContext(clientInfo, signal);
    try {
      await probed;
      // Allow the port reservation to resume and reach the stable-profile slot.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mkdir).not.toHaveBeenCalled();
      expect(playwright.chromium.launchPersistentContext).toHaveBeenCalledOnce();
    } finally {
      createServer.mockRestore();
      mkdir.mockRestore();
      shutdown.resolve();
      await closing;
    }
    const successor = await pendingSuccessor;
    expect(launchedDirs.get(successor.browserContext)).toBe(stableDir);
    await successor.close();
  });

  it('releases the stable-profile claim and the reserved CDP port across mkdir and launch failures', async () => {
    const root = temporaryProfiles();
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('mkdir', 'launch', 'success'), { maxLength: 6 }), async attempts => {
      const profilesDir = fs.mkdtempSync(path.join(root, 'example-'));
      vi.stubEnv('PWMCP_PROFILES_DIR_FOR_TEST', profilesDir);
      const mkdir = vi.spyOn(fs.promises, 'mkdir');
      const launch = vi.mocked(playwright.chromium.launchPersistentContext).mockClear().mockImplementation(async () => createMockBrowserContext());
      let offers = 0;
      const probe = vi.spyOn(net, 'createServer').mockImplementation((() => {
        if (++offers > attempts.length + 1)
          throw new Error('The reserved port was not released');
        const server: any = new EventEmitter();
        server.listen = (_port: number, cb: () => void) => { setImmediate(cb); return server; };
        server.address = () => ({ port: 45678 });
        server.close = (cb: () => void) => { setImmediate(cb); return server; };
        return server;
      }) as typeof net.createServer);
      try {
        const factory = await makeFactory();
        const signal = makeSignal();
        for (const attempt of [...attempts, 'success']) {
          if (attempt === 'mkdir')
            mkdir.mockRejectedValueOnce(new Error('EIO: volume unavailable'));
          if (attempt === 'launch')
            launch.mockRejectedValueOnce(new Error('Browser launch failed'));
          const creating = factory.createContext({ name: 'vitest' }, signal);
          if (attempt === 'success')
            await (await creating).close();
          else
            await expect(creating).rejects.toThrow(attempt === 'mkdir' ? 'EIO: volume unavailable' : 'Browser launch failed');
        }
        expect(launch).toHaveBeenCalledTimes(attempts.filter(attempt => attempt !== 'mkdir').length + 1);
        for (const [dir, options] of launch.mock.calls) {
          expect(dir).toBe(path.join(profilesDir, stableProfileName()));
          expect(options).toMatchObject({ cdpPort: 45678 });
        }
      } finally {
        mkdir.mockRestore();
        probe.mockRestore();
      }
    }), { numRuns: 10, examples: [[['mkdir']], [['launch', 'mkdir', 'success', 'launch']]] });
  });

  it('keys the stable profile on the workspace cwd: stable across restarts, distinct across workspaces', async () => {
    const profilesDir = temporaryProfiles();
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(createMockBrowserContext());
    const signal = makeSignal();
    const launchedDir = (call: number) => vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[call][0];

    await (await (await makeFactory()).createContext(clientInfo, signal)).close();
    await (await (await makeFactory()).createContext(clientInfo, signal)).close();
    expect(launchedDir(0)).toBe(path.join(profilesDir, stableProfileName()));
    expect(launchedDir(1)).toBe(launchedDir(0));

    const otherCwd = path.join(os.tmpdir(), 'some-other-workspace');
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(otherCwd);
    try {
      await (await (await makeFactory()).createContext(clientInfo, signal)).close();
    } finally {
      cwdSpy.mockRestore();
    }
    expect(launchedDir(2)).toBe(path.join(profilesDir, `mcp-chrome-${workspaceHash(otherCwd)}`));
    expect(launchedDir(2)).not.toBe(launchedDir(0));
  });

  it('starts one trace-viewer server per config and shares it across launches', async () => {
    temporaryProfiles();
    vi.mocked(playwright.chromium.launchPersistentContext).mockImplementation(async () => createMockBrowserContext());
    const signal = makeSignal();
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 8 }), async order => {
      startTraceViewerServerMock.mockClear();
      const factories = await Promise.all(Array.from({ length: 4 }, async () => contextFactory(await resolveConfig({ saveTrace: true }))));
      const dirs = new Map<number, string>();
      for (const id of order) {
        await (await factories[id].createContext(clientInfo, signal, { browserSession: true })).close();
        const dir = vi.mocked(playwright.chromium.launchPersistentContext).mock.lastCall?.[1]?.tracesDir;
        expect(dir).toMatch(/traces-/);
        if (dirs.has(id))
          expect(dir).toBe(dirs.get(id));
        dirs.set(id, dir!);
        expect(startTraceViewerServerMock).toHaveBeenCalledTimes(dirs.size);
      }
    }), { numRuns: 8, examples: [[[0, 1, 0, 1]]] });
  });

  it('gives concurrent persistent launches distinct per-launch CDP ports without mutating shared config', async () => {
    temporaryProfiles();
    const launchGates: Array<(context: BrowserContext) => void> = [];
    vi.mocked(playwright.chromium.launchPersistentContext).mockImplementation(() => new Promise(resolve => launchGates.push(resolve)));

    const config = await resolveConfig({});
    const factory = contextFactory(config);
    const signal = makeSignal();
    const pendingA = factory.createContext(clientInfo, signal, { browserSession: true });
    const pendingB = factory.createContext(clientInfo, signal, { browserSession: true });
    await vi.waitFor(() => expect(launchGates).toHaveLength(2));

    const ports = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls.map(([, options]) =>
      options && 'cdpPort' in options ? options.cdpPort : undefined);
    expect(ports[0]).toEqual(expect.any(Number));
    expect(ports[1]).toEqual(expect.any(Number));
    expect(ports[0]).not.toBe(ports[1]);
    expect(config.browser.launchOptions).not.toHaveProperty('cdpPort');

    launchGates.forEach(release => release(createMockBrowserContext()));
    await Promise.all([pendingA, pendingB]);
  });

  it.each([
    { label: 'non-isolated CDP attach', build: () => makeFactory({ cdpEndpoint: 'http://127.0.0.1:9222' }), expected: '--isolated' },
    { label: 'isolated CDP attach', build: () => makeFactory({ cdpEndpoint: 'http://127.0.0.1:9222', isolated: true }), expected: undefined },
    { label: 'non-isolated CDP launch', build: () => makeFactory({ cdpLaunch: { command: 'open' } }), expected: '--isolated' },
    { label: 'isolated pinned-port CDP launch', build: () => makeFactory({ cdpLaunch: { command: 'open', port: 9223 }, isolated: true }), expected: '--cdp-launch-port' },
    { label: 'isolated free-port CDP launch', build: () => makeFactory({ cdpLaunch: { command: 'open' }, isolated: true }), expected: undefined },
    { label: 'isolated local', build: () => makeFactory({ isolated: true }), expected: undefined },
    { label: 'user-data-dir', build: () => makeFactory({ userDataDir: '/tmp/my-profile' }), expected: '--user-data-dir' },
    { label: 'extension', build: async () => new ExtensionContextFactory({ browserChannel: 'chrome' }), expected: '--extension' },
    { label: 'VS Code', build: async () => new VSCodeBrowserContextFactory(await resolveConfig({}), playwright, 'ws://127.0.0.1:1234'), expected: 'VS Code' },
  ])('reports sessionsUnsupportedReason for $label', async ({ build, expected }) => {
    const factory = await build();
    if (expected)
      expect(factory.sessionsUnsupportedReason).toContain(expected);
    else
      expect(factory.sessionsUnsupportedReason).toBeUndefined();
  });

  it('replaces each restored document once before importing storage, then navigates only the fresh pages', async () => {
    const url = fc.constantFrom('about:blank', 'https://app.example/a', 'https://app.example/b');
    await fc.assert(fc.asyncProperty(fc.array(url, { minLength: 1, maxLength: 6 }), fc.nat(), async (urls, index) => {
      const restored = urls.map(createMockPage);
      const gate = Promise.withResolvers<void>();
      const held = restored[index % restored.length];
      held.close.mockImplementation(() => gate.promise);
      const browserContext = createMockBrowserContext();
      browserContext.pages.mockReturnValue(restored);
      const replacements: Array<ReturnType<typeof createMockPage>> = [];
      browserContext.newPage.mockImplementation(async () => {
        const fresh = createMockPage('about:blank');
        replacements.push(fresh);
        return fresh;
      });
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
      const creating = (await makeFactory({ contextOptions: { storageState: { cookies: [], origins: [] } } })).createContext({}, makeSignal());
      try {
        await vi.waitFor(() => expect(held.close).toHaveBeenCalledOnce(), { interval: 1 });
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(browserContext.setStorageState).not.toHaveBeenCalled();
        gate.resolve();
        await creating;
        expect(browserContext.setStorageState).toHaveBeenCalledOnce();
        const applied = browserContext.setStorageState.mock.invocationCallOrder[0];
        for (const page of restored) {
          expect(page.close).toHaveBeenCalledTimes(1);
          expect(page.close.mock.invocationCallOrder[0]).toBeLessThan(applied);
          expect(page.goto).not.toHaveBeenCalled();
        }
        const navigated = replacements.filter(page => page.goto.mock.calls.length);
        expect(navigated.map(page => page.goto.mock.calls[0][0]).sort()).toEqual(urls.filter(u => u !== 'about:blank').sort());
        for (const page of navigated)
          expect(page.goto.mock.invocationCallOrder[0]).toBeGreaterThan(applied);
        expect(replacements).toHaveLength(restored.length);
      } finally {
        gate.resolve();
        await (await creating).close();
      }
    }), { numRuns: 16, examples: [[['https://app.example/a', 'https://app.example/a', 'about:blank'], 1]] });
  });

  it('reports why an open page could not be replaced instead of closing it and continuing', async () => {
    temporaryProfiles();
    const page = createMockPage('https://app.example/');
    const browserContext = createMockBrowserContext();
    browserContext.pages.mockReturnValue([page]);
    browserContext.newPage.mockRejectedValue(new Error('browserContext.newPage: Failed to open a new tab'));
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
    const factory = await makeFactory({ contextOptions: { storageState: { cookies: [], origins: [] } } });
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('Failed to open a new tab');
    expect(page.close).not.toHaveBeenCalled();
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
    expect(browserContext.close).toHaveBeenCalledOnce();
  });

  it('rejects contradictory --user-data-dir + --storage-state and closes persistent browser on storage-state failure', async () => {
    const conflicting = await makeFactory({ userDataDir: '/home/user/my-profile', contextOptions: { storageState: '/tmp/auth.json' } });
    await expect(conflicting.createContext(clientInfo, makeSignal())).rejects.toThrow('--storage-state and --user-data-dir contradict each other');
    expect(playwright.chromium.launchPersistentContext).not.toHaveBeenCalled();

    const browserContext = createMockBrowserContext();
    browserContext.setStorageState.mockRejectedValue(new Error('ENOENT: no such file /tmp/auth.json'));
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
    await expect((await makeFactory({ contextOptions: { storageState: '/tmp/auth.json' } })).createContext(clientInfo, makeSignal())).rejects.toThrow('ENOENT');
    expect(browserContext.close).toHaveBeenCalledTimes(1);
  });

  describe('storage-state page replacement deadline', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    function createTabStreamContext(stall?: { after: number; until: Promise<void> }) {
      const browserContext = createMockBrowserContext();
      const events = new EventEmitter();
      browserContext.on.mockImplementation((event: string, listener: (...args: any[]) => void) => events.on(event, listener));
      browserContext.off.mockImplementation((event: string, listener: (...args: any[]) => void) => events.off(event, listener));
      const streamPage = () => {
        const page = createMockPage('https://restored.example/');
        page.close.mockImplementation(async () => { events.emit('page', streamPage()); });
        return page;
      };
      let newPages = 0;
      browserContext.newPage.mockImplementation(async () => {
        if (stall && ++newPages > stall.after) {
          await stall.until;
          throw new Error('Target page, context or browser has been closed');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
        return createMockPage('about:blank');
      });
      browserContext.pages.mockReturnValue([streamPage()]);
      return browserContext;
    }

    async function startSweep(browserContext: any, expectedMessage: RegExp | string) {
      temporaryProfiles();
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
      const factory = await makeFactory({ contextOptions: { storageState: '/tmp/auth.json' } });
      const failure = expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow(expectedMessage);
      while (!browserContext.newPage.mock.calls.length)
        await new Promise(resolve => setImmediate(resolve));
      return { failure };
    }

    it('fails the whole replacement phase at one deadline and stops admitting new pages', async () => {
      const browserContext = createTabStreamContext();
      const { failure } = await startSweep(browserContext, /Timed out after 30000ms replacing the pages open in the browser profile before applying the storage state/);
      await vi.advanceTimersByTimeAsync(30_000);
      await failure;
      expect(browserContext.setStorageState).not.toHaveBeenCalled();
      expect(browserContext.close).toHaveBeenCalledTimes(1);
      const replacements = browserContext.newPage.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(browserContext.newPage).toHaveBeenCalledTimes(replacements);
    });

    it('lets replacements still in flight settle before removing the disposable profile', async () => {
      const replacement = Promise.withResolvers<void>();
      const browserContext = createTabStreamContext({ after: 3, until: replacement.promise });
      const { failure } = await startSweep(browserContext, 'Timed out after 30000ms');
      const profile = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[0][0];
      expect(profile).toContain('-storage-state-');
      const rm = vi.spyOn(fs.promises, 'rm');
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(browserContext.newPage).toHaveBeenCalledTimes(4);
        expect(browserContext.close).toHaveBeenCalledOnce();
        expect(rm).not.toHaveBeenCalled();
      } finally {
        replacement.resolve();
        await failure;
      }
      expect(rm).toHaveBeenCalledWith(profile, { recursive: true, force: true });
      expect(fs.existsSync(profile)).toBe(false);
    });
  });

  it('keeps the shared CDP connection open until last release', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    const factory = await attachFactory(browser);
    const first = await factory.createContext(clientInfo, makeSignal());
    const second = await factory.createContext(clientInfo, makeSignal());

    await second.close();
    await second.close(); // Idempotent double-release.
    expect(browser.close).not.toHaveBeenCalled();

    await first.close();
    expect(browserContext.close).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('keeps the shared CDP connection when a later session fails setup, and evicts closed fallback contexts', async () => {
    const context1 = createMockBrowserContext();
    const context2 = createMockBrowserContext();
    const browser = createMockBrowser(context1);
    browser.contexts.mockReturnValueOnce([context1]).mockReturnValue([]);
    browser.newContext.mockRejectedValueOnce(new Error('Target.createBrowserContext: Not supported'));
    const factory = await attachFactory(browser);
    await factory.createContext(clientInfo, makeSignal());
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('Target.createBrowserContext');
    expect(browser.close).not.toHaveBeenCalled();

    // Evicts an externally closed fallback context from the memo.
    browser.newContext.mockResolvedValueOnce(context1).mockResolvedValueOnce(context2);
    const fallbackFactory = await attachFactory(browser);
    const first = await fallbackFactory.createContext(clientInfo, makeSignal());
    expect(first.browserContext).toBe(context1);
    context1.on.mock.calls.find((call: any[]) => call[0] === 'close')?.[1]?.();
    const second = await fallbackFactory.createContext(clientInfo, makeSignal());
    expect(second.browserContext).toBe(context2);
  });

  it('keeps the connection open when a session fails while a sibling is still creating', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValueOnce([]).mockReturnValue([browserContext]);
    const gate = Promise.withResolvers<BrowserContext>();
    browser.newContext.mockImplementationOnce(() => gate.promise);
    const factory = await attachFactory(browser, { contextOptions: { storageState: '/tmp/auth.json' } });

    const pendingA = factory.createContext(clientInfo, makeSignal());
    await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalled());
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('Cannot apply --storage-state');
    expect(browser.close).not.toHaveBeenCalled();

    gate.resolve(browserContext);
    await (await pendingA).close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'isolated launch', isolated: true },
    { label: 'shared-context CDP', isolated: false },
  ])('defers shutdown to a sibling createContext not yet resumed from the cached browser ($label)', async ({ isolated }) => {
    const contextA = createMockBrowserContext();
    const contextB = createMockBrowserContext();
    const browser = createMockBrowser(contextA);
    let factory: ReturnType<typeof contextFactory>;
    if (isolated) {
      browser.contexts.mockReturnValue([]);
      browser.newContext.mockResolvedValueOnce(contextA).mockResolvedValueOnce(contextB);
      vi.mocked(playwright.chromium.launch).mockResolvedValue(browser);
      factory = await makeFactory({ isolated: true });
    } else {
      factory = await attachFactory(browser);
    }

    const signal = makeSignal();
    const sessionA = await factory.createContext(clientInfo, signal);
    const pendingB = factory.createContext(clientInfo, signal);
    await sessionA.close();
    expect(contextA.close).toHaveBeenCalledTimes(isolated ? 1 : 0);
    expect(browser.close).not.toHaveBeenCalled();

    const sessionB = await pendingB;
    expect(sessionB.browserContext).toBe(isolated ? contextB : contextA);
    expect(isolated ? playwright.chromium.launch : connectOverCDP).toHaveBeenCalledTimes(1);
    await sessionB.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  describe.each([
    { mode: 'isolated', browser: { isolated: true }, obtain: playwright.chromium.launch },
    { mode: 'remote', browser: { remoteEndpoint: 'ws://127.0.0.1:9222' }, obtain: playwright.chromium.connect },
    { mode: 'isolated CDP', browser: { cdpEndpoint: 'http://127.0.0.1:9222', isolated: true }, obtain: connectOverCDP },
  ])('shared browser ownership ($mode)', ({ browser: browserOptions, obtain }) => {
    it('keeps browser generations separate across concurrent leases, duplicate closes and a stale disconnect', async () => {
      const order = fc.uniqueArray(fc.integer({ min: 0, max: 7 }), { minLength: 2, maxLength: 8 });
      await fc.assert(fc.asyncProperty(order, fc.integer({ min: 1, max: 3 }), async (priorities, nextCount) => {
        const firstContexts = priorities.map(() => createMockBrowserContext());
        const secondContexts = Array.from({ length: nextCount + 1 }, () => createMockBrowserContext());
        const first = createMockBrowser(firstContexts[0]);
        const second = createMockBrowser(secondContexts[0]);
        for (const ctx of firstContexts)
          first.newContext.mockResolvedValueOnce(ctx);
        for (const ctx of secondContexts)
          second.newContext.mockResolvedValueOnce(ctx);
        vi.mocked(obtain).mockClear().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
        const factory = await makeFactory(browserOptions);
        const acquire = () => factory.createContext({}, makeSignal());
        const older = await Promise.all(priorities.map(acquire));
        expect(vi.mocked(obtain)).toHaveBeenCalledTimes(1);
        const disconnected = first.on.mock.calls.find(([event]: [string]) => event === 'disconnected')[1];
        disconnected();
        const newer = await Promise.all(secondContexts.slice(0, nextCount).map(acquire));
        disconnected();
        newer.push(await acquire());
        expect(newer.at(-1)!.browserContext).toBe(secondContexts[nextCount]);
        expect(vi.mocked(obtain)).toHaveBeenCalledTimes(2);
        const sorted = priorities.map((priority, index) => ({ priority, index })).sort((a, b) => a.priority - b.priority);
        for (const { index } of sorted.slice(0, -1)) {
          await Promise.all([older[index].close(), older[index].close()]);
          expect(first.close).not.toHaveBeenCalled();
          expect(firstContexts[index].close).toHaveBeenCalledTimes(1);
        }
        await Promise.all(newer.map(lease => lease.close()));
        expect(second.close).toHaveBeenCalledTimes(1);
        expect(first.close).not.toHaveBeenCalled();
        await older[sorted.at(-1)!.index].close();
        expect(first.close).toHaveBeenCalledTimes(1);
        expect(vi.mocked(obtain)).toHaveBeenCalledTimes(2);
      }), { numRuns: 16, examples: [[[1, 0], 1]] });
    });

    it('waits for every owned-context cleanup, even with overlapping duplicate releases', async () => {
      const [contextA, contextB] = [createMockBrowserContext(), createMockBrowserContext()];
      const browser = createMockBrowser(contextA);
      browser.newContext.mockResolvedValueOnce(contextA).mockResolvedValueOnce(contextB);
      vi.mocked(obtain).mockResolvedValue(browser);
      const cleanup = Promise.withResolvers<void>();
      contextA.close.mockImplementation(() => cleanup.promise);
      const factory = await makeFactory(browserOptions);
      const signal = makeSignal();
      const first = await factory.createContext({}, signal);
      const second = await factory.createContext({}, signal);

      const closingFirst = first.close();
      expect(contextA.close).toHaveBeenCalledTimes(1);
      await first.close();
      await second.close();
      expect(contextB.close).toHaveBeenCalledTimes(1);
      expect(browser.close).not.toHaveBeenCalled();

      cleanup.resolve();
      await closingFirst;
      await second.close();
      expect(contextA.close).toHaveBeenCalledTimes(1);
      expect(contextB.close).toHaveBeenCalledTimes(1);
      expect(browser.close).toHaveBeenCalledTimes(1);
    });

    it('evicts before last owned-context cleanup and ignores stale disconnects during that cleanup', async () => {
      const [contextA, contextB, contextC] = [createMockBrowserContext(), createMockBrowserContext(), createMockBrowserContext()];
      const [browserA, browserB] = [createMockBrowser(contextA), createMockBrowser(contextB)];
      browserB.newContext.mockResolvedValueOnce(contextB).mockResolvedValueOnce(contextC);
      vi.mocked(obtain).mockResolvedValueOnce(browserA).mockResolvedValue(browserB);
      const cleanup = Promise.withResolvers<void>();
      const browserClose = Promise.withResolvers<void>();
      contextA.close.mockImplementation(() => cleanup.promise);
      browserA.close.mockImplementation(() => browserClose.promise);
      const factory = await makeFactory(browserOptions);
      const signal = makeSignal();
      const first = await factory.createContext({}, signal);

      const closingFirst = first.close();
      expect(contextA.close).toHaveBeenCalledTimes(1);
      expect(browserA.close).not.toHaveBeenCalled();
      const second = await factory.createContext({}, signal);
      expect(second.browserContext).toBe(contextB);
      cleanup.resolve();
      await vi.waitFor(() => expect(browserA.close).toHaveBeenCalledTimes(1));
      browserClose.resolve();
      await closingFirst;
      browserA.on.mock.calls.find(([event]: [string, () => void]) => event === 'disconnected')[1]();
      const third = await factory.createContext({}, signal);
      expect(third.browserContext).toBe(contextC);
      expect(obtain).toHaveBeenCalledTimes(2);

      await second.close();
      expect(browserB.close).not.toHaveBeenCalled();
      await third.close();
      expect(browserB.close).toHaveBeenCalledTimes(1);
    });

    it('releases a failed creating sibling after the previous holder deferred shutdown', async () => {
      const browserContext = createMockBrowserContext();
      const browser = createMockBrowser(browserContext);
      const creation = Promise.withResolvers<never>();
      browser.newContext.mockResolvedValueOnce(browserContext).mockImplementationOnce(() => creation.promise);
      vi.mocked(obtain).mockResolvedValue(browser);
      const factory = await makeFactory(browserOptions);
      const signal = makeSignal();
      const first = await factory.createContext({}, signal);
      const creating = factory.createContext({}, signal);
      await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledTimes(2));

      await first.close();
      expect(browserContext.close).toHaveBeenCalledTimes(1);
      expect(browser.close).not.toHaveBeenCalled();
      creation.reject(new Error('Context creation failed'));
      await expect(creating).rejects.toThrow('Context creation failed');
      expect(browser.close).toHaveBeenCalledTimes(1);
    });

    it('retries after a shared failed acquisition without leaving phantom holders', async () => {
      const browserContext = createMockBrowserContext();
      const browser = createMockBrowser(browserContext);
      vi.mocked(obtain).mockRejectedValueOnce(new Error('Connection failed')).mockResolvedValue(browser);
      const factory = await makeFactory(browserOptions);
      const signal = makeSignal();
      await Promise.all([
        expect(factory.createContext({}, signal)).rejects.toThrow('Connection failed'),
        expect(factory.createContext({}, signal)).rejects.toThrow('Connection failed'),
      ]);
      expect(obtain).toHaveBeenCalledTimes(1);
      expect(browser.newContext).not.toHaveBeenCalled();

      const recovered = await factory.createContext({}, signal);
      expect(recovered.browserContext).toBe(browserContext);
      expect(obtain).toHaveBeenCalledTimes(2);
      await recovered.close();
      expect(browserContext.close).toHaveBeenCalledTimes(1);
      expect(browser.close).toHaveBeenCalledTimes(1);
    });
  });

  it.each(['sequential', 'concurrent'] as const)('shares one fallback context on a contextless target (%s) without resetting it', async mode => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    if (mode === 'sequential')
      browser.contexts.mockReturnValueOnce([]).mockReturnValue([browserContext]);
    else
      browser.contexts.mockReturnValue([]);
    const factory = await attachFactory(browser, { contextOptions: { storageState: '/tmp/auth.json' } });
    const [first, second] = mode === 'sequential'
      ? [await factory.createContext(clientInfo, makeSignal()), await factory.createContext(clientInfo, makeSignal())]
      : await Promise.all([factory.createContext(clientInfo, makeSignal()), factory.createContext(clientInfo, makeSignal())]);

    expect(browser.newContext).toHaveBeenCalledTimes(1);
    expect(first.browserContext).toBe(second.browserContext);
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
  });

  it('creates a fresh context with storageState when the launched CDP app exposes none', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValue([]);
    spawnMock.mockReturnValue(createMockChildProcess());
    connectOverCDP.mockResolvedValue(browser);

    const result = await (await makeFactory({ cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 }, contextOptions: { storageState: '/tmp/auth.json' } })).createContext(clientInfo, makeSignal());
    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
    expect(result.browserContext).toBe(browserContext);
  });

  it('terminates the launched CDP child when obtaining a context fails', async () => {
    const browser = createMockBrowser(createMockBrowserContext());
    browser.newContext.mockRejectedValue(new Error('ENOENT: no such file /tmp/auth.json'));
    const childProcess = createMockChildProcess();
    spawnMock.mockReturnValue(childProcess);
    connectOverCDP.mockResolvedValue(browser);

    const factory = await makeFactory({ isolated: true, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 }, contextOptions: { storageState: '/tmp/auth.json' } });
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('ENOENT');
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(childProcess.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it.each([
    { name: 'isolated CDP launch sessions', browser: { isolated: true, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 } }, setup: (b: any) => { spawnMock.mockReturnValue(createMockChildProcess()); connectOverCDP.mockResolvedValue(b); } },
    { name: 'remote browser sessions', browser: { remoteEndpoint: 'ws://127.0.0.1:3000/' }, setup: (b: any) => { vi.mocked(playwright.chromium.connect).mockResolvedValue(b); } },
    { name: 'isolated browser contexts', browser: { isolated: true }, setup: (b: any) => { vi.mocked(playwright.chromium.launch).mockResolvedValue(b); } },
  ])('applies the storage state to $name', async ({ browser: browserOptions, setup }) => {
    const browser = createMockBrowser(createMockBrowserContext());
    setup(browser);
    await (await makeFactory({ ...browserOptions, contextOptions: { storageState: '/tmp/auth.json' } })).createContext(clientInfo, makeSignal());
    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
  });

  it('enforces storage-state guards for extension mode and user-profile conflicts', async () => {
    const isolatedState = await resolveConfig({ browser: { isolated: true, contextOptions: { storageState: '/tmp/auth.json' } } });
    expect(() => assertStorageStateSupported(isolatedState, new ExtensionContextFactory({ browserChannel: 'chrome' }), 'remedy'))
        .toThrow('Storage state cannot be applied in this mode');

    const both = await resolveConfig({ browser: { userDataDir: '/home/user/my-profile', contextOptions: { storageState: '/tmp/auth.json' } } });
    const stateOnly = await resolveConfig({ browser: { contextOptions: { storageState: '/tmp/auth.json' } } });
    const profileOnly = await resolveConfig({ browser: { userDataDir: '/home/user/my-profile' } });
    expect(() => assertStorageStateDoesNotResetUserProfile(both, 'Drop one of them.'))
        .toThrow(/--storage-state and --user-data-dir contradict each other.*Drop one of them\./);
    expect(() => assertStorageStateDoesNotResetUserProfile(stateOnly, 'remedy')).not.toThrow();
    expect(() => assertStorageStateDoesNotResetUserProfile(profileOnly, 'remedy')).not.toThrow();
  });
});

describe('VSCodeBrowserContextFactory', () => {
  const createVSCodePlaywright = (browser: any) => ({ chromium: { connect: vi.fn().mockResolvedValue(browser) } }) as any;

  it.each([false, true])('imports storage only when the VS Code provider creates a fresh context (existing: %s)', async existing => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValue(existing ? [browserContext] : []);
    const config = await resolveConfig({ browser: { contextOptions: { storageState: { cookies: [], origins: [] } } } });
    const factory = new VSCodeBrowserContextFactory(config, createVSCodePlaywright(browser), 'ws://127.0.0.1:1234/');
    expect(factory.sharedContext).toBe(true);
    const result = factory.createContext({ name: 'vitest' }, makeSignal());
    if (existing) {
      await expect(result).rejects.toThrow('Cannot apply --storage-state');
      expect(browser.close).toHaveBeenCalledTimes(1);
      expect(browser.newContext).not.toHaveBeenCalled();
    } else {
      expect((await result).browserContext).toBe(browserContext);
      expect(browser.newContext).toHaveBeenCalledWith(config.browser.contextOptions);
    }
    for (const fn of [browserContext.storageState, browserContext.setStorageState, browserContext.newPage, browserContext.close])
      expect(fn).not.toHaveBeenCalled();
  });

  it('forwards explicit sandbox values while letting VS Code pick the default, and rejects user-data-dir + storage-state', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    const vscodePlaywright = createVSCodePlaywright(browser);

    for (const [opts, expected] of [
      [{}, undefined],
      [{ browser: { launchOptions: { chromiumSandbox: false } } }, false],
      [{ browser: { launchOptions: { chromiumSandbox: true } } }, true],
    ] as const) {
      const factory = new VSCodeBrowserContextFactory(await resolveConfig(opts), vscodePlaywright, 'ws://127.0.0.1:1234/');
      await factory.createContext(clientInfo, makeSignal());
      const endpoint = new URL(vscodePlaywright.chromium.connect.mock.calls.at(-1)[0]);
      expect(JSON.parse(endpoint.searchParams.get('launch-options')!).chromiumSandbox).toBe(expected);
    }

    vscodePlaywright.chromium.connect.mockClear();
    const conflicting = new VSCodeBrowserContextFactory(
        await resolveConfig({ browser: { userDataDir: '/home/user/my-profile', contextOptions: { storageState: '/tmp/auth.json' } } }),
        vscodePlaywright,
        'ws://127.0.0.1:1234/',
    );
    await expect(conflicting.createContext(clientInfo, makeSignal())).rejects.toThrow('--storage-state and --user-data-dir contradict each other');
    expect(vscodePlaywright.chromium.connect).not.toHaveBeenCalled();
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
  });
});
