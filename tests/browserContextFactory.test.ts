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
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { connectOverCDP, spawnMock, startTraceViewerServerMock } = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  spawnMock: vi.fn(),
  startTraceViewerServerMock: vi.fn(async () => ({ urlPrefix: () => 'http://127.0.0.1:0' })),
}));

vi.mock('../src/utils/cdpConnection.js', () => ({ connectOverCDP }));

vi.mock('playwright', () => ({
  chromium: {
    connect: vi.fn(),
    connectOverCDP,
    launch: vi.fn(),
    launchPersistentContext: vi.fn(),
  },
  firefox: {
    connect: vi.fn(),
    launch: vi.fn(),
    launchPersistentContext: vi.fn(),
  },
  webkit: {
    connect: vi.fn(),
    launch: vi.fn(),
    launchPersistentContext: vi.fn(),
  },
  devices: {},
}));

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

// The trace-viewer server binds a real listening socket; tests spy on the
// start instead. The registry directory (the fallback profile root when
// PWMCP_PROFILES_DIR_FOR_TEST is unset) is pointed into the temp dir so tests
// never touch the real Playwright registry.
vi.mock('playwright-core/lib/coreBundle', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  return {
    default: {
      registry: { registryDirectory: path.join(os.tmpdir(), 'mcp-a11y-test-registry'), registry: {} },
      server: { startTraceViewerServer: startTraceViewerServerMock },
    },
  };
});

import * as playwright from 'playwright';
import { assertStorageStateDoesNotResetUserProfile, assertStorageStateSupported, contextFactory } from '../src/browserContextFactory.js';
import { ExtensionContextFactory } from '../src/extension/extensionContextFactory.js';
import { VSCodeBrowserContextFactory } from '../src/vscode/browserContextFactory.js';
import { resolveConfig } from '../src/config.js';

// The stable persistent profile is discriminated per workspace by a hash of
// the server's own working directory (see _createUserDataDir).
const workspaceHash = (cwd: string) => crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 7);
const stableProfileName = () => `mcp-chrome-${workspaceHash(process.cwd())}`;

function createMockBrowserContext() {
  return {
    addCookies: vi.fn().mockResolvedValue(undefined),
    clearCookies: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    cookies: vi.fn().mockResolvedValue([]),
    newPage: vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) }),
    pages: vi.fn().mockReturnValue([]),
    on: vi.fn(),
    off: vi.fn(),
    route: vi.fn().mockResolvedValue(undefined),
    unroute: vi.fn().mockResolvedValue(undefined),
    unrouteAll: vi.fn().mockResolvedValue(undefined),
    setStorageState: vi.fn().mockResolvedValue(undefined),
    storageState: vi.fn().mockResolvedValue({ cookies: [], origins: [] }),
    tracing: {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    },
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
    frames: vi.fn().mockReturnValue([]),
    reload: vi.fn().mockResolvedValue(undefined),
    goto: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

// The reused-context apply reads and validates the state file before touching
// the browser, so tests exercising that path need a real, readable file.
const recordedState = { cookies: [{ name: 'app_session', value: 'recorded', domain: 'app.example', path: '/' }], origins: [] };

function writeStateFile() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-state-')), 'auth.json');
  fs.writeFileSync(file, JSON.stringify(recordedState));
  return file;
}

// Captures the fresh tabs the page-replacement sweep creates. When the
// attached context has a loaded page, the first newPage() call is the
// mutation-probe page (closed immediately, never navigated); replacements
// follow it.
function collectFreshPages(browserContext: any) {
  const created: any[] = [];
  browserContext.newPage.mockImplementation(async () => {
    const fresh = createMockPage('about:blank');
    created.push(fresh);
    return fresh;
  });
  return created;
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

describe('browserContextFactory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('disconnects from attach-only CDP sessions without closing the external context', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpEndpoint: 'http://127.0.0.1:9222',
      },
    });

    const factory = contextFactory(config);
    const result = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    await result.close();

    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(browserContext.close).not.toHaveBeenCalled();
  });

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
    // Cookie-only states are also unsafe: capture can visit previously seen origins.
    for (const storageState of ['/missing/auth.json', { cookies: [], origins: [] }]) {
      const config = await resolveConfig({ browser: { ...browserOptions, contextOptions: { storageState } } });
      await expect(contextFactory(config).createContext({ name: 'vitest' }, new AbortController().signal))
          .rejects.toThrow(/Cannot apply --storage-state.*existing browser context.*No storage snapshot or reset/);
    }
    expect(browserContext.storageState).not.toHaveBeenCalled();
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
    expect(browserContext.clearCookies).not.toHaveBeenCalled();
    expect(browserContext.newPage).not.toHaveBeenCalled();
    expect(browserContext.close).not.toHaveBeenCalled();
    expect(page.close).not.toHaveBeenCalled();
    expect(page.goto).not.toHaveBeenCalled();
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
      const result = contextFactory(config).createContext({}, new AbortController().signal);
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

  it('forwards configured CDP headers and timeout when attaching to an endpoint', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpEndpoint: 'http://127.0.0.1:9222',
        cdpHeaders: { Authorization: 'Bearer token:with:colons' },
        cdpTimeout: 1234,
      },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(connectOverCDP).toHaveBeenCalledWith('http://127.0.0.1:9222', {
      headers: {
        'User-Agent': 'vitest/1.0.0',
        'Authorization': 'Bearer token:with:colons',
      },
      timeout: 1234,
      noDefaults: true,
    });
  });

  it('forwards the configured CDP timeout on the launch path', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    const childProcess = createMockChildProcess();

    spawnMock.mockReturnValue(childProcess);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpTimeout: 4321,
        cdpHeaders: { Authorization: 'Bearer abc' },
        cdpLaunch: {
          command: 'open',
          port: 9222,
          startupTimeoutMs: 10000,
        },
      },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(connectOverCDP).toHaveBeenLastCalledWith('http://127.0.0.1:9222', {
      headers: {
        'User-Agent': 'vitest/1.0.0',
        'Authorization': 'Bearer abc',
      },
      timeout: 4321,
      noDefaults: true,
    });
  });

  it('launches a desktop app, retries CDP attach, and terminates the child on close', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    const childProcess = createMockChildProcess();

    spawnMock.mockReturnValue(childProcess);
    connectOverCDP
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:9222'))
        .mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpLaunch: {
          command: 'open',
          args: ['-a', 'Slack', '--args', '--remote-debugging-port={port}'],
          cwd: '/tmp/slack',
          env: {
            SLACK_ENV: 'test',
          },
          port: 9222,
          startupTimeoutMs: 500,
        },
      },
    });

    const factory = contextFactory(config);
    const result = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(spawnMock).toHaveBeenCalledWith('open', ['-a', 'Slack', '--args', '--remote-debugging-port=9222'], expect.objectContaining({
      cwd: '/tmp/slack',
      env: expect.objectContaining({
        SLACK_ENV: 'test',
      }),
      stdio: ['ignore', 'ignore', 'pipe'],
    }));
    expect(connectOverCDP).toHaveBeenCalledTimes(2);
    expect(connectOverCDP).toHaveBeenLastCalledWith('http://127.0.0.1:9222', {
      headers: {
        'User-Agent': 'vitest/1.0.0',
      },
      timeout: expect.any(Number),
      noDefaults: true,
    });

    await result.close();

    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(childProcess.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('fails with a timeout when the launched CDP endpoint never becomes available', async () => {
    const childProcess = createMockChildProcess();
    spawnMock.mockReturnValue(childProcess);
    connectOverCDP.mockRejectedValue(new Error('connect ECONNREFUSED'));

    const config = await resolveConfig({
      browser: {
        cdpLaunch: {
          command: 'open',
          port: 9222,
          startupTimeoutMs: 10,
        },
      },
    });

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal)).rejects.toThrow('Timed out waiting for CDP endpoint http://127.0.0.1:9222.');
    expect(childProcess.kill).toHaveBeenCalledWith('SIGTERM');
  });

  describe('launched application failures', () => {
    const clientInfo = { name: 'vitest', version: '1.0.0' };
    const missingExecutable = () => Object.assign(new Error('spawn missing-app ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn missing-app' });

    it.each([
      ['an automatically allocated port', undefined],
      ['a pinned port', 9222],
    ])('fails the attach promptly instead of the server when the command is missing, on %s', async (_label, port) => {
      // The automatic-port path attached no 'error' listener, so ENOENT was an
      // unhandled EventEmitter error that terminated the MCP server; the pinned
      // path kept retrying until the startup deadline.
      const missing = createMockChildProcess();
      spawnMock.mockImplementationOnce(() => {
        setTimeout(() => missing.emit('error', missingExecutable()), 20);
        return missing;
      });
      connectOverCDP.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const factory = contextFactory(await resolveConfig({
        browser: { isolated: true, cdpLaunch: { command: 'missing-app', port, startupTimeoutMs: 60_000 } },
      }));
      const started = Date.now();
      await expect(factory.createContext(clientInfo, new AbortController().signal))
          .rejects.toThrow(/^Failed to start CDP launch command "missing-app": spawn missing-app ENOENT\. Check that the application is installed/);
      expect(Date.now() - started).toBeLessThan(5_000);

      // The factory stays usable once the application is fixed.
      const browser = createMockBrowser(createMockBrowserContext());
      spawnMock.mockImplementation(createMockChildProcess);
      connectOverCDP.mockReset().mockResolvedValue(browser);
      const result = await factory.createContext(clientInfo, new AbortController().signal);
      await result.close();
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it('fails promptly when the launched command exits unsuccessfully, and keeps waiting after a clean hand-off exit', async () => {
      const crashed = createMockChildProcess();
      spawnMock.mockImplementationOnce(() => {
        setTimeout(() => crashed.emit('exit', 3, null), 20);
        return crashed;
      });
      connectOverCDP.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const factory = contextFactory(await resolveConfig({ browser: { cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 60_000 } } }));
      await expect(factory.createContext(clientInfo, new AbortController().signal))
          .rejects.toThrow('CDP launch command "open" exited with code 3 before its CDP endpoint http://127.0.0.1:9222 became available.');

      // `open -a <App>` exits 0 right after handing off to the application.
      const launcher = createMockChildProcess();
      spawnMock.mockImplementationOnce(() => {
        setTimeout(() => launcher.emit('exit', 0, null), 0);
        return launcher;
      });
      const browser = createMockBrowser(createMockBrowserContext());
      connectOverCDP.mockReset()
          .mockImplementationOnce(() => new Promise((_, reject) => setTimeout(() => reject(new Error('connect ECONNREFUSED')), 30)))
          .mockResolvedValue(browser);
      const result = await factory.createContext(clientInfo, new AbortController().signal);
      expect(connectOverCDP).toHaveBeenCalledTimes(2);
      await result.close();
    });

    it.each([NaN, Infinity, 0])('refuses a startup timeout of %s that bypassed config validation before launching', async startupTimeoutMs => {
      // A NaN deadline never expires, so the attach loop would retry forever.
      const config = await resolveConfig({ browser: { cdpLaunch: { command: 'open', port: 9222 } } });
      config.browser.cdpLaunch!.startupTimeoutMs = startupTimeoutMs;
      await expect(contextFactory(config).createContext(clientInfo, new AbortController().signal))
          .rejects.toThrow(`Invalid CDP launch startup timeout ${startupTimeoutMs}`);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('reclaims the launch endpoint after process death or a clean hand-off, including a late attach', async () => {
      const outcome = fc.oneof(fc.constantFrom('missing', 'SIGTERM', 'SIGKILL', 'handoff'), fc.integer({ min: 1, max: 255 }));
      await fc.assert(fc.asyncProperty(outcome, fc.boolean(), fc.integer({ min: 1024, max: 65000 }), async (event, pinned, port) => {
        // A second probe is offered exactly the same port. Fail explicitly on a
        // third probe instead of looping forever if the first reservation leaked.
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
          const factory = contextFactory(await resolveConfig({ browser: {
            isolated: true, cdpLaunch: { command: 'open', port: pinned ? port : undefined, args: ['--port={port}'] },
          } }));
          const signal = new AbortController().signal;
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

    it('closes an attach still in flight when the launched command fails', async () => {
      const child = createMockChildProcess();
      spawnMock.mockReturnValueOnce(child);
      const late = createMockBrowser(createMockBrowserContext());
      const { promise: attach, resolve: finishAttach } = Promise.withResolvers<any>();
      connectOverCDP.mockReturnValueOnce(attach);
      const factory = contextFactory(await resolveConfig({ browser: { cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 60_000 } } }));
      const pending = factory.createContext(clientInfo, new AbortController().signal);
      await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledTimes(1));
      child.emit('exit', null, 'SIGKILL');
      await expect(pending).rejects.toThrow('exited on signal SIGKILL');
      finishAttach(late);
      await vi.waitFor(() => expect(late.close).toHaveBeenCalledTimes(1));
    });
  });

  describe('CDP attach timeouts (#244)', () => {
    const attachHint = 'Playwright did not finish attaching before the timeout';

    it.each([
      ['a shorter --cdp-timeout', 100, 10000, (timeout: number) => expect(timeout).toBe(100)],
      ['the default --cdp-timeout', undefined, 60000, (timeout: number) => expect(timeout).toBe(30000)],
      ['a longer --cdp-timeout', 30000, 500, (timeout: number) => expect(timeout).toBeLessThanOrEqual(500)],
      ['--cdp-timeout 0', 0, 500, (timeout: number) => expect(timeout).toBeLessThanOrEqual(500)],
    ])('bounds each launch attach attempt by %s and the startup budget', async (_label, cdpTimeout, startupTimeoutMs, check) => {
      spawnMock.mockReturnValue(createMockChildProcess());
      connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
      const factory = contextFactory(await resolveConfig({ browser: { cdpTimeout, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs } } }));
      await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
      const timeout = connectOverCDP.mock.calls[0][1].timeout;
      expect(timeout).toBeGreaterThan(0);
      check(timeout);
    });

    function timeoutError(callLog: string[]) {
      const error = new Error(['browserType.connectOverCDP: Timeout 1000ms exceeded.', 'Call log:', ...callLog.map(line => `  - ${line}`)].join('\n'));
      error.name = 'TimeoutError';
      return error;
    }
    const connected = ['<ws preparing> retrieving websocket url from http://127.0.0.1:9222', '<ws connecting> ws://127.0.0.1:9222/devtools/browser/x', '<ws connected> ws://127.0.0.1:9222/devtools/browser/x'];

    it('only appends tab recovery advice to timeouts after the WebSocket actually connected', async () => {
      const factory = contextFactory(await resolveConfig({ browser: { cdpEndpoint: 'http://localhost:9222' } }));
      await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: connected.length }), fc.boolean(), fc.nat(9000), async (steps, timedOut, sequence) => {
        const events = [...connected.slice(0, steps), 'attempt ' + sequence];
        const failure = timeoutError(events);
        if (!timedOut)
          failure.name = 'Error';
        connectOverCDP.mockRejectedValueOnce(failure);
        const attempt = factory.createContext({ name: 'vitest', version: '1' }, new AbortController().signal);
        await expect(attempt).rejects.toMatchObject({ name: failure.name, message: expect.stringContaining(events.at(-1)!) });
        if (timedOut && steps === connected.length)
          await expect(attempt).rejects.toThrow(attachHint);
        else
          await expect(attempt).rejects.not.toThrow(attachHint);
      }), { numRuns: 12, examples: [[3, true, 1], [3, false, 2], [2, true, 3]] });
    });

    it.each([
      ['explains', connected, true],
      ['does not blame a tab for', connected.slice(0, 1), false],
    ])('%s an endpoint attach timeout', async (_label, callLog, explained) => {
      connectOverCDP.mockRejectedValue(timeoutError(callLog));
      const factory = contextFactory(await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222', cdpTimeout: 1000 } }));
      const error = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal).catch(error => error);
      expect(error.name).toBe('TimeoutError');
      expect(error.message).toContain('Timeout 1000ms exceeded.');
      expect(error.message.includes(attachHint)).toBe(explained);
    });

    it('leaves other endpoint errors unchanged', async () => {
      connectOverCDP.mockRejectedValue(new Error('browserType.connectOverCDP: connect ECONNREFUSED 127.0.0.1:9222'));
      const factory = contextFactory(await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222' } }));
      await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal)).rejects.toThrow(/^browserType\.connectOverCDP: connect ECONNREFUSED 127\.0\.0\.1:9222$/);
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
      const factory = contextFactory(await resolveConfig({ browser: { cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 10 } } }));
      const error = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal).catch(error => error);
      expect(error.message.startsWith('Timed out waiting for CDP endpoint http://127.0.0.1:9222.')).toBe(true);
      expect(error.message.includes(attachHint)).toBe(explained);
      expect(childProcess.kill).toHaveBeenCalledWith('SIGTERM');
    });
  });

  it('never hands two concurrent --cdp-launch sessions the same endpoint', async () => {
    // The OS can offer the same port twice between closing the probe and binding the child.
    const probePorts = [9400, 9400, 9401];
    let probeIndex = 0;
    const probeSpy = vi.spyOn(net, 'createServer').mockImplementation((() => {
      const port = probePorts[Math.min(probeIndex++, probePorts.length - 1)];
      return {
        listen: (_port: number, callback: () => void) => callback(),
        address: () => ({ port }),
        close: (callback?: () => void) => callback?.(),
        on: () => {},
      };
    }) as any);
    try {
      const contextA = createMockBrowserContext();
      const contextB = createMockBrowserContext();
      const browserA = createMockBrowser(contextA);
      const browserB = createMockBrowser(contextB);
      spawnMock.mockImplementation(() => createMockChildProcess());
      // Session A's connect stays pending, so its port is still unbound — and
      // must still be reserved — while session B allocates its own.
      let releaseA: (browser: any) => void;
      connectOverCDP
          .mockImplementationOnce(() => new Promise(resolve => { releaseA = resolve; }))
          .mockResolvedValueOnce(browserB);

      const config = await resolveConfig({
        browser: {
          isolated: true,
          cdpLaunch: { command: 'open', args: ['--remote-debugging-port={port}'], startupTimeoutMs: 500 },
        },
      });
      const factory = contextFactory(config);
      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;

      const pendingA = factory.createContext(clientInfo, signal);
      await vi.waitFor(() => expect(connectOverCDP).toHaveBeenCalledWith('http://127.0.0.1:9400', expect.anything()));

      const sessionB = await factory.createContext(clientInfo, signal);
      releaseA!(browserA);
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

  it('releases an allocated --cdp-launch port for reuse once its child has bound it', async () => {
    const probePorts = [9400];
    const probeSpy = vi.spyOn(net, 'createServer').mockImplementation((() => ({
      listen: (_port: number, callback: () => void) => callback(),
      address: () => ({ port: probePorts[0] }),
      close: (callback?: () => void) => callback?.(),
      on: () => {},
    })) as any);
    try {
      const browserContext = createMockBrowserContext();
      const browser = createMockBrowser(browserContext);
      spawnMock.mockImplementation(() => createMockChildProcess());
      connectOverCDP.mockResolvedValue(browser);

      const config = await resolveConfig({
        browser: {
          isolated: true,
          cdpLaunch: { command: 'open', args: ['--remote-debugging-port={port}'], startupTimeoutMs: 500 },
        },
      });
      const factory = contextFactory(config);
      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;

      const first = await factory.createContext(clientInfo, signal);
      await first.close();
      const second = await factory.createContext(clientInfo, signal);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenLastCalledWith('open', ['--remote-debugging-port=9400'], expect.anything());
      await second.close();
    } finally {
      probeSpy.mockRestore();
    }
  });

  it('rejects a second concurrent context on a pinned --cdp-launch-port instead of cross-attaching', async () => {
    // Handshake-free HTTP requests create default contexts without the browser_session_open guard.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    const childA = createMockChildProcess();
    const childB = createMockChildProcess();
    spawnMock.mockReturnValueOnce(childA).mockReturnValue(childB);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        isolated: true,
        cdpLaunch: { command: 'open', args: ['--remote-debugging-port={port}'], port: 9222, startupTimeoutMs: 500 },
      },
    });
    const factory = contextFactory(config);
    const clientInfo = { name: 'vitest', version: '1.0.0' };
    const signal = new AbortController().signal;

    const first = await factory.createContext(clientInfo, signal);
    await expect(factory.createContext(clientInfo, signal))
        .rejects.toThrow(/pinned --cdp-launch-port 9222 already serves a launched application/);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    await first.close();
    expect(childA.kill).toHaveBeenCalledWith('SIGTERM');
    const second = await factory.createContext(clientInfo, signal);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    await second.close();
  });

  it('uses one application per pinned port, enforcing both attach deadlines and admitting a successor only after close', async () => {
    const port = fc.integer({ min: 1024, max: 65535 });
    const budget = fc.integer({ min: 250, max: 10000 });
    await fc.assert(fc.asyncProperty(port, budget, fc.oneof(fc.constant(0), budget), fc.integer({ min: 1, max: 4 }), async (launchPort, startupTimeoutMs, cdpTimeout, overlaps) => {
      const spawn = spawnMock.mockClear().mockImplementation(createMockChildProcess);
      connectOverCDP.mockClear().mockResolvedValue(createMockBrowser(createMockBrowserContext()));
      const config = await resolveConfig({ browser: { isolated: true, cdpTimeout, cdpLaunch: { command: 'app', port: launchPort, startupTimeoutMs } } });
      const factory = contextFactory(config);
      const open = () => factory.createContext({}, new AbortController().signal);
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
      const next = await open();
      await next.close();
      expect(spawn).toHaveBeenCalledTimes(2);
    }), { numRuns: 16, examples: [[9222, 500, 0, 2]] });
  });

  it('waits for a closing pinned child to exit before launching its successor', async () => {
    const childA = createMockChildProcess();
    const childB = createMockChildProcess();
    childA.kill.mockImplementation(() => true);
    spawnMock.mockReturnValueOnce(childA).mockReturnValue(childB);
    connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
    const factory = contextFactory(await resolveConfig({
      browser: { isolated: true, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 } },
    }));
    const clientInfo = { name: 'vitest', version: '1.0.0' };
    const signal = new AbortController().signal;
    const first = await factory.createContext(clientInfo, signal);
    await first.close();
    let settled = false;
    let second: Awaited<ReturnType<typeof factory.createContext>> | undefined;
    const pending = factory.createContext(clientInfo, signal).then(result => {
      second = result;
      settled = true;
      return null;
    }, error => {
      settled = true;
      return error;
    });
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
    const childB = createMockChildProcess();
    spawnMock.mockReturnValueOnce(childA).mockReturnValue(childB);
    connectOverCDP.mockResolvedValue(createMockBrowser(createMockBrowserContext()));
    const factory = contextFactory(await resolveConfig({
      browser: { isolated: true, cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 } },
    }));
    const clientInfo = { name: 'vitest', version: '1.0.0' };
    const signal = new AbortController().signal;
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

  it('surfaces the missing browser executable path on the isolated launch path', async () => {
    vi.mocked(playwright.chromium.launch).mockRejectedValue(new Error(`Executable doesn't exist at /ms-playwright/chromium-1234/chrome-linux/chrome`));

    const config = await resolveConfig({
      browser: {
        isolated: true,
      },
    });

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('Browser specified in your config is not installed; expected executable at /ms-playwright/chromium-1234/chrome-linux/chrome. Either install it (likely) or change the config.');
  });

  it('surfaces the missing browser executable path on the persistent launch path', async () => {
    vi.mocked(playwright.chromium.launchPersistentContext).mockRejectedValue(new Error(`Executable doesn't exist at /ms-playwright/chromium-1234/chrome-linux/chrome`));

    const config = await resolveConfig({});

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('Browser specified in your config is not installed; expected executable at /ms-playwright/chromium-1234/chrome-linux/chrome. Either install it (likely) or change the config.');
  });

  it('falls back to the generic not-installed message when no executable path is present', async () => {
    vi.mocked(playwright.chromium.launchPersistentContext).mockRejectedValue(new Error(`Executable doesn't exist`));

    const config = await resolveConfig({});

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('Browser specified in your config is not installed. Either install it (likely) or change the config.');
  });

  it('preserves the missing executable path but not the rest of the launch log in both launch modes', async () => {
    const segment = fc.constantFrom('chrome', 'Program Files', 'browsers', 'Chromium.app', '測試');
    const remove = vi.spyOn(fs.promises, 'rm');
    await fc.assert(fc.asyncProperty(fc.array(segment, { minLength: 1, maxLength: 6 }), fc.boolean(), fc.boolean(), fc.boolean(), async (parts, windows, isolated, restoreState) => {
      remove.mockClear();
      const executable = windows ? 'C:\\' + parts.join('\\') : '/' + parts.join('/');
      const failure = new Error(`Executable doesn't exist at ${executable}\r\nadditional browser logs`);
      const launch = isolated ? playwright.chromium.launch : playwright.chromium.launchPersistentContext;
      vi.mocked(launch).mockRejectedValueOnce(failure);
      const storageState = restoreState ? { cookies: [], origins: [] } : undefined;
      const factory = contextFactory(await resolveConfig({ browser: { isolated, contextOptions: { storageState } } }));
      const attempt = factory.createContext({ name: 'vitest', version: '1' }, new AbortController().signal);
      await expect(attempt).rejects.toThrow(`expected executable at ${executable}. Either install it`);
      await expect(attempt).rejects.not.toThrow('additional browser logs');
      if (!isolated) {
        const profile = vi.mocked(playwright.chromium.launchPersistentContext).mock.lastCall![0];
        expect(remove.mock.calls.some(([path]) => path === profile)).toBe(restoreState);
      }
    }), { numRuns: 12, examples: [[['Program Files', 'chrome'], true, false, true], [['chrome'], false, false, false]] });
  });

  // launchPersistentContext() accepts a storageState option and silently ignores
  // it, so the factory must strip it and apply it to the launched context itself.
  it('applies the storage state to a fresh, per-context disposable profile', async () => {
    const browserContext = createMockBrowserContext();
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    const config = await resolveConfig({
      browser: {
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    const result = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[0][1]).not.toHaveProperty('storageState');
    expect(browserContext.setStorageState).toHaveBeenCalledWith('/tmp/auth.json');
    expect(result.browserContext).toBe(browserContext);
    // setStorageState resets origin storage only for origins in the state, so a
    // previously used profile could leak a stale signed-in identity into the
    // audit; the state must land in its own fresh profile.
    const userDataDir = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[0][0];
    expect(userDataDir).toMatch(/-storage-state-[0-9a-f]+$/);

    // One server can hold several live sessions: a second context must get its
    // own profile, or its setup would destroy the first one's running browser.
    const second = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    const secondDir = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[1][0];
    expect(secondDir).not.toBe(userDataDir);

    // The disposable profile is removed with its context; the state file is the
    // durable copy.
    await result.close();
    expect(rmSpy).toHaveBeenCalledWith(userDataDir, { recursive: true, force: true });
    await second.close();
    expect(rmSpy).toHaveBeenCalledWith(secondDir, { recursive: true, force: true });
  });

  // Two explicit browser sessions under the default persistent config used to
  // resolve to the same `mcp-<browser>` profile: one locked it, the second
  // spun on ProcessSingleton and failed with "Browser is already in use".
  it('gives each explicit browser session its own disposable profile while the default context keeps the stable one', async () => {
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-profiles-'));
    process.env.PWMCP_PROFILES_DIR_FOR_TEST = profilesDir;
    try {
      const browserContext = createMockBrowserContext();
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
      const rmSpy = vi.spyOn(fs.promises, 'rm');

      const config = await resolveConfig({});
      const factory = contextFactory(config);
      expect(factory.sessionsUnsupportedReason).toBeUndefined();

      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;
      const defaultResult = await factory.createContext(clientInfo, signal);
      const first = await factory.createContext(clientInfo, signal, { browserSession: true });
      const second = await factory.createContext(clientInfo, signal, { browserSession: true });

      const dirs = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls.map(([directory]) => directory);
      // The default context keeps the stable profile so sign-in state still
      // survives restarts; each session gets a fresh guid-suffixed one.
      expect(dirs[0]).toBe(path.join(profilesDir, stableProfileName()));
      expect(dirs[1]).toMatch(/-session-[0-9a-f]+$/);
      expect(dirs[2]).toMatch(/-session-[0-9a-f]+$/);
      expect(dirs[1]).not.toBe(dirs[2]);

      // Session profiles are removed with their contexts; the stable profile
      // is durable user data and must never be deleted.
      await first.close();
      expect(rmSpy).toHaveBeenCalledWith(dirs[1], { recursive: true, force: true });
      await second.close();
      expect(rmSpy).toHaveBeenCalledWith(dirs[2], { recursive: true, force: true });
      await defaultResult.close();
      expect(rmSpy).not.toHaveBeenCalledWith(dirs[0], expect.anything());
    } finally {
      delete process.env.PWMCP_PROFILES_DIR_FOR_TEST;
      fs.rmSync(profilesDir, { recursive: true, force: true });
    }
  });

  // Each stateful HTTP client's backend builds its own default context, and
  // they all used to resolve to the stable mcp-<browser> profile: the second
  // concurrent client spun on Chromium's ProcessSingleton lock and failed
  // with "Browser is already in use".
  it('hands the stable profile to the first default context and a disposable fallback to a concurrent second', async () => {
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-profiles-'));
    process.env.PWMCP_PROFILES_DIR_FOR_TEST = profilesDir;
    try {
      const launchedDirs = new Map<any, string>();
      vi.mocked(playwright.chromium.launchPersistentContext).mockImplementation(async (dir: string) => {
        const browserContext = createMockBrowserContext();
        launchedDirs.set(browserContext, dir);
        return browserContext;
      });
      const rmSpy = vi.spyOn(fs.promises, 'rm');

      const config = await resolveConfig({});
      const factory = contextFactory(config);
      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;

      const [first, second] = await Promise.all([
        factory.createContext(clientInfo, signal),
        factory.createContext(clientInfo, signal),
      ]);

      const stableDir = path.join(profilesDir, stableProfileName());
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
    } finally {
      delete process.env.PWMCP_PROFILES_DIR_FOR_TEST;
      fs.rmSync(profilesDir, { recursive: true, force: true });
    }
  });

  // A --connect-tool/--vscode provider switch-away starts an async close
  // whose cleanup (the Context's bounded pending-download drain) can still be
  // running when the user switches back: the new default context used to be
  // misclassified as concurrent and silently demoted to a -concurrent-
  // disposable profile, losing the stable profile's sign-in state.
  it('hands the stable profile to a default context arriving while the previous holder is closing', async () => {
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-profiles-'));
    process.env.PWMCP_PROFILES_DIR_FOR_TEST = profilesDir;
    try {
      const launchedDirs = new Map<any, string>();
      vi.mocked(playwright.chromium.launchPersistentContext).mockImplementation(async (dir: string) => {
        const browserContext = createMockBrowserContext();
        launchedDirs.set(browserContext, dir);
        return browserContext;
      });

      const config = await resolveConfig({});
      const factory = contextFactory(config);
      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;
      const stableDir = path.join(profilesDir, stableProfileName());

      const holder = await factory.createContext(clientInfo, signal);
      expect(launchedDirs.get(holder.browserContext)).toBe(stableDir);
      expect(holder.closeStarting).toBeDefined();

      // The holder announces its close (the Context does this ahead of the
      // download drain) and begins a shutdown that stays in flight.
      let finishShutdown = () => {};
      (holder.browserContext.close as any).mockImplementation(() => new Promise<void>(resolve => { finishShutdown = resolve; }));
      holder.closeStarting!();
      const closing = holder.close();

      // A default claimant arriving mid-close is a successor, not genuine
      // concurrency: it must wait for the release instead of launching into
      // a disposable profile...
      const pendingSuccessor = factory.createContext(clientInfo, signal);
      for (let i = 0; i < 10; i++)
        await Promise.resolve();
      expect(vi.mocked(playwright.chromium.launchPersistentContext).mock.calls).toHaveLength(1);

      // ...and it gets the STABLE profile once the close completes.
      finishShutdown();
      await closing;
      const successor = await pendingSuccessor;
      expect(launchedDirs.get(successor.browserContext)).toBe(stableDir);
      await successor.close();
    } finally {
      delete process.env.PWMCP_PROFILES_DIR_FOR_TEST;
      fs.rmSync(profilesDir, { recursive: true, force: true });
    }
  });

  // Directory creation can fail after the factory reserves both the stable profile and a CDP port.
  it('releases the stable-profile claim and the reserved CDP port across mkdir and launch failures', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('mkdir', 'launch', 'success'), { maxLength: 6 }), async attempts => {
      const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-profiles-'));
      const savedDir = process.env.PWMCP_PROFILES_DIR_FOR_TEST;
      process.env.PWMCP_PROFILES_DIR_FOR_TEST = profilesDir;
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
        const factory = contextFactory(await resolveConfig({}));
        const signal = new AbortController().signal;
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
        if (savedDir === undefined)
          delete process.env.PWMCP_PROFILES_DIR_FOR_TEST;
        else
          process.env.PWMCP_PROFILES_DIR_FOR_TEST = savedDir;
        fs.rmSync(profilesDir, { recursive: true, force: true });
      }
    }), { numRuns: 10, examples: [[['mkdir']], [['launch', 'mkdir', 'success', 'launch']]] });
  });

  // Dropping the MCP Roots hash (the old per-client-root profile token) must
  // not collapse every workspace's server onto one bare `mcp-<browser>`
  // profile: separate server processes would contend on Chromium's
  // ProcessSingleton lock and sequential workspaces would inherit each
  // other's cookies and storage. The stable profile is discriminated by a
  // hash of the server's own cwd instead — deterministic across restarts of
  // the same workspace (sign-in state survives), different across workspaces.
  it('keys the stable profile on the workspace cwd: stable across restarts, distinct across workspaces', async () => {
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-profiles-'));
    process.env.PWMCP_PROFILES_DIR_FOR_TEST = profilesDir;
    try {
      const browserContext = createMockBrowserContext();
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);

      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;
      const launchedDir = (call: number) =>
        vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[call][0];

      // Restart parity: a fresh factory built from the same config in the
      // same workspace resolves to the same directory, so the profile's
      // sign-in state survives a server restart.
      const first = await contextFactory(await resolveConfig({})).createContext(clientInfo, signal);
      await first.close();
      const second = await contextFactory(await resolveConfig({})).createContext(clientInfo, signal);
      await second.close();
      expect(launchedDir(0)).toBe(path.join(profilesDir, stableProfileName()));
      expect(launchedDir(1)).toBe(launchedDir(0));

      // A server launched for another workspace (different cwd) gets its own
      // profile: no ProcessSingleton contention, no inherited cookies.
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(path.join(os.tmpdir(), 'some-other-workspace'));
      try {
        const other = await contextFactory(await resolveConfig({})).createContext(clientInfo, signal);
        await other.close();
      } finally {
        cwdSpy.mockRestore();
      }
      expect(launchedDir(2)).toBe(path.join(profilesDir, `mcp-chrome-${workspaceHash(path.join(os.tmpdir(), 'some-other-workspace'))}`));
      expect(launchedDir(2)).not.toBe(launchedDir(0));
    } finally {
      delete process.env.PWMCP_PROFILES_DIR_FOR_TEST;
      fs.rmSync(profilesDir, { recursive: true, force: true });
    }
  });

  it('starts one trace-viewer server per config and shares it across launches', async () => {
    // With --save-trace in persistent mode every launch used to call
    // startTraceViewerServer(), leaking one listening HTTP server per
    // explicit-session open/close cycle for the life of the process.
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-profiles-'));
    process.env.PWMCP_PROFILES_DIR_FOR_TEST = profilesDir;
    try {
      vi.mocked(playwright.chromium.launchPersistentContext).mockImplementation(async () => createMockBrowserContext());

      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;
      await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 8 }), async order => {
        startTraceViewerServerMock.mockClear();
        const factories = await Promise.all(Array.from({ length: 4 }, async () => contextFactory(await resolveConfig({ saveTrace: true }))));
        const dirs = new Map<number, string>();
        for (const id of order) {
          const handle = await factories[id].createContext(clientInfo, signal, { browserSession: true });
          await handle.close();
          const dir = vi.mocked(playwright.chromium.launchPersistentContext).mock.lastCall?.[1]?.tracesDir;
          expect(dir).toMatch(/traces-/);
          if (dirs.has(id))
            expect(dir).toBe(dirs.get(id));
          dirs.set(id, dir!);
          expect(startTraceViewerServerMock).toHaveBeenCalledTimes(dirs.size);
        }
      }), { numRuns: 8, examples: [[[0, 1, 0, 1]]] });
    } finally {
      delete process.env.PWMCP_PROFILES_DIR_FOR_TEST;
      fs.rmSync(profilesDir, { recursive: true, force: true });
    }
  });

  it('gives concurrent persistent launches distinct per-launch CDP ports', async () => {
    // injectCdpPort() used to write the allocated port into the SHARED
    // config.browser.launchOptions; the awaits between allocation and
    // launchPersistentContext() let a concurrent session overwrite it, so
    // both browsers raced for one port and one failed to bind. The port now
    // travels in per-launch options and the shared config stays untouched.
    const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-a11y-profiles-'));
    process.env.PWMCP_PROFILES_DIR_FOR_TEST = profilesDir;
    try {
      const launchGates: Array<(context: any) => void> = [];
      vi.mocked(playwright.chromium.launchPersistentContext).mockImplementation(
          () => new Promise(resolve => launchGates.push(resolve)));

      const config = await resolveConfig({});
      const factory = contextFactory(config);
      const clientInfo = { name: 'vitest', version: '1.0.0' };
      const signal = new AbortController().signal;

      // Both sessions allocate their port and reach the (gated) launch before
      // either resolves — the overwrite window of the old shared-config path.
      const pendingA = factory.createContext(clientInfo, signal, { browserSession: true });
      const pendingB = factory.createContext(clientInfo, signal, { browserSession: true });
      await vi.waitFor(() => expect(launchGates.length).toBe(2));

      const ports = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls
          .map((call: any[]) => call[1]?.cdpPort as number | undefined);
      expect(ports[0]).toEqual(expect.any(Number));
      expect(ports[1]).toEqual(expect.any(Number));
      expect(ports[0]).not.toBe(ports[1]);
      // The allocation never leaks into the shared config.
      expect((config.browser.launchOptions as any)?.cdpPort).toBeUndefined();

      launchGates.forEach(release => release(createMockBrowserContext()));
      await Promise.all([pendingA, pendingB]);
    } finally {
      delete process.env.PWMCP_PROFILES_DIR_FOR_TEST;
      fs.rmSync(profilesDir, { recursive: true, force: true });
    }
  });

  it('reports which modes cannot mint separate per-session contexts', async () => {
    // Shared-context modes must veto browser_session_open instead of handing
    // out a handle that silently routes into everyone else's context.
    const nonIsolatedCdp = contextFactory(await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222' } }));
    expect(nonIsolatedCdp.sessionsUnsupportedReason).toContain('--isolated');

    const isolatedCdp = contextFactory(await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222', isolated: true } }));
    expect(isolatedCdp.sessionsUnsupportedReason).toBeUndefined();

    const nonIsolatedLaunch = contextFactory(await resolveConfig({ browser: { cdpLaunch: { command: 'open' } } }));
    expect(nonIsolatedLaunch.sessionsUnsupportedReason).toContain('--isolated');

    // Even with --isolated, a pinned port launches every session's app on the
    // same endpoint — the second session would attach to the first session's
    // instance instead of its own.
    const pinnedPortLaunch = contextFactory(await resolveConfig({ browser: { cdpLaunch: { command: 'open', port: 9223 }, isolated: true } }));
    expect(pinnedPortLaunch.sessionsUnsupportedReason).toContain('--cdp-launch-port');

    const freePortLaunch = contextFactory(await resolveConfig({ browser: { cdpLaunch: { command: 'open' }, isolated: true } }));
    expect(freePortLaunch.sessionsUnsupportedReason).toBeUndefined();

    const isolated = contextFactory(await resolveConfig({ browser: { isolated: true } }));
    expect(isolated.sessionsUnsupportedReason).toBeUndefined();

    const userProfile = contextFactory(await resolveConfig({ browser: { userDataDir: '/tmp/my-profile' } }));
    expect(userProfile.sessionsUnsupportedReason).toContain('--user-data-dir');

    const extension = new ExtensionContextFactory({ browserChannel: 'chrome' });
    expect(extension.sessionsUnsupportedReason).toContain('--extension');

    const vscode = new VSCodeBrowserContextFactory(await resolveConfig({}), playwright, 'ws://127.0.0.1:1234');
    expect(vscode.sessionsUnsupportedReason).toContain('VS Code');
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
      const replacements = collectFreshPages(browserContext);
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
      const config = await resolveConfig({ browser: { contextOptions: { storageState: { cookies: [], origins: [] } } } });
      const creating = contextFactory(config).createContext({}, new AbortController().signal);
      try {
        await vi.waitFor(() => expect(held.close).toHaveBeenCalledOnce(), { interval: 1 });
        // Let restoration continue if it mistakenly started the close without awaiting it.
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
        expect(navigated.map(page => page.goto.mock.calls[0][0]).sort()).toEqual(urls.filter(url => url !== 'about:blank').sort());
        for (const page of navigated)
          expect(page.goto.mock.invocationCallOrder[0]).toBeGreaterThan(applied);
        expect(replacements).toHaveLength(restored.length);
      } finally {
        gate.resolve();
        await (await creating).close();
      }
    }), { numRuns: 16, examples: [[['https://app.example/a', 'https://app.example/a', 'about:blank'], 1]] });
  });

  it('parks persistent startup pages before the storage state lands', async () => {
    // browser.launchOptions.args can carry a URL, so a page may load before
    // setStorageState() runs and render the anonymous identity — Context
    // would adopt that DOM and a scan could audit the wrong user despite
    // --storage-state.
    const startup = createMockPage('https://app.example/dashboard');
    const browserContext = createMockBrowserContext();
    browserContext.pages.mockReturnValue([startup]);
    const fresh = collectFreshPages(browserContext);
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);

    const config = await resolveConfig({
      browser: {
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(startup.close).toHaveBeenCalledTimes(1);
    expect(startup.close.mock.invocationCallOrder[0]).toBeLessThan(browserContext.setStorageState.mock.invocationCallOrder[0]);
    const replacement = fresh.find(page => page.goto.mock.calls.length)!;
    expect(replacement.goto).toHaveBeenCalledWith('https://app.example/dashboard');
    expect(replacement.goto.mock.invocationCallOrder[0]).toBeGreaterThan(browserContext.setStorageState.mock.invocationCallOrder[0]);
  });

  it('removes the disposable profile when the browser launch itself fails', async () => {
    // The guid-suffixed directory is created before launch; a start that never
    // produces a context must not leave it behind, or every failed start piles
    // another stray profile into the registry directory.
    vi.mocked(playwright.chromium.launchPersistentContext).mockRejectedValue(new Error(`Executable doesn't exist at /ms-playwright/chromium-1234/chrome-linux/chrome`));
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    const config = await resolveConfig({
      browser: {
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('Browser specified in your config is not installed');
    const userDataDir = vi.mocked(playwright.chromium.launchPersistentContext).mock.calls[0][0];
    expect(userDataDir).toMatch(/-storage-state-[0-9a-f]+$/);
    expect(rmSpy).toHaveBeenCalledWith(userDataDir, { recursive: true, force: true });
  });

  it('keeps the regular persistent profile when a launch without storage state fails', async () => {
    // The shared interactive profile is durable user data; launch failures must
    // never delete it — only the disposable storage-state profiles are removed.
    vi.mocked(playwright.chromium.launchPersistentContext).mockRejectedValue(new Error(`Executable doesn't exist at /ms-playwright/chromium-1234/chrome-linux/chrome`));
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    const config = await resolveConfig({});
    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('Browser specified in your config is not installed');
    expect(rmSpy).not.toHaveBeenCalled();
  });

  it('rejects the contradictory --user-data-dir plus --storage-state combination', async () => {
    // A user-supplied profile carries its own session data and cannot be wiped;
    // silently keeping it would let its stale origin storage outvote the state.
    const config = await resolveConfig({
      browser: {
        userDataDir: '/home/user/my-profile',
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('--storage-state and --user-data-dir contradict each other');
    expect(playwright.chromium.launchPersistentContext).not.toHaveBeenCalled();
  });

  describe('storage-state page replacement deadline', () => {
    // A context whose every closed page makes another one appear: the sweep
    // replaced newly arriving pages until a batch found none, so a continuing
    // stream of tabs made the first tool call wait forever.
    function createTabStreamContext(options: { hangAfter?: number } = {}) {
      const browserContext = createMockBrowserContext();
      const events = new EventEmitter();
      browserContext.on.mockImplementation((event: string, listener: (...args: any[]) => void) => events.on(event, listener));
      browserContext.off.mockImplementation((event: string, listener: (...args: any[]) => void) => events.off(event, listener));
      const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
      browserContext.close.mockImplementation(async () => markClosed());
      const streamPage = () => {
        const page = createMockPage('https://restored.example/');
        page.close.mockImplementation(async () => {
          events.emit('page', streamPage());
        });
        return page;
      };
      let newPages = 0;
      browserContext.newPage.mockImplementation(async () => {
        if (options.hangAfter !== undefined && ++newPages > options.hangAfter) {
          // Cancelled only by closing the context.
          await closed;
          throw new Error('Target page, context or browser has been closed');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
        return createMockPage('about:blank');
      });
      browserContext.pages.mockReturnValue([streamPage()]);
      return browserContext;
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    // Profile setup does real I/O first; the deadline starts with the sweep.
    async function untilSweepStarts(browserContext: any) {
      while (!browserContext.newPage.mock.calls.length)
        await new Promise(resolve => setImmediate(resolve));
    }

    it('fails the whole replacement phase at one deadline and stops admitting new pages', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const browserContext = createTabStreamContext();
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
      const factory = contextFactory(await resolveConfig({ browser: { contextOptions: { storageState: '/tmp/auth.json' } } }));
      const failure = expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
          .rejects.toThrow(/Timed out after 30000ms replacing the pages open in the browser profile before applying the storage state/);
      await untilSweepStarts(browserContext);
      await vi.advanceTimersByTimeAsync(30_000);
      await failure;
      expect(browserContext.setStorageState).not.toHaveBeenCalled();
      expect(browserContext.close).toHaveBeenCalledTimes(1);
      const replacements = browserContext.newPage.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(browserContext.newPage).toHaveBeenCalledTimes(replacements);
    });

    it('lets replacements still in flight settle before removing the disposable profile', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const browserContext = createTabStreamContext({ hangAfter: 3 });
      vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);
      const rm = vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
      const factory = contextFactory(await resolveConfig({ browser: { contextOptions: { storageState: '/tmp/auth.json' } } }));
      const failure = expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
          .rejects.toThrow('Timed out after 30000ms');
      await untilSweepStarts(browserContext);
      await vi.advanceTimersByTimeAsync(30_000);
      await failure;
      // The hung newPage() rejected on close, and its page was closed, before the profile was removed.
      const profileRemoval = rm.mock.calls.findIndex(([dir]) => String(dir).includes('-storage-state-'));
      expect(profileRemoval).toBeGreaterThanOrEqual(0);
      expect(browserContext.close.mock.invocationCallOrder[0]).toBeLessThan(rm.mock.invocationCallOrder[profileRemoval]);
    });
  });

  it('closes the launched persistent browser when applying the storage state fails', async () => {
    const browserContext = createMockBrowserContext();
    browserContext.setStorageState.mockRejectedValue(new Error('ENOENT: no such file /tmp/auth.json'));
    vi.mocked(playwright.chromium.launchPersistentContext).mockResolvedValue(browserContext);

    const config = await resolveConfig({
      browser: {
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('ENOENT');
    expect(browserContext.close).toHaveBeenCalledTimes(1);
  });

  it('keeps the shared CDP connection open until the last session releases it', async () => {
    // Every session of a non-isolated CDP factory shares one connection; a
    // sibling closing must not tear down a live audit.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: { cdpEndpoint: 'http://127.0.0.1:9222' },
    });

    const factory = contextFactory(config);
    const first = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    const second = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    await second.close();
    expect(browser.close).not.toHaveBeenCalled();
    // A double release must not steal the remaining session's reference.
    await second.close();
    expect(browser.close).not.toHaveBeenCalled();
    await first.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('does not close the shared CDP connection when a later session fails setup', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValueOnce([browserContext]).mockReturnValue([]);
    browser.newContext.mockRejectedValue(new Error('Target.createBrowserContext: Not supported'));
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: { cdpEndpoint: 'http://127.0.0.1:9222' },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    // The second session's context creation fails; the first session's live
    // connection must survive that cleanup.
    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('Target.createBrowserContext');
    expect(browser.close).not.toHaveBeenCalled();
  });

  it('evicts a fallback context from the memo when it closes', async () => {
    // A context closed externally (while the connection lives on) no longer
    // appears in contexts(); only the memo would remember it, and every later
    // session would receive the dead context.
    const context1 = createMockBrowserContext();
    const context2 = createMockBrowserContext();
    const browser = createMockBrowser(context1);
    browser.contexts.mockReturnValue([]);
    browser.newContext.mockResolvedValueOnce(context1).mockResolvedValueOnce(context2);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: { cdpEndpoint: 'http://127.0.0.1:9222' },
    });

    const factory = contextFactory(config);
    const first = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    expect(first.browserContext).toBe(context1);

    // The created context closes externally; the memo must let go of it.
    const onClose = context1.on.mock.calls.find((call: any[]) => call[0] === 'close')?.[1];
    onClose?.();

    const second = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    expect(browser.newContext).toHaveBeenCalledTimes(2);
    expect(second.browserContext).toBe(context2);
  });

  it('closes an isolated session\'s own context on release, keeping the shared connection', async () => {
    // Each isolated session gets a distinct context on the shared connection;
    // releasing a session must reclaim its context (pages, routes, listeners)
    // instead of letting abandoned contexts pile up until the last session
    // exits — while the connection itself stays for the remaining sibling.
    const context1 = createMockBrowserContext();
    const context2 = createMockBrowserContext();
    const browser = createMockBrowser(context1);
    browser.newContext.mockResolvedValueOnce(context1).mockResolvedValueOnce(context2);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: { cdpEndpoint: 'http://127.0.0.1:9222', isolated: true },
    });

    const factory = contextFactory(config);
    const first = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    const second = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    await first.close();
    expect(context1.close).toHaveBeenCalledTimes(1);
    expect(browser.close).not.toHaveBeenCalled();
    await second.close();
    expect(context2.close).toHaveBeenCalledTimes(1);
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('counts CDP session references per browser generation', async () => {
    // An external disconnect makes the factory hand out a fresh connection
    // while a stale session still holds the old one. With one shared counter
    // the stale release would keep the new connection open forever; counted
    // per browser object, the new connection closes when its own last user
    // exits.
    const context1 = createMockBrowserContext();
    const browser1 = createMockBrowser(context1);
    const context2 = createMockBrowserContext();
    const browser2 = createMockBrowser(context2);
    connectOverCDP.mockResolvedValueOnce(browser1).mockResolvedValueOnce(browser2);

    const config = await resolveConfig({
      browser: { cdpEndpoint: 'http://127.0.0.1:9222' },
    });

    const factory = contextFactory(config);
    const stale = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    // The connection drops externally; the factory's cached browser resets.
    const disconnected = browser1.on.mock.calls.find((call: any[]) => call[0] === 'disconnected')?.[1];
    disconnected?.();

    const fresh = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    expect(fresh.browserContext).toBe(context2);

    // The fresh session is the new browser's only user — closing it must
    // close that browser even though the stale session is still around.
    await fresh.close();
    expect(browser2.close).toHaveBeenCalledTimes(1);
    // And the stale release closes its own dead browser, not the new one.
    await stale.close();
    expect(browser1.close).toHaveBeenCalledTimes(1);
    expect(browser2.close).toHaveBeenCalledTimes(1);
  });

  it('keeps the connection open when a session fails while a sibling is still creating', async () => {
    // The reference is claimed before context creation: a sibling still
    // inside _doCreateContext() must count, or a concurrent failure would
    // see zero holders and close the shared connection out from under it.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValueOnce([]).mockReturnValue([browserContext]);
    let releaseCreate: () => void;
    browser.newContext.mockImplementationOnce(() => new Promise(resolve => { releaseCreate = () => resolve(browserContext); }));
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpEndpoint: 'http://127.0.0.1:9222',
        contextOptions: { storageState: writeStateFile() },
      },
    });

    const factory = contextFactory(config);
    // Session A is creating a fresh fallback context.
    const pendingA = factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalled());

    // Session B fails context creation while A is still in flight.
    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('Cannot apply --storage-state');
    expect(browser.close).not.toHaveBeenCalled();

    releaseCreate!();
    const resultA = await pendingA;
    await resultA.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('hands a fresh CDP connection to a session arriving while the last close is in flight', async () => {
    // The closing browser stayed cached in _browserPromise until its
    // asynchronous 'disconnected' event fired, so a session starting during
    // the disconnect obtained the dying connection and failed newContext().
    // The cache is evicted before the close is awaited.
    const context1 = createMockBrowserContext();
    const context2 = createMockBrowserContext();
    const browser1 = createMockBrowser(context1);
    const browser2 = createMockBrowser(context2);
    let releaseClose: () => void;
    browser1.close.mockImplementation(() => new Promise<void>(resolve => { releaseClose = resolve; }));
    connectOverCDP.mockResolvedValueOnce(browser1).mockResolvedValueOnce(browser2);

    const config = await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222', isolated: true } });
    const factory = contextFactory(config);
    const sessionA = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    // A is the last holder: its close starts disconnecting browser1 and
    // blocks inside browser.close().
    const closingA = sessionA.close();
    await vi.waitFor(() => expect(browser1.close).toHaveBeenCalledTimes(1));

    // A session arriving mid-disconnect must get a fresh connection, not the
    // closing one.
    const sessionB = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    expect(connectOverCDP).toHaveBeenCalledTimes(2);
    expect(sessionB.browserContext).toBe(context2);

    releaseClose!();
    await closingA;

    // B is its own browser's only user; its close disconnects browser2.
    await sessionB.close();
    expect(browser2.close).toHaveBeenCalledTimes(1);
  });

  it('keeps the successor browser cached when a stale disconnected event fires', async () => {
    // Session A's close evicts the cache eagerly and session B obtains a NEW
    // browser before A's close settles. When A's old browser finally fires
    // its asynchronous 'disconnected', that stale event must not wipe B's
    // cached promise — a third session would otherwise churn yet another
    // connection while B's browser is alive.
    const context1 = createMockBrowserContext();
    const context2 = createMockBrowserContext();
    const browser1 = createMockBrowser(context1);
    const browser2 = createMockBrowser(context2);
    let releaseClose: () => void;
    browser1.close.mockImplementation(() => new Promise<void>(resolve => { releaseClose = resolve; }));
    connectOverCDP.mockResolvedValueOnce(browser1).mockResolvedValueOnce(browser2);

    const config = await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222', isolated: true } });
    const factory = contextFactory(config);
    const clientInfo = { name: 'vitest', version: '1.0.0' };
    const signal = new AbortController().signal;

    const sessionA = await factory.createContext(clientInfo, signal);
    const closingA = sessionA.close();
    await vi.waitFor(() => expect(browser1.close).toHaveBeenCalledTimes(1));

    // B arrives mid-close and obtains the fresh connection.
    const sessionB = await factory.createContext(clientInfo, signal);
    expect(sessionB.browserContext).toBe(context2);

    // A's close settles and its browser's 'disconnected' finally fires.
    releaseClose!();
    await closingA;
    const disconnected = browser1.on.mock.calls.find((call: any[]) => call[0] === 'disconnected')?.[1];
    disconnected?.();

    // The stale event must not have evicted B's browser: a third session
    // reuses it instead of opening another connection.
    const sessionC = await factory.createContext(clientInfo, signal);
    expect(connectOverCDP).toHaveBeenCalledTimes(2);
    expect(sessionC.browserContext).toBe(context2);

    await sessionC.close();
    await sessionB.close();
    expect(browser2.close).toHaveBeenCalledTimes(1);
  });

  it('does not close the shared isolated browser while a sibling context is still being created', async () => {
    // BaseContextFactory used to census browser.contexts(): session A closing
    // its only registered context while session B was still awaiting
    // newContext() saw an empty census and closed the shared browser out from
    // under B. The handout count is claimed before the await, so B holds the
    // browser open.
    const contextA = createMockBrowserContext();
    const contextB = createMockBrowserContext();
    const browser = {
      close: vi.fn().mockResolvedValue(undefined),
      contexts: vi.fn().mockReturnValue([]),
      newContext: vi.fn(),
      on: vi.fn(),
    } as any;
    let releaseB: (context: any) => void;
    browser.newContext
        .mockResolvedValueOnce(contextA)
        .mockImplementationOnce(() => new Promise(resolve => { releaseB = resolve; }));
    vi.mocked(playwright.chromium.launch).mockResolvedValue(browser);

    const config = await resolveConfig({ browser: { isolated: true } });
    const factory = contextFactory(config);
    const sessionA = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    const pendingB = factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledTimes(2));

    // A closes while B's newContext() is still in flight: the shared browser
    // must survive for B.
    await sessionA.close();
    expect(contextA.close).toHaveBeenCalledTimes(1);
    expect(browser.close).not.toHaveBeenCalled();

    releaseB!(contextB);
    const sessionB = await pendingB;
    expect(sessionB.browserContext).toBe(contextB);

    // B is the last holder — its close shuts the browser down.
    await sessionB.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('defers the shutdown to a sibling createContext that has not resumed from the cached browser promise', async () => {
    // `await _obtainBrowser()` yields to the microtask queue even when the
    // cached promise is already resolved, and the handout count used to be
    // claimed only after resumption. Session B entering createContext()
    // synchronously (no awaits completed) was therefore invisible to session
    // A's close, which saw zero remaining handouts and shut the shared
    // browser down under B. The acquisition is now registered synchronously,
    // so A defers the shutdown to B.
    const contextA = createMockBrowserContext();
    const contextB = createMockBrowserContext();
    const browser = {
      close: vi.fn().mockResolvedValue(undefined),
      contexts: vi.fn().mockReturnValue([]),
      newContext: vi.fn().mockResolvedValueOnce(contextA).mockResolvedValueOnce(contextB),
      on: vi.fn(),
    } as any;
    vi.mocked(playwright.chromium.launch).mockResolvedValue(browser);

    const config = await resolveConfig({ browser: { isolated: true } });
    const factory = contextFactory(config);
    const clientInfo = { name: 'vitest', version: '1.0.0' };
    const signal = new AbortController().signal;

    const sessionA = await factory.createContext(clientInfo, signal);
    // B starts createContext and A closes within the same synchronous
    // continuation — B has completed no awaits yet.
    const pendingB = factory.createContext(clientInfo, signal);
    await sessionA.close();
    expect(contextA.close).toHaveBeenCalledTimes(1);
    expect(browser.close).not.toHaveBeenCalled();

    // B resumes onto the same live browser instead of failing.
    const sessionB = await pendingB;
    expect(sessionB.browserContext).toBe(contextB);
    expect(playwright.chromium.launch).toHaveBeenCalledTimes(1);

    // B inherited the last handout — its close shuts the browser down.
    await sessionB.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('defers the CDP disconnect to a sibling createContext that has not resumed from the cached browser promise', async () => {
    // Same window as the isolated variant, on the shared-context CDP path:
    // session B's holder count is claimed atomically with the cached
    // browser's delivery, so session A closing inside B's await window must
    // not disconnect the shared connection.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({ browser: { cdpEndpoint: 'http://127.0.0.1:9222' } });
    const factory = contextFactory(config);
    const clientInfo = { name: 'vitest', version: '1.0.0' };
    const signal = new AbortController().signal;

    const sessionA = await factory.createContext(clientInfo, signal);
    const pendingB = factory.createContext(clientInfo, signal);
    await sessionA.close();
    expect(browser.close).not.toHaveBeenCalled();

    const sessionB = await pendingB;
    expect(sessionB.browserContext).toBe(browserContext);
    expect(connectOverCDP).toHaveBeenCalledTimes(1);

    await sessionB.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('closes the deferred shared browser when the last in-flight creation fails', async () => {
    // Session A's close deferred the browser shutdown to B's in-flight
    // handout; if B's creation then fails, B must close the browser instead
    // of leaving it running with no owner.
    const contextA = createMockBrowserContext();
    const browser = {
      close: vi.fn().mockResolvedValue(undefined),
      contexts: vi.fn().mockReturnValue([]),
      newContext: vi.fn(),
      on: vi.fn(),
    } as any;
    let rejectB: (error: Error) => void;
    browser.newContext
        .mockResolvedValueOnce(contextA)
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectB = reject; }));
    vi.mocked(playwright.chromium.launch).mockResolvedValue(browser);

    const config = await resolveConfig({ browser: { isolated: true } });
    const factory = contextFactory(config);
    const sessionA = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    const pendingB = factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledTimes(2));

    await sessionA.close();
    expect(browser.close).not.toHaveBeenCalled();

    rejectB!(new Error('Target crashed'));
    await expect(pendingB).rejects.toThrow('Target crashed');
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
        const factory = contextFactory(await resolveConfig({ browser: browserOptions }));
        const acquire = () => factory.createContext({}, new AbortController().signal);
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
      const contextA = createMockBrowserContext();
      const contextB = createMockBrowserContext();
      const browser = createMockBrowser(contextA);
      browser.newContext.mockResolvedValueOnce(contextA).mockResolvedValueOnce(contextB);
      vi.mocked(obtain).mockResolvedValue(browser);
      let finishCleanup: () => void;
      contextA.close.mockImplementation(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
      const factory = contextFactory(await resolveConfig({ browser: browserOptions }));
      const signal = new AbortController().signal;
      const first = await factory.createContext({}, signal);
      const second = await factory.createContext({}, signal);

      const closingFirst = first.close();
      expect(contextA.close).toHaveBeenCalledTimes(1);
      await first.close();
      await second.close();
      expect(contextB.close).toHaveBeenCalledTimes(1);
      expect(browser.close).not.toHaveBeenCalled();

      finishCleanup!();
      await closingFirst;
      await second.close();
      expect(contextA.close).toHaveBeenCalledTimes(1);
      expect(contextB.close).toHaveBeenCalledTimes(1);
      expect(browser.close).toHaveBeenCalledTimes(1);
    });

    it('evicts before last owned-context cleanup and ignores stale disconnects during that cleanup', async () => {
      const contextA = createMockBrowserContext();
      const contextB = createMockBrowserContext();
      const contextC = createMockBrowserContext();
      const browserA = createMockBrowser(contextA);
      const browserB = createMockBrowser(contextB);
      browserB.newContext.mockResolvedValueOnce(contextB).mockResolvedValueOnce(contextC);
      vi.mocked(obtain).mockResolvedValueOnce(browserA).mockResolvedValue(browserB);
      let finishCleanup: () => void;
      contextA.close.mockImplementation(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
      const factory = contextFactory(await resolveConfig({ browser: browserOptions }));
      const signal = new AbortController().signal;
      const first = await factory.createContext({}, signal);

      const closingFirst = first.close();
      expect(contextA.close).toHaveBeenCalledTimes(1);
      expect(browserA.close).not.toHaveBeenCalled();
      const second = await factory.createContext({}, signal);
      expect(second.browserContext).toBe(contextB);
      const staleDisconnect = browserA.on.mock.calls.find(call => call[0] === 'disconnected')[1];
      staleDisconnect();
      const third = await factory.createContext({}, signal);
      expect(third.browserContext).toBe(contextC);
      expect(obtain).toHaveBeenCalledTimes(2);

      finishCleanup!();
      await closingFirst;
      expect(browserA.close).toHaveBeenCalledTimes(1);
      await second.close();
      expect(browserB.close).not.toHaveBeenCalled();
      await third.close();
      expect(browserB.close).toHaveBeenCalledTimes(1);
    });

    it('releases a failed creating sibling after the previous holder deferred shutdown', async () => {
      const browserContext = createMockBrowserContext();
      const browser = createMockBrowser(browserContext);
      let failCreation: (error: Error) => void;
      browser.newContext.mockResolvedValueOnce(browserContext).mockImplementationOnce(() =>
        new Promise((_resolve, reject) => { failCreation = reject; }));
      vi.mocked(obtain).mockResolvedValue(browser);
      const factory = contextFactory(await resolveConfig({ browser: browserOptions }));
      const signal = new AbortController().signal;
      const first = await factory.createContext({}, signal);
      const creating = factory.createContext({}, signal);
      await vi.waitFor(() => expect(browser.newContext).toHaveBeenCalledTimes(2));

      await first.close();
      expect(browserContext.close).toHaveBeenCalledTimes(1);
      expect(browser.close).not.toHaveBeenCalled();
      failCreation!(new Error('Context creation failed'));
      await expect(creating).rejects.toThrow('Context creation failed');
      expect(browser.close).toHaveBeenCalledTimes(1);
    });

    it('retries after a shared failed acquisition without leaving phantom holders', async () => {
      const browserContext = createMockBrowserContext();
      const browser = createMockBrowser(browserContext);
      vi.mocked(obtain).mockRejectedValueOnce(new Error('Connection failed')).mockResolvedValue(browser);
      const factory = contextFactory(await resolveConfig({ browser: browserOptions }));
      const signal = new AbortController().signal;
      const pendingA = factory.createContext({}, signal);
      const pendingB = factory.createContext({}, signal);
      await Promise.all([
        expect(pendingA).rejects.toThrow('Connection failed'),
        expect(pendingB).rejects.toThrow('Connection failed'),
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

  it('lets a later session join the context the fallback created, without resetting it', async () => {
    // The context created for a contextless target already carries the state;
    // a second session finds it as the browser's existing context and must
    // not run the global reset over the first session's live state.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValueOnce([]).mockReturnValue([browserContext]);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpEndpoint: 'http://127.0.0.1:9222',
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    const first = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
    const second = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(browser.newContext).toHaveBeenCalledTimes(1);
    expect(first.browserContext).toBe(second.browserContext);
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
  });

  it('shares one fallback context between sessions arriving at a contextless target', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValue([]);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpEndpoint: 'http://127.0.0.1:9222',
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    const [first, second] = await Promise.all([
      factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal),
      factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal),
    ]);

    expect(browser.newContext).toHaveBeenCalledTimes(1);
    expect(first.browserContext).toBe(second.browserContext);
  });

  it('creates a fresh context when the attached CDP browser exposes none', async () => {
    // An attached target can expose zero contexts; dereferencing contexts()[0]
    // unguarded would hand an undefined context to the caller (or TypeError
    // inside the storage-state apply). The VS Code path already falls back to
    // newContext(); the CDP paths do the same.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValue([]);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpEndpoint: 'http://127.0.0.1:9222',
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    const result = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    // The fresh context receives the configured options — storage state
    // included — directly; the reuse-path apply has nothing to run on.
    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
    expect(result.browserContext).toBe(browserContext);
  });

  it('creates a fresh context when the launched CDP app exposes none', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValue([]);
    spawnMock.mockReturnValue(createMockChildProcess());
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 },
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    const result = await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
    expect(result.browserContext).toBe(browserContext);
  });

  it('terminates the launched CDP child when obtaining a context fails', async () => {
    // The desktop process is already running once the CDP connection is up; a
    // context-creation failure must not leave it running with no close() holder.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.newContext.mockRejectedValue(new Error('ENOENT: no such file /tmp/auth.json'));
    const childProcess = createMockChildProcess();
    spawnMock.mockReturnValue(childProcess);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        isolated: true,
        cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 },
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('ENOENT');
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(childProcess.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('applies the storage state to isolated CDP attach sessions', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        cdpEndpoint: 'http://127.0.0.1:9222',
        isolated: true,
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
  });

  it('applies the storage state to isolated CDP launch sessions', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    spawnMock.mockReturnValue(createMockChildProcess());
    connectOverCDP.mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        isolated: true,
        cdpLaunch: { command: 'open', port: 9222, startupTimeoutMs: 500 },
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
  });

  it('applies the storage state to remote browser sessions', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    vi.mocked(playwright.chromium.connect).mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        remoteEndpoint: 'ws://127.0.0.1:3000/',
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
  });

  it('applies the storage state to isolated browser contexts', async () => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    vi.mocked(playwright.chromium.launch).mockResolvedValue(browser);

    const config = await resolveConfig({
      browser: {
        isolated: true,
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = contextFactory(config);
    await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);

    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ storageState: '/tmp/auth.json' }));
  });

  // --extension runs every tool through ExtensionContextFactory whatever
  // contextFactory() built, so --isolated must not talk it past the guard.
  it('rejects a storage state the extension factory would silently drop, even with --isolated', async () => {
    const config = await resolveConfig({
      browser: {
        isolated: true,
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });
    const extensionFactory = new ExtensionContextFactory({ browserChannel: 'chrome' });

    expect(() => contextFactory(config)).not.toThrow();
    expect(() => assertStorageStateSupported(config, extensionFactory, 'remedy'))
        .toThrow('Storage state cannot be applied in this mode');
  });

  it('flags the profile conflict only when both a storage state and a user profile are set', async () => {
    const both = await resolveConfig({
      browser: { userDataDir: '/home/user/my-profile', contextOptions: { storageState: '/tmp/auth.json' } },
    });
    const stateOnly = await resolveConfig({
      browser: { contextOptions: { storageState: '/tmp/auth.json' } },
    });
    const profileOnly = await resolveConfig({
      browser: { userDataDir: '/home/user/my-profile' },
    });

    expect(() => assertStorageStateDoesNotResetUserProfile(both, 'Drop one of them.'))
        .toThrow(/--storage-state and --user-data-dir contradict each other.*Drop one of them\./);
    expect(() => assertStorageStateDoesNotResetUserProfile(stateOnly, 'remedy')).not.toThrow();
    expect(() => assertStorageStateDoesNotResetUserProfile(profileOnly, 'remedy')).not.toThrow();
  });
});

describe('VSCodeBrowserContextFactory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function createVSCodePlaywright(browser: any) {
    return { chromium: { connect: vi.fn().mockResolvedValue(browser) } } as any;
  }

  it.each([false, true])('imports storage only when the VS Code provider creates a fresh context (existing: %s)', async existing => {
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    browser.contexts.mockReturnValue(existing ? [browserContext] : []);
    const config = await resolveConfig({ browser: { contextOptions: { storageState: { cookies: [], origins: [] } } } });
    const factory = new VSCodeBrowserContextFactory(config, createVSCodePlaywright(browser), 'ws://127.0.0.1:1234/');
    const result = factory.createContext({ name: 'vitest' }, new AbortController().signal);
    if (existing) {
      await expect(result).rejects.toThrow('Cannot apply --storage-state');
      expect(browser.close).toHaveBeenCalledTimes(1);
      expect(browser.newContext).not.toHaveBeenCalled();
    } else {
      expect((await result).browserContext).toBe(browserContext);
      expect(browser.newContext).toHaveBeenCalledWith(config.browser.contextOptions);
    }
    expect(browserContext.storageState).not.toHaveBeenCalled();
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
    expect(browserContext.newPage).not.toHaveBeenCalled();
    expect(browserContext.close).not.toHaveBeenCalled();
  });

  it('lets the VS Code endpoint choose the sandbox default but forwards explicit values', async () => {
    const browser = createMockBrowser(createMockBrowserContext());
    const vscodePlaywright = createVSCodePlaywright(browser);

    for (const [config, expected] of [
      [await resolveConfig({}), undefined],
      [await resolveConfig({ browser: { launchOptions: { chromiumSandbox: false } } }), false],
      [await resolveConfig({ browser: { launchOptions: { chromiumSandbox: true } } }), true],
    ] as const) {
      const factory = new VSCodeBrowserContextFactory(config, vscodePlaywright, 'ws://127.0.0.1:1234/');
      await factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal);
      const endpoint = new URL(vscodePlaywright.chromium.connect.mock.calls.at(-1)[0]);
      const launchOptions = JSON.parse(endpoint.searchParams.get('launch-options')!);
      expect(launchOptions.chromiumSandbox).toBe(expected);
    }
  });

  it('rejects a storage state aimed at a user-supplied profile before connecting', async () => {
    // The configured --user-data-dir is forwarded to the extension's launch,
    // so the reused context lives inside the user's own profile — the same
    // profile the persistent factory refuses to reset to a recorded state.
    const browserContext = createMockBrowserContext();
    const browser = createMockBrowser(browserContext);
    const vscodePlaywright = createVSCodePlaywright(browser);
    const config = await resolveConfig({
      browser: {
        userDataDir: '/home/user/my-profile',
        contextOptions: { storageState: '/tmp/auth.json' },
      },
    });

    const factory = new VSCodeBrowserContextFactory(config, vscodePlaywright, 'ws://127.0.0.1:1234/');

    await expect(factory.createContext({ name: 'vitest', version: '1.0.0' }, new AbortController().signal))
        .rejects.toThrow('--storage-state and --user-data-dir contradict each other');
    expect(vscodePlaywright.chromium.connect).not.toHaveBeenCalled();
    expect(browserContext.setStorageState).not.toHaveBeenCalled();
  });

});
