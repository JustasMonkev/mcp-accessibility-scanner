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
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import * as playwright from 'playwright-core';
import type { Browser, BrowserContext, BrowserContextOptions, BrowserType, Page } from 'playwright-core';
import coreBundle from 'playwright-core/lib/coreBundle';
import { errorMessage, logUnhandledError, testDebug } from '@/utils/log';
import { createGuid, createHash, createShortGuid } from '@/utils/guid';
import { outputFile } from '@/config';
import { ensureNetworkPolicyRoutes } from '@/networkPolicy';
import { connectOverCDP } from '@/utils/cdpConnection';
import { rejectOnAbort, settleWithin, sleep } from '@/utils/timeout';
import { printToStderr } from '@/utils/terminal';
import type { FullConfig } from '@/config';

const { registryDirectory } = coreBundle.registry;
const { startTraceViewerServer, traceViewerPath } = coreBundle.server;
const defaultCdpTimeoutMs = 30_000;
const pageReplacementTimeoutMs = 30_000;
const cdpAttachTimeoutHint = 'The CDP WebSocket connected, but Playwright did not finish attaching before the timeout. An existing tab can block the attach: a sleeping or unresponsive tab can stall it, and on Playwright 1.63.0 so did a tab without a renderer (crashed, or discarded by Memory Saver). Reload or close that tab in the browser yourself, or attach to a separate browser, then retry; a longer --cdp-timeout helps only when the attach is merely slow.';
const isCdpAttachTimeout = (error: unknown): error is Error => error instanceof Error && error.name === 'TimeoutError' && error.message.includes('<ws connected>');
const browserNotInstalledError = (message: string) => {
  const match = message.match(/Executable doesn't exist at ([^\r\n]+)/);
  return new Error(`Browser specified in your config is not installed${match ? `; expected executable at ${match[1].trim()}` : ''}. Either install it (likely) or change the config.`);
};

export const persistentProfileConflictRemedy = 'Drop --user-data-dir (a managed, disposable profile is used for storage-state sessions), or drop the storage state and sign in in that profile instead.';

export function assertStorageStateSupported(config: FullConfig, factory: BrowserContextFactory, remedy: string): void {
  if (config.browser.contextOptions.storageState && !factory.appliesStorageState)
    throw new Error(`Storage state cannot be applied in this mode. ${remedy}`);
}

export function assertStorageStateDoesNotResetUserProfile(config: FullConfig, remedy: string): void {
  if (config.browser.contextOptions.storageState && config.browser.userDataDir)
    throw new Error(`--storage-state and --user-data-dir contradict each other: the profile carries its own session data, and resetting a user-supplied profile to match the recorded state would destroy it. ${remedy}`);
}

function assertReusedContextStorageStateSupported(config: FullConfig): void {
  if (config.browser.contextOptions.storageState)
    throw new Error('Cannot apply --storage-state to an existing browser context: on Playwright 1.63.0 its rollback snapshot ran service-worker-served scripts and altered storage, and imports into existing contexts stay disabled until revalidated. Use a fresh context (for CDP, add --isolated), or omit --storage-state and sign in interactively. No storage snapshot or reset was attempted.');
}

export async function existingOrNewBrowserContext(browser: Browser, config: FullConfig, reuseExisting = true): Promise<BrowserContext> {
  const existing = reuseExisting ? browser.contexts()[0] : undefined;
  if (!existing)
    return await browser.newContext(config.browser.contextOptions);
  assertReusedContextStorageStateSupported(config);
  return existing;
}

export function contextFactory(config: FullConfig): BrowserContextFactory & { readonly appliesStorageState: true } {
  const { remoteEndpoint, cdpLaunch, cdpEndpoint, browserName, isolated, contextOptions, launchOptions } = config.browser;
  if (remoteEndpoint)
    return new RemoteContextFactory(config, remoteEndpoint);
  if (cdpLaunch)
    return new CdpLaunchContextFactory(config, cdpLaunch);
  if (cdpEndpoint)
    return new CdpContextFactory(config, cdpEndpoint);
  const { isMobile, screen, viewport, clientCertificates, proxy } = contextOptions;
  if (browserName === 'firefox' && isMobile && screen && viewport && (screen.width !== viewport.width || screen.height !== viewport.height))
    throw new Error('Firefox 162 mobile emulation cannot honor screen dimensions that differ from the viewport (Playwright 1.66.0). Choose Chromium or WebKit, or explicitly configure equal screen and viewport dimensions. No browser was started.');
  if (isolated)
    return new IsolatedContextFactory(config);
  if (browserName === 'firefox' && clientCertificates?.length && (proxy ?? launchOptions.proxy))
    throw new Error('Persistent Firefox does not support clientCertificates together with a proxy: Playwright bypasses the certificate interceptor and omits the client certificate. Use --isolated with Firefox, select Chromium explicitly, or remove the proxy. No browser was started.');
  return new PersistentContextFactory(config);
}

export type ClientInfo = { name?: string; version?: string };
export type ContextHandle = { browserContext: BrowserContext; close: () => Promise<void>; closeStarting?: () => void };
export type CreateContextOptions = { browserSession?: boolean };

export async function leaveOnAbort(creating: Promise<ContextHandle>, abortSignal: AbortSignal): Promise<ContextHandle> {
  try {
    return await rejectOnAbort(() => creating, abortSignal);
  } catch (error) {
    void creating.then(handle => handle.close()).catch(logUnhandledError);
    throw error;
  }
}

export interface BrowserContextFactory {
  readonly ownsBrowser?: boolean;
  readonly sharedContext?: boolean;
  readonly disconnectsOnClose?: boolean;
  readonly createsEmptyContext?: boolean;
  readonly attachNeedsUser?: boolean;
  readonly appliesStorageState?: boolean;
  readonly sessionsUnsupportedReason?: string;
  createContext(clientInfo: ClientInfo, abortSignal: AbortSignal, options?: CreateContextOptions): Promise<ContextHandle>;
}

abstract class BaseContextFactory implements BrowserContextFactory {
  readonly ownsBrowser: boolean = false;
  readonly appliesStorageState = true;
  private _browserPromise: Promise<Browser> | undefined;
  private _handoutCounts = new WeakMap<Browser, number>();
  private _pendingAcquisitions = new Map<Promise<Browser>, number>();

  constructor(private readonly _logName: string, readonly config: FullConfig) {}

  protected abstract _doObtainBrowser(clientInfo: ClientInfo): Promise<Browser>;
  protected get _ownsContext(): boolean { return true; }
  protected _doCreateContext(browser: Browser): Promise<BrowserContext> {
    return browser.newContext(this.config.browser.contextOptions);
  }

  private _evictBrowser(promise: Promise<Browser>): void {
    if (this._browserPromise === promise)
      this._browserPromise = undefined;
  }

  createContext(clientInfo: ClientInfo, abortSignal: AbortSignal): Promise<ContextHandle> {
    return this.ownsBrowser ? this._createContext(clientInfo) : leaveOnAbort(this._createContext(clientInfo, abortSignal), abortSignal);
  }

  private async _createContext(clientInfo: ClientInfo, abortSignal?: AbortSignal): Promise<ContextHandle> {
    testDebug(`create browser context (${this._logName})`);
    let obtainedPromise = this._browserPromise;
    if (!obtainedPromise) {
      testDebug(`obtain browser (${this._logName})`);
      const promise = this._doObtainBrowser(clientInfo);
      this._browserPromise = obtainedPromise = promise;
      void promise.then(b => b.on('disconnected', () => this._evictBrowser(promise))).catch(() => this._evictBrowser(promise));
    }
    this._pendingAcquisitions.set(obtainedPromise, (this._pendingAcquisitions.get(obtainedPromise) ?? 0) + 1);
    let browser: Browser;
    try {
      browser = await obtainedPromise;
      this._handoutCounts.set(browser, (this._handoutCounts.get(browser) ?? 0) + 1);
    } finally {
      const pending = (this._pendingAcquisitions.get(obtainedPromise) ?? 0) - 1;
      if (pending > 0)
        this._pendingAcquisitions.set(obtainedPromise, pending);
      else
        this._pendingAcquisitions.delete(obtainedPromise);
    }
    let released = false;
    const release = async (context?: BrowserContext) => {
      if (released)
        return;
      released = true;
      if (this._handoutCounts.get(browser) === 1 && !this._pendingAcquisitions.has(obtainedPromise))
        this._evictBrowser(obtainedPromise);
      if (context && this._ownsContext)
        await context.close().catch(logUnhandledError);
      const remaining = (this._handoutCounts.get(browser) ?? 0) - 1;
      this._handoutCounts.set(browser, remaining);
      if (remaining === 0 && !this._pendingAcquisitions.has(obtainedPromise)) {
        this._evictBrowser(obtainedPromise);
        await browser.close().catch(logUnhandledError);
      }
    };
    let creating: Promise<BrowserContext> | undefined;
    try {
      const browserContext = await rejectOnAbort(() => creating = this._doCreateContext(browser), abortSignal);
      return { browserContext, close: () => release(browserContext) };
    } catch (error) {
      if (abortSignal?.aborted && this._ownsContext)
        void creating?.then(context => context.close()).catch(logUnhandledError);
      await release();
      throw error;
    }
  }
}

async function withCdpLaunchEnv<T>(config: FullConfig, contextOptions: BrowserContextOptions, run: (baseOptions: Record<string, unknown>) => Promise<T>): Promise<T> {
  const tracesDir = await startTraceServer(config);
  const reserved = config.browser.browserName === 'chromium' ? await reserveFreePort() : undefined;
  try {
    const baseOptions: Record<string, unknown> = {
      tracesDir,
      ...config.browser.launchOptions,
      ...contextOptions,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    };
    if (reserved)
      baseOptions.cdpPort = reserved.port;
    return await run(baseOptions);
  } finally {
    reserved?.release();
  }
}

class IsolatedContextFactory extends BaseContextFactory {
  override readonly ownsBrowser = true;
  readonly createsEmptyContext = true;

  constructor(config: FullConfig) { super('isolated', config); }

  protected override _doObtainBrowser(): Promise<Browser> {
    return withCdpLaunchEnv(this.config, {}, baseOptions =>
      playwright[this.config.browser.browserName].launch(baseOptions).catch(error => {
        if (errorMessage(error).includes("Executable doesn't exist"))
          throw browserNotInstalledError(errorMessage(error));
        throw error;
      }));
  }
}

class CdpContextFactory extends BaseContextFactory {
  private _createdContexts = new WeakSet<BrowserContext>();
  private _fallbackContext = new WeakMap<Browser, Promise<BrowserContext>>();

  constructor(config: FullConfig, private readonly _cdpEndpoint: string) { super('cdp', config); }

  get sharedContext(): boolean { return !this.config.browser.isolated; }
  get createsEmptyContext(): boolean { return this.config.browser.isolated === true; }
  protected override get _ownsContext(): boolean { return !!this.config.browser.isolated; }
  get sessionsUnsupportedReason(): string | undefined {
    return this.config.browser.isolated ? undefined : "this connection attaches to the browser's existing context, which every session would share (same tabs, cookies and storage). Add --isolated to give each session its own browser context.";
  }

  protected override async _doObtainBrowser(clientInfo: ClientInfo): Promise<Browser> {
    return connectOverCDP(this._cdpEndpoint, { headers: cdpConnectHeaders(clientInfo, this.config.browser), timeout: this.config.browser.cdpTimeout, noDefaults: true }).catch(error => {
      if (isCdpAttachTimeout(error))
        error.message += `\n${cdpAttachTimeoutHint}`;
      throw error;
    });
  }

  protected override async _doCreateContext(browser: Browser): Promise<BrowserContext> {
    if (this.config.browser.isolated)
      return await browser.newContext(this.config.browser.contextOptions);
    const existing = browser.contexts()[0];
    if (!existing) {
      let creating = this._fallbackContext.get(browser);
      if (!creating) {
        creating = browser.newContext(this.config.browser.contextOptions).then(created => {
          this._createdContexts.add(created);
          created.on('close', () => this._fallbackContext.delete(browser));
          return created;
        });
        this._fallbackContext.set(browser, creating);
        creating.catch(() => this._fallbackContext.delete(browser));
      }
      return await creating;
    }
    if (!this._createdContexts.has(existing))
      assertReusedContextStorageStateSupported(this.config);
    return existing;
  }
}

class RemoteContextFactory extends BaseContextFactory {
  readonly createsEmptyContext = true;

  constructor(config: FullConfig, private readonly _remoteEndpoint: string) { super('remote', config); }

  protected override async _doObtainBrowser(): Promise<Browser> {
    const { browserName, launchOptions } = this.config.browser;
    const url = new URL(this._remoteEndpoint);
    url.searchParams.set('browser', browserName);
    url.searchParams.set('launch-options', JSON.stringify(launchOptions));
    return playwright[browserName].connect(String(url));
  }
}

type SlotClaim = { closing: boolean; released: Promise<void>; release: () => void };

class ExclusiveSlot {
  current: SlotClaim | undefined;

  claim(): SlotClaim {
    const { promise: released, resolve } = Promise.withResolvers<void>();
    const claim: SlotClaim = {
      closing: false,
      released,
      release: () => {
        if (this.current === claim)
          this.current = undefined;
        resolve();
      },
    };
    return this.current = claim;
  }
}

class CdpLaunchContextFactory implements BrowserContextFactory {
  readonly appliesStorageState = true;
  private readonly _pinnedPortSlot = new ExclusiveSlot();

  constructor(readonly config: FullConfig, private readonly _cdpLaunch: NonNullable<FullConfig['browser']['cdpLaunch']>) {}

  get createsEmptyContext(): boolean { return this.config.browser.isolated === true; }
  get sessionsUnsupportedReason(): string | undefined {
    if (!this.config.browser.isolated)
      return "without --isolated each session would attach to a launched application's single shared context (same tabs, cookies and storage). Add --isolated to give each session its own browser context.";
    if (this._cdpLaunch.port !== undefined)
      return "the pinned --cdp-launch-port can serve only one launched application at a time, so a second session would attach to the first session's instance. Drop --cdp-launch-port (each session then launches on its own free port) or run one session at a time.";
  }

  async createContext(clientInfo: ClientInfo, abortSignal: AbortSignal): Promise<ContextHandle> {
    const cdpLaunch = this._cdpLaunch;
    const startupTimeoutMs = cdpLaunch.startupTimeoutMs ?? defaultCdpTimeoutMs;
    if (cdpLaunch.port !== undefined) {
      if (this._pinnedPortSlot.current?.closing)
        await settleWithin(this._pinnedPortSlot.current.released, startupTimeoutMs, abortSignal);
      if (this._pinnedPortSlot.current)
        throw new Error(`The pinned --cdp-launch-port ${cdpLaunch.port} already serves a launched application from another live browser context, and a second launch on the same port would silently attach to that application instead of its own. Close the other context first, or drop --cdp-launch-port so each context launches on its own free port.`);
    }
    const { port, release } = cdpLaunch.port === undefined ? await reserveFreePort() : { port: cdpLaunch.port };
    const endpoint = `http://127.0.0.1:${port}`;
    const args = (cdpLaunch.args ?? []).map(arg => arg.replaceAll('{port}', String(port)));
    let browser: Browser;
    let childProcess: ReturnType<typeof spawn>;
    let pinnedLaunch: SlotClaim | undefined;
    const launchFinished = Promise.withResolvers<void>();
    try {
      childProcess = spawn(cdpLaunch.command, args, { cwd: cdpLaunch.cwd, env: { ...process.env, ...cdpLaunch.env }, stdio: ['ignore', 'ignore', 'pipe'] });
      const launchFailure = AbortSignal.any([watchLaunchFailure(childProcess, cdpLaunch.command, endpoint), abortSignal]);
      if (cdpLaunch.port !== undefined) {
        const claim = this._pinnedPortSlot.claim();
        pinnedLaunch = claim;
        childProcess.once('exit', code => {
          // A clean launcher exit can hand off to a still-running application.
          if (code === 0)
            void launchFinished.promise.then(claim.release);
          else
            claim.release();
        });
        childProcess.once('error', claim.release);
      }
      childProcess.stderr?.on('data', data => testDebug(`cdp-launch stderr: ${String(data).trimEnd()}`));
      browser = await this._waitForBrowser(endpoint, clientInfo, childProcess, startupTimeoutMs, launchFailure);
    } catch (error) {
      if (pinnedLaunch)
        pinnedLaunch.closing = true;
      launchFinished.resolve();
      throw error;
    } finally {
      release?.();
    }
    const closeLaunchedApp = async () => {
      if (pinnedLaunch)
        pinnedLaunch.closing = true;
      await browser.close().catch(logUnhandledError);
      launchFinished.resolve();
      childProcess.kill('SIGTERM');
    };
    try {
      return { browserContext: await rejectOnAbort(() => existingOrNewBrowserContext(browser, this.config, !this.config.browser.isolated), abortSignal), close: closeLaunchedApp };
    } catch (error) {
      await closeLaunchedApp();
      throw error;
    }
  }

  private async _waitForBrowser(endpoint: string, clientInfo: ClientInfo, childProcess: ReturnType<typeof spawn>, startupTimeoutMs: number, launchFailure: AbortSignal): Promise<Browser> {
    const deadline = Date.now() + startupTimeoutMs;
    const headers = cdpConnectHeaders(clientInfo, this.config.browser);
    const cdpTimeout = this.config.browser.cdpTimeout ?? defaultCdpTimeoutMs;
    const failLaunch = () => { childProcess.kill('SIGTERM'); return launchFailure.reason; };
    let attachTimedOut = false;
    let lastError: unknown;
    for (;;) {
      if (launchFailure.aborted)
        throw failLaunch();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        childProcess.kill('SIGTERM');
        throw new Error(`Timed out waiting for CDP endpoint ${endpoint}.${attachTimedOut ? ` ${cdpAttachTimeoutHint}` : ''}`, { cause: lastError });
      }
      const attempt = connectOverCDP(endpoint, { headers, timeout: cdpTimeout > 0 ? Math.min(cdpTimeout, remaining) : remaining, noDefaults: true });
      try {
        return await rejectOnAbort(() => attempt, launchFailure);
      } catch (error) {
        if (launchFailure.aborted) {
          attempt.then(b => b.close(), () => {}).catch(logUnhandledError);
          throw failLaunch();
        }
        attachTimedOut ||= isCdpAttachTimeout(error);
        lastError = error;
      }
      const backoff = Math.min(50, deadline - Date.now());
      if (backoff <= 0)
        continue;
      try {
        await sleep(backoff, launchFailure);
      } catch {
        throw failLaunch();
      }
    }
  }
}

function watchLaunchFailure(childProcess: ReturnType<typeof spawn>, command: string, endpoint: string): AbortSignal {
  const controller = new AbortController();
  let spawned = false;
  childProcess.once('spawn', () => { spawned = true; });
  childProcess.on('error', error => {
    if (controller.signal.aborted)
      return;
    controller.abort(new Error(spawned
      ? `CDP launch command "${command}" failed before its CDP endpoint ${endpoint} became available: ${errorMessage(error)}`
      : `Failed to start CDP launch command "${command}": ${errorMessage(error)}. Check that the application is installed and the command path is correct.`));
  });
  childProcess.once('exit', (code, signal) => {
    if (code === 0 || controller.signal.aborted)
      return;
    controller.abort(new Error(`CDP launch command "${command}" exited ${signal ? `on signal ${signal}` : `with code ${code}`} before its CDP endpoint ${endpoint} became available.`));
  });
  return controller.signal;
}

export class PersistentContextFactory implements BrowserContextFactory {
  readonly ownsBrowser = true;
  readonly appliesStorageState = true;
  private readonly _stableProfileSlot = new ExclusiveSlot();

  constructor(readonly config: FullConfig) {}

  get sessionsUnsupportedReason(): string | undefined {
    if (this.config.browser.userDataDir)
      return 'the configured --user-data-dir profile can back only one running browser at a time. Drop --user-data-dir (extra sessions run in their own disposable profiles) or use --isolated.';
  }

  async createContext(_clientInfo: ClientInfo, abortSignal?: AbortSignal, options?: CreateContextOptions): Promise<ContextHandle> {
    const { storageState, ...contextOptions } = this.config.browser.contextOptions;
    assertStorageStateDoesNotResetUserProfile(this.config, persistentProfileConflictRemedy);
    return withCdpLaunchEnv(this.config, contextOptions, async baseOptions => {
      let claim: SlotClaim | undefined;
      let userDataDir: string | undefined;
      let disposableProfile = false;
      try {
        let suffix = '';
        if (storageState)
          suffix = `-storage-state-${createGuid()}`;
        else if (options?.browserSession)
          suffix = `-session-${createGuid()}`;
        if (!suffix && !this.config.browser.userDataDir) {
          const holder = this._stableProfileSlot.current;
          if (holder?.closing)
            await rejectOnAbort(() => holder.released, abortSignal);
          if (!this._stableProfileSlot.current)
            claim = this._stableProfileSlot.claim();
          else
            suffix = `-concurrent-${createGuid()}`;
        }
        if (this.config.browser.userDataDir) {
          userDataDir = this.config.browser.userDataDir;
        } else {
          const browserToken = this.config.browser.launchOptions.channel ?? this.config.browser.browserName;
          userDataDir = path.join(process.env.PWMCP_PROFILES_DIR_FOR_TEST ?? registryDirectory, `mcp-${browserToken}-${createHash(process.cwd())}${suffix}`);
          await fs.promises.mkdir(userDataDir, { recursive: true });
          disposableProfile = !!suffix;
        }
        const browserContext = await this._launchPersistentContext(userDataDir, baseOptions, abortSignal);
        const result = await this._applyStorageState(browserContext, storageState, userDataDir, disposableProfile);
        if (!claim)
          return result;
        const activeClaim = claim;
        return {
          browserContext: result.browserContext,
          closeStarting: () => { activeClaim.closing = true; },
          close: async () => { try { await result.close(); } finally { activeClaim.release(); } },
        };
      } catch (error) {
        claim?.release();
        if (disposableProfile && userDataDir !== undefined)
          await fs.promises.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    });
  }

  private async _launchPersistentContext(userDataDir: string, launchOptions: Parameters<BrowserType['launchPersistentContext']>[1], abortSignal?: AbortSignal): Promise<BrowserContext> {
    const browserType = playwright[this.config.browser.browserName];
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      abortSignal?.throwIfAborted();
      try {
        return await browserType.launchPersistentContext(userDataDir, launchOptions);
      } catch (error) {
        const message = errorMessage(error);
        if (message.includes("Executable doesn't exist"))
          throw browserNotInstalledError(message);
        if (!message.includes('ProcessSingleton'))
          throw error;
        if (attempt < maxAttempts)
          await sleep(1000, abortSignal);
      }
    }
    throw new Error(`Browser is already in use for ${userDataDir}, use --isolated to run multiple instances of the same browser`);
  }

  private async _applyStorageState(browserContext: BrowserContext, storageState: FullConfig['browser']['contextOptions']['storageState'], userDataDir: string, disposableProfile: boolean): Promise<ContextHandle> {
    const closeContext = async (afterClose?: () => Promise<void>) => {
      await browserContext.close().catch(() => {});
      await afterClose?.();
      if (disposableProfile)
        await fs.promises.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    };
    if (storageState) {
      const inFlight = new Set<Promise<void>>();
      let closed = false;
      try {
        const replaced = await replaceOpenPages(browserContext, inFlight, () => closed);
        await browserContext.setStorageState(storageState);
        await ensureNetworkPolicyRoutes(this.config, browserContext);
        await Promise.all(replaced.map(async ({ page, url }) => {
          if (!url || url === 'about:blank')
            return;
          try {
            await page.goto(url);
          } catch {
            try { await page.goto('about:blank'); } catch { await page.close().catch(() => {}); }
          }
        }));
      } catch (error) {
        closed = true;
        await closeContext(async () => {
          while (inFlight.size)
            await Promise.allSettled(inFlight);
        });
        throw error;
      }
    }
    return { browserContext, close: () => closeContext() };
  }
}

async function replaceOpenPages(browserContext: BrowserContext, inFlight: Set<Promise<void>>, isClosed: () => boolean): Promise<{ page: Page; url: string }[]> {
  const seen = new Set<Page>();
  const arrivals: Page[] = [];
  const onPage = (page: Page) => arrivals.push(page);
  const replaced: { page: Page; url: string }[] = [];
  const deadline = Date.now() + pageReplacementTimeoutMs;
  const { promise: expired, resolve: expire } = Promise.withResolvers<'expired'>();
  const timer = setTimeout(() => expire('expired'), pageReplacementTimeoutMs);
  const timeoutError = () => new Error(`Timed out after ${pageReplacementTimeoutMs}ms replacing the pages open in the browser profile before applying the storage state: new pages kept opening. Close the pages the profile restores or opens on startup, then retry.`);
  browserContext.on('page', onPage);
  try {
    for (;;) {
      const pending = [...new Set([...browserContext.pages(), ...arrivals.splice(0)])].filter(page => !seen.has(page));
      if (!pending.length)
        return replaced;
      if (Date.now() >= deadline)
        throw timeoutError();
      pending.forEach(page => seen.add(page));
      const batch = Promise.all(pending.map(page => {
        const work = (async () => {
          const url = page.url();
          const fresh = await browserContext.newPage();
          seen.add(fresh);
          if (isClosed()) { await fresh.close().catch(() => {}); return; }
          try { await page.close(); } catch (error) { await fresh.close().catch(() => {}); throw error; }
          replaced.push({ page: fresh, url });
        })();
        inFlight.add(work);
        void work.catch(() => {}).finally(() => inFlight.delete(work));
        return work;
      }));
      if (await Promise.race([batch, expired]) === 'expired')
        throw timeoutError();
    }
  } finally {
    clearTimeout(timer);
    browserContext.off('page', onPage);
  }
}

function cdpConnectHeaders(clientInfo: ClientInfo, browserConfig: FullConfig['browser']): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  const userAgent = [clientInfo.name, clientInfo.version].filter(Boolean).join('/');
  if (userAgent)
    headers['User-Agent'] = userAgent;
  Object.assign(headers, browserConfig.cdpHeaders);
  return Object.keys(headers).length ? headers : undefined;
}

const reservedPorts = new Set<number>();

async function reserveFreePort(): Promise<{ port: number; release: () => void }> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.listen(0, () => {
        const { port } = server.address() as net.AddressInfo;
        server.close(() => resolve(port));
      });
      server.on('error', reject);
    });
    if (reservedPorts.has(port))
      continue;
    reservedPorts.add(port);
    return { port, release: () => { reservedPorts.delete(port); } };
  }
}

const traceServers = new WeakMap<FullConfig, Promise<string>>();

async function startTraceServer(config: FullConfig): Promise<string | undefined> {
  if (!config.saveTrace)
    return undefined;
  let started = traceServers.get(config);
  if (!started) {
    started = (async () => {
      const configuredDir = config.browser.launchOptions.tracesDir;
      const tracesDir = configuredDir ? path.resolve(configuredDir) : await outputFile(config, `traces-${Date.now()}-${createShortGuid()}`);
      const server = await startTraceViewerServer({ allowedFileRoots: () => [tracesDir] });
      printToStderr(`\nTrace viewer listening on ${server.urlPrefix('human-readable')}${traceViewerPath(`file?path=${encodeURIComponent(path.join(tracesDir, 'trace.json'))}`, {})}`);
      return tracesDir;
    })();
    traceServers.set(config, started);
    started.catch(() => {
      if (traceServers.get(config) === started)
        traceServers.delete(config);
    });
  }
  return started;
}
