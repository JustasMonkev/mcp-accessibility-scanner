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
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as playwright from 'playwright-core';
import { CDPRelayServer, type ExtensionBrowserOptions } from '@/extension/cdpRelay';
import { ExtensionContextFactory } from '@/extension/extensionContextFactory';
import { ExtensionProtocolV2 } from '@/extension/cdpRelayV2';
import { ExtensionProtocolV3 } from '@/extension/cdpRelayV3';
import { EXTENSION_ID, parseExtensionProtocolVersion, VERSION } from '@/extension/protocol';
import { makeTempDir, startHttpServer } from '@tests/helpers/fixtures';

import type { CDPMessage, Tab } from '@/extension/protocol';

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  const spawnedChild = () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
  return { spawn: vi.fn(spawnedChild) };
});

const clientInfo = { name: 'test-client', version: '1.0.0' };
const makeSignal = () => new AbortController().signal;
const makeTab = (id = 7, url = 'https://example.com', index = 0): Tab => ({ id, index, windowId: 1, url, active: index === 0, pinned: false });
const callsFor = (fn: ReturnType<typeof vi.fn>, method: string) => fn.mock.calls.filter(([m]) => m === method);

async function createRelay(options: ExtensionBrowserOptions = { browserChannel: 'chrome', executablePath: '/tmp/chrome' }) {
  const { server, port, close: closeServer } = await startHttpServer(() => {});
  const relay = new CDPRelayServer(server, options);
  const close = async () => {
    relay.stop();
    await closeServer();
  };
  onTestFinished(close);
  return { server, port, relay, close };
}

async function openSocket(url: string) {
  const ws = new WebSocket(url);
  onTestFinished(() => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
      ws.close();
  });
  await once(ws, 'open');
  return ws;
}

function attemptUpgrade(endpoint: string, headers: Record<string, string>) {
  return new Promise<{ opened: boolean; statusCode?: number }>((resolve, reject) => {
    const ws = new WebSocket(endpoint, { headers });
    ws.once('open', () => { ws.close(); resolve({ opened: true }); });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve({ opened: false, statusCode: res.statusCode });
      ws.terminate();
    });
    ws.once('error', reject);
  });
}

const prefsJson = (record: unknown) => JSON.stringify({ extensions: { settings: { [EXTENSION_ID]: record } } });

function makeRecordingHandler(sendCommand: ConstructorParameters<typeof ExtensionProtocolV2>[0]): { handler: ExtensionProtocolV2; messages: CDPMessage[] } {
  const messages: CDPMessage[] = [];
  const handler = new ExtensionProtocolV2(sendCommand);
  handler.connectOverCDP(message => messages.push(message));
  return { handler, messages };
}

function detachOnFirstTargetInfo(tab: Tab) {
  return (call: number, _tabId: number, drop: () => void) => {
    if (call === 1) {
      drop();
      throw new Error('Detached while handling command.');
    }
    return { targetInfo: { targetId: `target-${tab.id}`, type: 'page', url: tab.url } };
  };
}

function makeDebuggerDriver(opts: {
  onAttach?: (call: number) => Promise<void> | void;
  onDetach?: (call: number) => Promise<void> | void;
  onGetTargetInfo?: (call: number, tabId: number, dropAttached: () => void) => Promise<unknown> | unknown;
  onCreate?: (params: any[]) => unknown;
} = {}) {
  let attached = false;
  let attachCalls = 0;
  let detachCalls = 0;
  let targetInfoCalls = 0;
  const sendCommand = vi.fn(async (method: string, params: any[]) => {
    if (method === 'chrome.tabs.create' && opts.onCreate)
      return opts.onCreate(params);
    if (method === 'chrome.debugger.attach') {
      await opts.onAttach?.(++attachCalls);
      if (attached)
        throw new Error('Another debugger is already attached');
      attached = true;
      return {};
    }
    if (method === 'chrome.debugger.detach') {
      await opts.onDetach?.(++detachCalls);
      if (!attached)
        throw new Error(`Debugger is not attached to the tab with id: ${params[0]?.tabId ?? 7}`);
      attached = false;
      return {};
    }
    if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
      const tabId: number = params[0].tabId;
      if (opts.onGetTargetInfo)
        return await opts.onGetTargetInfo(++targetInfoCalls, tabId, () => { attached = false; });
      return { targetInfo: { targetId: `target-${tabId}`, type: 'page', url: 'https://example.com' } };
    }
    return {};
  });
  return {
    sendCommand,
    setAttached: (value: boolean) => { attached = value; },
    counts: () => ({ attachCalls, detachCalls, targetInfoCalls }),
  };
}

beforeEach(() => {
  vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION', undefined);
  vi.mocked(spawn).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('extension protocol v2', () => {
  it('tracks tabs and routes top-level, child, and browser CDP commands', async () => {
    const tabs = new Map<number, Tab>([[7, makeTab(7)]]);
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create') {
        const tab = makeTab(8, params[0].url, 1);
        tabs.set(8, tab);
        handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
        return tab;
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        return { targetInfo: { targetId: `target-${params[0].tabId}`, type: 'page', url: tabs.get(params[0].tabId)?.url } };
      return {};
    });
    const { handler, messages } = makeRecordingHandler(sendCommand);

    expect(VERSION).toBe(2);
    expect(EXTENSION_ID).toBe('mmlmfjhmonkocbjadbfplnigmagldckm');
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tabs.get(7)]);
    handler.handleExtensionEvent('extension.initialized', []);
    await expect(handler.ready()).resolves.toBeUndefined();

    await expect(handler.handleCDPCommand('Browser.getVersion', undefined, undefined)).resolves.toEqual({
      result: { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'CDP-Bridge-Server/1.0.0' },
    });
    await expect(handler.handleCDPCommand('Browser.setDownloadBehavior', { behavior: 'deny' }, undefined)).resolves.toEqual({ result: {} });
    await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined)).resolves.toEqual({ result: {} });
    expect(sendCommand).toHaveBeenNthCalledWith(1, 'chrome.debugger.attach', [{ tabId: 7 }, '1.3']);
    expect(sendCommand).toHaveBeenNthCalledWith(2, 'chrome.debugger.sendCommand', [{ tabId: 7 }, 'Target.getTargetInfo']);
    expect(messages[0]).toMatchObject({ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1', targetInfo: { targetId: 'target-7', attached: true } } });

    await handler.forwardToExtension('Runtime.evaluate', { expression: '1 + 1' }, 'pw-tab-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: 7, sessionId: undefined }, 'Runtime.evaluate', { expression: '1 + 1' }]);

    await handler.forwardToExtension('Page.enable', undefined, 'pw-tab-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: 7, sessionId: undefined }, 'Page.enable']);

    handler.handleExtensionEvent('chrome.debugger.onEvent', [{ tabId: 7 }, 'Target.attachedToTarget', { sessionId: 'child-1' }]);
    await handler.forwardToExtension('Runtime.enable', {}, 'child-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: 7, sessionId: 'child-1' }, 'Runtime.enable', {}]);

    await expect(handler.handleCDPCommand('Target.createTarget', { url: 'https://example.org' }, undefined)).resolves.toEqual({ result: { targetId: 'target-8' } });
    expect(sendCommand.mock.calls.filter(([method, params]) => method === 'chrome.debugger.attach' && params[0].tabId === 8)).toHaveLength(1);
    await expect(handler.handleCDPCommand('Target.closeTarget', { targetId: 'target-8' }, undefined)).resolves.toEqual({ result: { success: true } });
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.tabs.remove', [8]);

    await handler.forwardToExtension('Storage.getCookies', {}, undefined);
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: 7 }, 'Storage.getCookies', {}]);

    await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined)).resolves.toEqual({ result: {} });
    expect(callsFor(sendCommand, 'chrome.debugger.detach')).toEqual([
      ['chrome.debugger.detach', [{ tabId: 7 }]],
      ['chrome.debugger.detach', [{ tabId: 8 }]],
    ]);
    expect(messages.filter(m => m.method === 'Target.detachedFromTarget')).toHaveLength(2);
  });

  it('rejects initial auto-attach when an existing tab cannot be attached', async () => {
    const handler = new ExtensionProtocolV2(vi.fn(async method => {
      if (method === 'chrome.debugger.attach')
        throw new Error('attach failed');
      return {};
    }));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);
    await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined)).rejects.toThrow('attach failed');
  });

  it('best-effort cleans only this connection’s seed tabs that have not navigated away', async () => {
    const status = fc.constantFrom('seed', 'other relay', 'navigated', 'ordinary');
    await fc.assert(fc.asyncProperty(fc.array(status, { minLength: 1, maxLength: 7 }), fc.boolean(), async (statuses, removeFails) => {
      const connectPage = new URL(`chrome-extension://${EXTENSION_ID}/connect.html`);
      connectPage.searchParams.set('mcpRelayUrl', 'ws://127.0.0.1/current');
      const prefix = connectPage.toString();
      const seed = `${prefix}&client=current`;
      const url = 'https://example.test';
      const removed: number[] = [];
      const handler = new ExtensionProtocolV2(async (method: string, params: any[]) => {
        if (method === 'chrome.tabs.create')
          return { id: 100, url };
        if (method === 'chrome.tabs.remove') {
          removed.push(params[0]);
          if (removeFails)
            throw new Error('tab already closed');
        }
        if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
          const id = params[0].tabId;
          return { targetInfo: { targetId: `target-${id}`, type: 'page', url: statuses[id] === 'seed' ? seed : url } };
        }
        return {};
      }, prefix);
      for (const [id, st] of statuses.entries()) {
        const original = st === 'seed' || st === 'navigated' ? seed : st === 'ordinary' ? url : prefix.replace('current', 'other');
        handler.handleExtensionEvent('chrome.tabs.onCreated', [{ id, url: original }]);
      }
      await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
      await expect(handler.handleCDPCommand('Target.createTarget', { url }, undefined)).resolves.toEqual({ result: { targetId: 'target-100' } });
      expect(removed.sort((a, b) => a - b)).toEqual(statuses.flatMap((state, id) => state === 'seed' ? [id] : []));
    }), { numRuns: 24, examples: [[['seed', 'navigated', 'other relay'], true], [['seed', 'navigated', 'other relay'], false]] });
  });

  it('serializes concurrent auto-attach state changes', async () => {
    const detach = Promise.withResolvers<void>();
    const { sendCommand } = makeDebuggerDriver({ onDetach: () => detach.promise });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);

    const disabling = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
    await vi.waitFor(() => expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(1));
    const enabling = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    let enabled = false;
    void enabling.then(() => enabled = true);
    await Promise.resolve();
    expect(enabled).toBe(false);
    expect(callsFor(sendCommand, 'chrome.debugger.attach')).toHaveLength(1);

    detach.resolve();
    await expect(Promise.all([disabling, enabling])).resolves.toEqual([{ result: {} }, { result: {} }]);
    expect(callsFor(sendCommand, 'chrome.debugger.attach')).toHaveLength(2);
  });

  it('drains successful detaches before a queued enable even if another detach fails', async () => {
    const detach = Promise.withResolvers<void>();
    const attached: number[] = [];
    const handler = new ExtensionProtocolV2(async (method: string, params: any[]) => {
      const { tabId } = params[0];
      if (method === 'chrome.debugger.attach')
        attached.push(tabId);
      if (method === 'chrome.debugger.detach') {
        if (tabId === 7)
          throw new Error('detach failed');
        await detach.promise;
      }
    });
    for (const id of [7, 8])
      handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(id)]);
    const toggle = (autoAttach: boolean) => handler.handleCDPCommand('Target.setAutoAttach', { autoAttach }, undefined);
    await toggle(true);
    const disabling = expect(toggle(false)).rejects.toThrow('detach failed');
    const enabling = toggle(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    detach.resolve();
    await Promise.all([disabling, enabling]);
    expect(attached).toEqual([7, 8, 8]);
  });

  it('handles involuntary detach, forgets detached tabs across toggles, and re-attaches only when announced again', async () => {
    const tab = makeTab(7);
    const { sendCommand, setAttached } = makeDebuggerDriver();
    const { handler, messages } = makeRecordingHandler(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);

    setAttached(false);
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    expect(messages.at(-1)).toMatchObject({ method: 'Target.detachedFromTarget', params: { sessionId: 'pw-tab-1', targetId: 'target-7' } });
    await expect(handler.forwardToExtension('Page.enable', undefined, 'pw-tab-1')).rejects.toThrow('No tab found for sessionId: pw-tab-1');

    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
    sendCommand.mockClear();
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    expect(callsFor(sendCommand, 'chrome.debugger.attach')).toEqual([]);

    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await vi.waitFor(() => expect(messages.at(-1)).toMatchObject({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'pw-tab-2', targetInfo: { targetId: 'target-7', attached: true } },
    }));
    expect(callsFor(sendCommand, 'chrome.debugger.attach')).toEqual([['chrome.debugger.attach', [{ tabId: 7 }, '1.3']]]);
    await handler.forwardToExtension('Page.enable', undefined, 'pw-tab-2');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: 7, sessionId: undefined }, 'Page.enable']);
  });

  it('undoes failed attachments and reports both causes through auto-attach and createTarget', async () => {
    const detail = fc.stringMatching(/^[a-z]{1,12}$/);
    await fc.assert(fc.asyncProperty(fc.boolean(), detail, detail, async (create, first, second) => {
      const { sendCommand } = makeDebuggerDriver({
        onCreate: () => ({ id: 7 }),
        onGetTargetInfo: call => { throw new Error(call === 1 ? `first:${first}` : `second:${second}`); },
      });
      const handler = new ExtensionProtocolV2(sendCommand);
      handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);
      const failure = await (create ? handler.handleCDPCommand('Target.createTarget', { url: 'about:blank' }, undefined)
        : handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined))
          .then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      const error = failure as Error;
      expect(error.message).toContain(`second:${second}`);
      expect(error.message).toContain(`first:${first}`);
      expect(`${error.cause}`).toContain(`second:${second}`);
      expect(`${error.cause}`).not.toContain(`first:${first}`);
      expect(callsFor(sendCommand, 'chrome.debugger.attach')).toHaveLength(2);
      expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(2);
    }), { numRuns: 12, examples: [[false, 'timedout', 'busy'], [true, 'closed', 'gone']] });
  });

  it('consumes a stale detach exactly once, whether it arrives during undo or after retry', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 4 }), async (early, replayCount) => {
      const tab = makeTab(7);
      const undoGate = Promise.withResolvers<void>();
      const { sendCommand, counts } = makeDebuggerDriver({
        onDetach: async call => {
          if (call === 1)
            await undoGate.promise;
        },
        onGetTargetInfo: detachOnFirstTargetInfo(tab),
      });
      const { handler, messages } = makeRecordingHandler(sendCommand);
      handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
      const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
      await vi.waitFor(() => expect(counts().detachCalls).toBe(1));

      const detach = () => handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
      if (early)
        detach();
      undoGate.resolve();
      await expect(autoAttach).resolves.toEqual({ result: {} });
      if (!early)
        detach();
      for (let replay = 0; replay < replayCount; replay++)
        handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
      await vi.waitFor(() => expect(messages).toMatchObject([{ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } }]));

      handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
      expect(messages.at(-1)).toMatchObject({ method: 'Target.detachedFromTarget', params: { sessionId: 'pw-tab-1', targetId: 'target-7' } });
    }), { numRuns: 8, examples: [[true, 1], [false, 1]] });
  });

  it('treats the tab closing during the undo as a cancellation, not a failure', async () => {
    const undoGate = Promise.withResolvers<void>();
    const { sendCommand } = makeDebuggerDriver({
      onDetach: () => undoGate.promise,
      onGetTargetInfo: () => { throw new Error('Target.getTargetInfo timed out'); },
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(1));

    handler.handleExtensionEvent('chrome.tabs.onRemoved', [7, { windowId: 1, isWindowClosing: false }]);
    undoGate.resolve();
    await expect(autoAttach).resolves.toEqual({ result: {} });
    expect(callsFor(sendCommand, 'chrome.debugger.attach')).toHaveLength(1);
  });

  it('never publishes the obsolete generation when an attachment loses its tab before target discovery returns', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 10000 }), fc.boolean(), fc.boolean(), async (id, createTarget, rejects) => {
      const entered = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const tab = makeTab(id);
      let discoveries = 0;
      const send = vi.fn(async (method: string, params: unknown[]) => {
        if (method === 'chrome.tabs.create')
          return tab;
        if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
          const generation = ++discoveries;
          if (generation === 1) {
            entered.resolve();
            await answer.promise;
          }
          return { targetInfo: { targetId: `target-${generation}`, type: 'page' } };
        }
        return {};
      });
      const handler = new ExtensionProtocolV2(send);
      const messages: CDPMessage[] = [];
      handler.connectOverCDP(message => messages.push(message));
      if (!createTarget)
        handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
      const attaching = createTarget ? handler.handleCDPCommand('Target.createTarget', { url: 'about:blank' }, undefined)
        : handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
      await entered.promise;
      handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: id }, 'target_closed']);
      if (rejects)
        answer.reject(new Error('target already closed'));
      else
        answer.resolve();
      await expect(attaching).resolves.toEqual({ result: createTarget ? { targetId: 'target-2' } : {} });
      expect(callsFor(send, 'chrome.debugger.detach')).toEqual([['chrome.debugger.detach', [{ tabId: id }]]]);
      if (!createTarget) {
        expect(messages).toEqual([]);
        handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
        await vi.waitFor(() => expect(messages).toHaveLength(1));
      }
      expect(discoveries).toBe(2);
      expect(callsFor(send, 'chrome.debugger.attach')).toEqual([
        ['chrome.debugger.attach', [{ tabId: id }, '1.3']],
        ['chrome.debugger.attach', [{ tabId: id }, '1.3']],
      ]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ method: 'Target.attachedToTarget', params: { targetInfo: { targetId: 'target-2' } } });
      await handler.forwardToExtension('Page.enable', undefined, messages[0].params.sessionId);
      expect(send).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: id, sessionId: undefined }, 'Page.enable']);
      await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
      await expect(handler.forwardToExtension('Page.enable', undefined, messages[0].params.sessionId)).rejects.toThrow('No tab found');
    }), { numRuns: 24, examples: [[7, false, false], [7, false, true], [8, true, false]] });
  });

  it('retries a cancelled createTarget attachment once and surfaces why the retry failed', async () => {
    const firstTargetInfo = Promise.withResolvers<void>();
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return makeTab(8, params[0].url);
      if (method === 'chrome.debugger.attach' && targetInfoCalls > 0)
        throw new Error('No tab with given id: 8');
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1)
          await firstTargetInfo.promise;
        return { targetInfo: { targetId: 'target-8', type: 'page' } };
      }
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    const created = handler.handleCDPCommand('Target.createTarget', { url: 'https://example.com' }, undefined);
    await vi.waitFor(() => expect(targetInfoCalls).toBe(1));
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 8 }, 'target_closed']);
    firstTargetInfo.resolve();

    await expect(created).rejects.toThrow('No tab with given id: 8');
    expect(callsFor(sendCommand, 'chrome.debugger.attach')).toHaveLength(2);
  });

  it('does not undo a successor when the late target-info reply succeeds or fails', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 5 }), async (rejectReply, replays) => {
      const tab = makeTab(7);
      const firstTargetInfo = Promise.withResolvers<unknown>();
      const { sendCommand, setAttached, counts } = makeDebuggerDriver({
        onGetTargetInfo: call => call === 1 ? firstTargetInfo.promise : { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } },
      });
      const { handler, messages } = makeRecordingHandler(sendCommand);
      handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
      const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
      await vi.waitFor(() => expect(counts().targetInfoCalls).toBe(1));

      setAttached(false);
      handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
      for (let replay = 0; replay < replays; replay++)
        handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
      await vi.waitFor(() => expect(messages).toMatchObject([{ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } }]));

      if (rejectReply)
        firstTargetInfo.reject(new Error('Detached while handling command.'));
      else
        firstTargetInfo.resolve({ targetInfo: { targetId: 'obsolete', type: 'page' } });
      await expect(autoAttach).resolves.toEqual({ result: {} });
      expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(0);
      expect(messages.filter(m => m.method === 'Target.detachedFromTarget')).toHaveLength(0);
      await handler.forwardToExtension('Page.enable', undefined, 'pw-tab-1');
      expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: 7, sessionId: undefined }, 'Page.enable']);
    }), { numRuns: 8, examples: [[true, 1], [false, 2]] });
  });

  it('consumes the owed detach while the retry is still attaching', async () => {
    const tab = makeTab(7);
    const secondAttach = Promise.withResolvers<void>();
    const { sendCommand, counts } = makeDebuggerDriver({
      onAttach: async call => {
        if (call === 2)
          await secondAttach.promise;
      },
      onGetTargetInfo: detachOnFirstTargetInfo(tab),
    });
    const { handler, messages } = makeRecordingHandler(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(counts().attachCalls).toBe(2));

    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    secondAttach.resolve();
    await expect(autoAttach).resolves.toEqual({ result: {} });
    expect(messages).toMatchObject([{ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } }]);
    expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(1);
  });

  it('holds all queued disable operations until even an abandoned undo settles', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.boolean(), async (count, refused) => {
      const firstTargetInfo = Promise.withResolvers<void>();
      const undoGate = Promise.withResolvers<void>();
      let targetInfoCalls = 0;
      const sendCommand = vi.fn(async (method: string, params: any[]) => {
        if (method === 'chrome.debugger.detach') {
          await undoGate.promise;
          if (refused)
            throw new Error('debugger already detached');
          return {};
        }
        if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
          if (++targetInfoCalls === 1)
            await firstTargetInfo.promise;
          return { targetInfo: { targetId: 'target-7', type: 'page', url: 'https://example.com' } };
        }
        return {};
      });
      const handler = new ExtensionProtocolV2(sendCommand);
      handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);
      const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
      await vi.waitFor(() => expect(targetInfoCalls).toBe(1));

      handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
      firstTargetInfo.resolve();
      await expect(autoAttach).resolves.toEqual({ result: {} });

      let disabled = 0;
      const disabling = Promise.all(Array.from({ length: count }, async () => {
        await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
        disabled++;
      }));
      await new Promise(resolve => setImmediate(resolve));
      expect(disabled).toBe(0);
      undoGate.resolve();
      await disabling;
    }), { numRuns: 8, examples: [[1, false], [2, true]] });
  });

  it('holds Target.setAutoAttach(false) until a replacement attachment is torn down', async () => {
    const firstTargetInfo = Promise.withResolvers<never>();
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return makeTab(8, params[0].url);
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        return ++targetInfoCalls === 1 ? await firstTargetInfo.promise : { targetInfo: { targetId: 'target-8', type: 'page' } };
      return {};
    });
    const { handler, messages } = makeRecordingHandler(sendCommand);

    const created = handler.handleCDPCommand('Target.createTarget', { url: 'https://example.com' }, undefined);
    await vi.waitFor(() => expect(targetInfoCalls).toBe(1));
    const disabling = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 8 }, 'target_closed']);
    firstTargetInfo.reject(new Error('Detached while handling command.'));

    await expect(created).resolves.toEqual({ result: { targetId: 'target-8' } });
    await expect(disabling).resolves.toEqual({ result: {} });
    expect(messages).toMatchObject([
      { method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } },
      { method: 'Target.detachedFromTarget', params: { sessionId: 'pw-tab-1' } },
    ]);
  });

  describe('unsupported or already-detached chrome.debugger.detach handling', () => {
    it('emits detachedFromTarget on real onDetach after failed getTargetInfo and stops calling detach once unsupported', async () => {
      const targetInfoCalls = new Map<number, number>();
      const sendCommand = vi.fn(async (method: string, params: any[]) => {
        if (method === 'chrome.debugger.detach')
          throw new Error('Unknown method: chrome.debugger.detach');
        if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
          const tabId: number = params[0].tabId;
          const calls = (targetInfoCalls.get(tabId) ?? 0) + 1;
          targetInfoCalls.set(tabId, calls);
          if (calls === 1)
            throw new Error('Target.getTargetInfo timed out');
          return { targetInfo: { targetId: `target-${tabId}`, type: 'page' } };
        }
        return {};
      });
      const { handler, messages } = makeRecordingHandler(sendCommand);
      handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);

      await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined)).resolves.toEqual({ result: {} });
      expect(messages).toMatchObject([{ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } }]);

      handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
      expect(messages.at(-1)).toMatchObject({ method: 'Target.detachedFromTarget', params: { sessionId: 'pw-tab-1', targetId: 'target-7' } });

      sendCommand.mockClear();
      handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(8, 'https://example.org', 1)]);
      await vi.waitFor(() => expect(targetInfoCalls.get(8)).toBe(1));
      expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(0);
    });

    it.each([
      { label: 'unsupported detach skips subsequent calls', error: 'Unknown method: chrome.debugger.detach', secondCalls: 1 },
      { label: 'already-detached error still cleans local state', error: 'Debugger is not attached to the tab with id: 7', secondCalls: 2 },
    ])('disables auto-attach cleanly when $label', async ({ error, secondCalls }) => {
      const sendCommand = vi.fn(async (method: string, params: any[]) => {
        if (method === 'chrome.debugger.detach')
          throw new Error(error);
        if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
          return { targetInfo: { targetId: 'target-7', type: 'page' } };
        return {};
      });
      const { handler, messages } = makeRecordingHandler(sendCommand);
      handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);

      for (const expectedDetaches of [1, secondCalls]) {
        await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined)).resolves.toEqual({ result: {} });
        await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined)).resolves.toEqual({ result: {} });
        expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(expectedDetaches);
      }
      expect(messages.filter(m => m.method === 'Target.detachedFromTarget')).toHaveLength(2);
    });

    it('stops sending undo detach on abandoned attempts once unsupported', async () => {
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let targetInfoCalls = 0;
      const sendCommand = vi.fn(async (method: string, params: any[]) => {
        if (method === 'chrome.debugger.detach')
          throw new Error('Unknown method: chrome.debugger.detach');
        if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
          await gates[targetInfoCalls++].promise;
          return { targetInfo: { targetId: `target-${params[0].tabId}`, type: 'page' } };
        }
        return {};
      });
      const handler = new ExtensionProtocolV2(sendCommand);

      for (const [idx, tabId] of [7, 8].entries()) {
        handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(tabId)]);
        const attach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
        await vi.waitFor(() => expect(targetInfoCalls).toBe(idx + 1));
        handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId }, 'target_closed']);
        gates[idx].resolve();
        await expect(attach).resolves.toEqual({ result: {} });
        if (idx === 0)
          await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined)).resolves.toEqual({ result: {} });
        expect(callsFor(sendCommand, 'chrome.debugger.detach')).toHaveLength(1);
      }
    });
  });

  it('cleans up closed tabs and child sessions via chrome.debugger.onDetach even without chrome.tabs.onRemoved', async () => {
    const sendCommand = vi.fn(async (method: string, params: any[]) =>
      method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo'
        ? { targetInfo: { targetId: `target-${params[0].tabId}`, type: 'page' } }
        : {});
    const { handler, messages } = makeRecordingHandler(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(7)]);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [makeTab(8, 'https://example.org', 1)]);

    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 8 }, 'target_closed']);
    await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined)).resolves.toEqual({ result: {} });
    expect(sendCommand.mock.calls.filter(([method, params]) => method === 'chrome.debugger.attach' && params[0].tabId === 8)).toHaveLength(0);

    handler.handleExtensionEvent('chrome.debugger.onEvent', [{ tabId: 7 }, 'Target.attachedToTarget', { sessionId: 'child-1' }]);
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    expect(messages.at(-1)).toMatchObject({ method: 'Target.detachedFromTarget', params: { sessionId: 'pw-tab-1', targetId: 'target-7' } });
    await expect(handler.forwardToExtension('Runtime.enable', {}, 'child-1')).rejects.toThrow('No tab found for sessionId: child-1');
  });

  it('keeps the initialized v2 connection usable after a command fails and releases it on client close', async () => {
    const { relay } = await createRelay();
    const extension = await openSocket(relay.extensionEndpoint());
    extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
    await relay.ensureExtensionConnectionForMCPContext({ name: 'test', version: '1' }, makeSignal());
    const client = await openSocket(relay.cdpEndpoint());

    client.send(JSON.stringify({ id: 7, method: 'Target.createTarget', params: { url: 'about:blank' } }));
    const command = JSON.parse((await once(extension, 'message'))[0].toString());
    expect(command.method).toBe('chrome.tabs.create');
    extension.send(JSON.stringify({ id: command.id, error: 'Cannot open tab' }));
    expect(JSON.parse((await once(client, 'message'))[0].toString())).toEqual({ id: 7, error: { message: 'Cannot open tab' } });

    client.send(JSON.stringify({ id: 8, method: 'Browser.getVersion' }));
    expect(JSON.parse((await once(client, 'message'))[0].toString())).toMatchObject({ id: 8, result: { protocolVersion: '1.3' } });
    client.close();
    const [code, reason] = await once(extension, 'close');
    expect([code, reason.toString()]).toEqual([1000, 'Playwright client disconnected']);
  });

  it('accepts a replacement extension connection after disconnect', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async reconnects => {
      vi.mocked(spawn).mockClear();
      const { relay, close } = await createRelay();
      let connection = await openSocket(relay.extensionEndpoint());
      connection.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
      await relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
      for (let i = 0; i < reconnects; i++) {
        connection.close();
        await once(connection, 'close');
        await vi.waitFor(() => expect((relay as any)._extensionConnection).toBeNull());

        const reconnecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
        let reconnected = false;
        void reconnecting.then(() => reconnected = true, () => {});
        expect(spawn).toHaveBeenCalledTimes(i + 1);
        const second = await openSocket(relay.extensionEndpoint());
        await Promise.resolve();
        expect(reconnected).toBe(false);
        second.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
        await expect(reconnecting).resolves.toBeUndefined();
        expect(second.readyState).toBe(WebSocket.OPEN);
        connection = second;
      }
      await close();
    }), { numRuns: 4, examples: [[1]] });
  });

  it('releases the relay HTTP server port on stop, and stop is idempotent', async () => {
    const { server, relay } = await createRelay();
    expect(server.listening).toBe(true);
    relay.stop();
    expect(server.listening).toBe(false);
    expect(() => relay.stop()).not.toThrow();
  });

  it.each(['extension connection', 'CDP attachment'])('stops the relay and retries when %s fails', async phase => {
    onTestFinished(() => { vi.restoreAllMocks(); });
    const ensure = vi.spyOn(CDPRelayServer.prototype, 'ensureExtensionConnectionForMCPContext').mockResolvedValue(undefined);
    if (phase === 'extension connection')
      ensure.mockRejectedValue(new Error('attach failed'));
    const stop = vi.spyOn(CDPRelayServer.prototype, 'stop');
    vi.spyOn(playwright.chromium, 'connectOverCDP').mockRejectedValue(new Error('attach failed'));
    onTestFinished(() => (ensure.mock.instances[0] as CDPRelayServer | undefined)?.stop());

    const factory = new ExtensionContextFactory({ browserChannel: 'chrome', executablePath: '/tmp/chrome' });
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('attach failed');
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow('attach failed');
    expect(stop).toHaveBeenCalledTimes(2);
    expect(ensure.mock.instances[1]).not.toBe(ensure.mock.instances[0]);
  });

  it('bounds token and manual approval and cleans its timer and abort listeners across connection and initialization delays', async () => {
    const phase = fc.constantFrom('no connection', 'no initialization', 'success', 'manual approval', 'approval timeout', 'cancel');
    await fc.assert(fc.asyncProperty(phase, fc.integer({ min: 0, max: 29999 }), async (kind, before) => {
      vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', kind === 'manual approval' || kind === 'approval timeout' ? '' : 'test-token');
      const { relay, close } = await createRelay();
      const controller = new AbortController();
      const addListener = vi.spyOn(controller.signal, 'addEventListener');
      const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
      const relayState = relay as unknown as {
        _connectBrowser: () => Promise<void>;
        _extensionConnected: { resolve(): void };
        _handler: ExtensionProtocolV2;
      };
      vi.spyOn(relayState, '_connectBrowser').mockResolvedValue(undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, controller.signal);
        let settled = false;
        void connecting.then(() => settled = true, () => settled = true);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(before);
        expect(settled).toBe(false);
        if (kind === 'no initialization' || kind === 'success')
          relayState._extensionConnected.resolve();
        if (kind === 'success') {
          relayState._handler.handleExtensionEvent('extension.initialized', []);
          await expect(connecting).resolves.toBeUndefined();
        } else if (kind === 'cancel' || kind === 'manual approval') {
          if (kind === 'manual approval') {
            await vi.advanceTimersByTimeAsync(60_000);
            expect(settled).toBe(false);
          }
          controller.abort(new Error('cancelled'));
          await expect(connecting).rejects.toThrow('cancelled');
        } else {
          const total = kind === 'approval timeout' ? 300_000 : 30_000;
          await vi.advanceTimersByTimeAsync(total - 1 - before);
          expect(settled).toBe(false);
          const failure = expect(connecting).rejects.toThrow(kind === 'approval timeout' ? 'not approved within 5 minutes' : 'did not connect within 30s');
          await vi.advanceTimersByTimeAsync(1);
          await failure;
        }
        expect(vi.getTimerCount()).toBe(0);
        expect(addListener).toHaveBeenCalledTimes(2);
        expect(removeListener.mock.calls).toEqual(addListener.mock.calls.map(([type, listener]) => [type, listener]));
      } finally {
        vi.useRealTimers();
        await close();
        vi.restoreAllMocks();
      }
    }), {
      numRuns: 8,
      examples: [['no connection', 0], ['no initialization', 29999], ['success', 29999], ['manual approval', 0], ['approval timeout', 29999], ['cancel', 29999]],
    });
  });

  it.each([undefined, false])('waits for extension approval and forwards token with tabGroup=%s', async tabGroup => {
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', 'test-token');
    const { relay } = await createRelay({ browserChannel: 'chrome', executablePath: '/tmp/chrome', tabGroup });
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled'));
    await expect(relay.ensureExtensionConnectionForMCPContext(clientInfo, aborted.signal)).rejects.toThrow('cancelled');
    expect(spawn).not.toHaveBeenCalled();

    const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
    let settled = false;
    void connecting.then(() => settled = true, () => settled = true);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);

    const args = vi.mocked(spawn).mock.calls[0][1] as string[];
    const params = new URL(args.at(-1)!).searchParams;
    expect(params.get('token')).toBe('test-token');
    expect(params.get('tabGroup')).toBe(tabGroup === false ? 'false' : null);
    expect(params.get('protocolVersion')).toBe(VERSION.toString());
    expect(JSON.parse(params.get('client')!)).toEqual(clientInfo);
    expect(params.get('mcpRelayUrl')).toBe(relay.extensionEndpoint());
    const cdpToken = new URL(relay.cdpEndpoint()).searchParams.get('token');
    expect(cdpToken).toBeTruthy();
    expect(args.join(' ')).not.toContain(cdpToken!);
    expect(relay.extensionEndpoint()).not.toContain(cdpToken!);

    const extension = await openSocket(relay.extensionEndpoint());
    extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
    await expect(connecting).resolves.toBeUndefined();
  });

  it('reports immediate extension close reason and truncates long close reasons for CDP clients', async () => {
    const { relay } = await createRelay();
    const first = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
    const firstFailure = expect(first).rejects.toThrow('Extension disconnected before initialization: User closed the connect page');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const rejected = await openSocket(relay.extensionEndpoint());
    rejected.close(1000, 'User closed the connect page');
    await firstFailure;

    // A close reason > 123 bytes after the "Extension disconnected: " prefix is safely truncated.
    const second = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    const extension = await openSocket(relay.extensionEndpoint());
    extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
    await second;
    const client = await openSocket(relay.cdpEndpoint());
    const clientClosed = once(client, 'close');
    extension.close(1000, 'é'.repeat(60));
    const [code, reason] = await clientClosed as [number, Buffer];
    expect(code).toBe(1000);
    expect(reason.byteLength).toBeLessThanOrEqual(123);
    expect(reason.toString()).toMatch(/^Extension disconnected: é+$/);
  });

  it.each([
    ['a missing browser executable', (child: EventEmitter) => child.emit('error', Object.assign(new Error('spawn /missing/chrome ENOENT'), { code: 'ENOENT' })), /Failed to launch the browser for the Playwright extension \(\/missing\/chrome\): spawn \/missing\/chrome ENOENT/],
    ['a browser that exits unsuccessfully', (child: EventEmitter) => { child.emit('spawn'); child.emit('exit', 1, null); }, /exited with code 1 before the extension connected/],
  ])('fails the attach instead of the server for %s', async (_label, fail, message) => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockImplementationOnce((() => {
      process.nextTick(() => fail(child));
      return child;
    }) as any);
    const factory = new ExtensionContextFactory({ browserChannel: 'chrome', executablePath: '/missing/chrome' });
    await expect(factory.createContext(clientInfo, makeSignal())).rejects.toThrow(message);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(() => child.emit('error', new Error('late failure'))).not.toThrow();
  });

  it.each([
    { label: 'tabGroup=false', options: { tabGroup: false }, expected: { tabGroup: 'false', closeTabsOnDisconnect: null } },
    { label: 'closeTabsOnDisconnect=undefined', options: { closeTabsOnDisconnect: undefined }, expected: { closeTabsOnDisconnect: null } },
    { label: 'closeTabsOnDisconnect=false', options: { closeTabsOnDisconnect: false }, expected: { closeTabsOnDisconnect: null } },
    { label: 'closeTabsOnDisconnect=true', options: { closeTabsOnDisconnect: true }, expected: { closeTabsOnDisconnect: 'true' } },
    { label: 'protocolVersion=3', options: { protocolVersion: 3 as const }, expected: { protocolVersion: '3' } },
  ])('forwards ExtensionContextFactory option $label to connect URL', async ({ options, expected }) => {
    const controller = new AbortController();
    const factory = new ExtensionContextFactory({ browserChannel: 'chrome', executablePath: '/tmp/chrome', ...options });
    const failure = expect(factory.createContext(clientInfo, controller.signal)).rejects.toThrow('cancelled');
    try {
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      const params = new URL((vi.mocked(spawn).mock.calls[0][1] as string[]).at(-1)!).searchParams;
      for (const [key, value] of Object.entries(expected))
        expect(params.get(key)).toBe(value);
    } finally {
      controller.abort(new Error('cancelled'));
      await failure;
    }
  });

  it.each([undefined, 'test-token'])('requires a separate CDP token with extension token %s', async extensionToken => {
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', extensionToken);
    const { relay } = await createRelay();
    const cdpEndpoint = relay.cdpEndpoint();
    const cdpPath = cdpEndpoint.slice(0, cdpEndpoint.indexOf('?token='));
    const cdpToken = new URL(cdpEndpoint).searchParams.get('token')!;

    expect(cdpToken).toBeTruthy();
    expect(cdpToken).not.toBe(extensionToken);
    expect(relay.cdpEndpoint()).toBe(cdpEndpoint);
    for (const bad of [cdpPath, `${cdpPath}?token=wrong`, `${cdpPath}?token=${'0'.repeat(cdpToken.length)}`, ...(extensionToken ? [`${cdpPath}?token=${extensionToken}`] : [])])
      expect(await attemptUpgrade(bad, {})).toEqual({ opened: false, statusCode: 401 });
    const authorized = await openSocket(cdpEndpoint);
    authorized.close();
    await once(authorized, 'close');
  });

  describe('profile discovery and selection', () => {
    async function launchAndCancel(relay: CDPRelayServer) {
      const controller = new AbortController();
      const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, controller.signal);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      controller.abort(new Error('done asserting'));
      await expect(connecting).rejects.toThrow('done asserting');
      return vi.mocked(spawn).mock.calls[0][1];
    }

    it('selects a last-used profile only when its packed or unpacked registration is still enabled and installed', async () => {
      const userDataDir = await makeTempDir('mcp-extension-catalog-');
      const profile = path.join(userDataDir, 'Profile 2');
      const packed = path.join(profile, 'Extensions', EXTENSION_ID);
      const unpacked = path.join(userDataDir, 'unpacked');
      await fs.mkdir(profile);
      await fs.mkdir(unpacked);
      await fs.mkdir(path.join(userDataDir, 'Default', 'Extensions', EXTENSION_ID), { recursive: true });
      await fs.writeFile(path.join(userDataDir, 'Default', 'Preferences'), prefsJson({ state: 1 }));
      await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 2' } }));
      const { relay } = await createRelay({ browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });

      const state = fc.constantFrom(undefined, 0, 1, 2);
      await fc.assert(fc.asyncProperty(state, state, fc.boolean(), fc.boolean(), async (pref, secure, directory, manifest) => {
        await (directory ? fs.mkdir(packed, { recursive: true }) : fs.rm(packed, { recursive: true, force: true }));
        await (manifest ? fs.writeFile(path.join(unpacked, 'manifest.json'), '{}') : fs.rm(path.join(unpacked, 'manifest.json'), { force: true }));
        await fs.writeFile(path.join(profile, 'Preferences'), prefsJson({ state: pref, path: unpacked }));
        await fs.writeFile(path.join(profile, 'Secure Preferences'), prefsJson({ state: secure }));
        vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('launch intercepted'); });
        await expect(relay.ensureExtensionConnectionForMCPContext({}, makeSignal())).rejects.toThrow('launch intercepted');
        const states = [pref, secure];
        const eligible = states.every(value => value === undefined || value === 1) && (manifest || directory && states.includes(1));
        expect(vi.mocked(spawn).mock.lastCall?.[1]).toContain(`--profile-directory=${eligible ? 'Profile 2' : 'Default'}`);
      }), { numRuns: 24, examples: [[1, 0, true, true], [undefined, undefined, true, false], [undefined, undefined, false, true]] });
    });

    it.each([
      { label: 'installed in requested profile', installInProfile1: true },
      { label: 'custom executable skips installed check', installInProfile1: false },
    ])('launches explicitly requested profile ($label)', async ({ installInProfile1 }) => {
      const userDataDir = await makeTempDir('mcp-extension-profile-');
      await fs.mkdir(path.join(userDataDir, 'Default', 'Extensions', EXTENSION_ID), { recursive: true });
      await fs.mkdir(path.join(userDataDir, 'Profile 1', ...(installInProfile1 ? ['Extensions', EXTENSION_ID] : [])), { recursive: true });
      if (installInProfile1) {
        await fs.writeFile(path.join(userDataDir, 'Profile 1', 'Preferences'), prefsJson({ state: 1 }));
        await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' } }));
      }
      const { relay } = await createRelay({ browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome', profileDirName: 'Profile 1' });
      const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      expect(vi.mocked(spawn).mock.calls[0][1]).toContain('--profile-directory=Profile 1');
      expect(vi.mocked(spawn).mock.calls[0][1]).not.toContain('--profile-directory=Default');

      const extension = await openSocket(relay.extensionEndpoint());
      extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
      await expect(connecting).resolves.toBeUndefined();
    });

    const packedOrphanPreferences: [string, string][] = [
      ['a disabled registration', prefsJson({ state: 0 })],
      ['an empty settings record', prefsJson({})],
      ['a null settings record', prefsJson(null)],
      ['malformed preferences', '{'],
    ];

    it.each(packedOrphanPreferences)('skips a packed extension directory with %s in the last-used profile', async (_label, content) => {
      const userDataDir = await makeTempDir('mcp-extension-profile-');
      const lastUsed = path.join(userDataDir, 'Default');
      const valid = path.join(userDataDir, 'Profile 1');
      await fs.mkdir(path.join(lastUsed, 'Extensions', EXTENSION_ID), { recursive: true });
      await fs.mkdir(path.join(valid, 'Extensions', EXTENSION_ID), { recursive: true });
      await fs.writeFile(path.join(lastUsed, 'Preferences'), content);
      await fs.writeFile(path.join(valid, 'Preferences'), prefsJson({ state: 1 }));
      await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' } }));
      const { relay } = await createRelay({ browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });

      const args = await launchAndCancel(relay);
      expect(args).toContain('--profile-directory=Profile 1');
      expect(args).not.toContain('--profile-directory=Default');
    });

    it.each<[string, Record<string, string>]>([
      ...packedOrphanPreferences.map(([label, content]): [string, Record<string, string>] => [label, { Preferences: content }]),
      ['Preferences disabled while Secure Preferences enabled', { 'Preferences': prefsJson({ state: 0 }), 'Secure Preferences': prefsJson({ state: 1 }) }],
      ['Secure Preferences disabled while Preferences enabled', { 'Secure Preferences': prefsJson({ state: 0 }), 'Preferences': prefsJson({ state: 1 }) }],
    ])('rejects an explicitly selected packed extension with %s', async (_label, files) => {
      const userDataDir = await makeTempDir('mcp-extension-profile-');
      const profileDir = path.join(userDataDir, 'Profile 1');
      await fs.mkdir(path.join(profileDir, 'Extensions', EXTENSION_ID), { recursive: true });
      for (const [name, content] of Object.entries(files))
        await fs.writeFile(path.join(profileDir, name), content);
      const { relay } = await createRelay({ browserChannel: 'chromium', userDataDir, profileDirName: 'Profile 1' });
      const controller = new AbortController();
      try {
        const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, controller.signal);
        let settled = false;
        void connecting.then(() => settled = true, () => settled = true);
        await expect.poll(() => settled, { timeout: 1000 }).toBe(true);
        await expect(connecting).rejects.toThrow('Playwright Extension is not installed in profile "Profile 1"');
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        controller.abort(new Error('test cleanup'));
      }
    });

    const uninstallRecords: [string, (userDataDir: string) => Promise<unknown>][] = [
      ['a stale record pointing at a deleted unpacked directory', async d => ({ path: path.join(d, 'gone'), state: 1 })],
      ['a relative store path without Extensions directory', async () => ({ path: 'mfjhbgfplnigmagldckm/1.0.0_0', state: 1 })],
      ['an unpacked directory without manifest.json', async d => ({ path: await fs.mkdtemp(path.join(d, 'unpacked-')), state: 1 })],
      ['a disabled unpacked extension', async d => {
        const ext = await fs.mkdtemp(path.join(d, 'unpacked-'));
        await fs.writeFile(path.join(ext, 'manifest.json'), '{}');
        return { path: ext, state: 0 };
      }],
    ];

    it.each(uninstallRecords)('does not launch a profile with only %s left from an uninstall', async (_label, makeRecord) => {
      const userDataDir = await makeTempDir('mcp-extension-profile-');
      await fs.mkdir(path.join(userDataDir, 'Default'));
      await fs.writeFile(path.join(userDataDir, 'Default', 'Preferences'), prefsJson(await makeRecord(userDataDir)));
      const { relay } = await createRelay({ browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });
      const args = await launchAndCancel(relay);
      expect(args.some(arg => /^--profile-directory=/.test(arg))).toBe(false);
    });

    it('does not launch Chrome when cancelled during profile discovery', async () => {
      const scan = Promise.withResolvers<void>();
      const readdir = vi.spyOn(fs, 'readdir').mockImplementationOnce(async () => { await scan.promise; return []; });
      onTestFinished(() => readdir.mockRestore());
      const { relay } = await createRelay({ browserChannel: 'chrome', userDataDir: '/tmp/profile', executablePath: '/tmp/chrome' });
      const launch = vi.spyOn(relay as unknown as { _connectBrowser(): Promise<void> }, '_connectBrowser');
      const controller = new AbortController();
      const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, controller.signal);
      await vi.waitFor(() => expect(readdir).toHaveBeenCalled());
      controller.abort(new Error('cancelled during profile discovery'));

      await expect(connecting).rejects.toThrow('cancelled during profile discovery');
      expect(spawn).not.toHaveBeenCalled();
      scan.resolve();
      await expect(launch.mock.results[0].value).rejects.toThrow('cancelled during profile discovery');
      expect(spawn).not.toHaveBeenCalled();
    });
  });
});

describe('cdp relay upgrade hardening', () => {
  it.each([
    { label: 'rejects non-loopback Host', headers: (port: number) => ({ host: `evil.example:${port}` }), expected: { opened: false, statusCode: 403 } },
    { label: 'rejects LAN IP Host', headers: (port: number) => ({ host: `192.168.1.10:${port}` }), expected: { opened: false, statusCode: 403 } },
    { label: 'rejects web-page Origin', headers: (port: number) => ({ host: `127.0.0.1:${port}`, origin: 'https://evil.example' }), expected: { opened: false, statusCode: 403 } },
    { label: 'rejects malformed Origin', headers: () => ({ origin: 'not a URL' }), expected: { opened: false, statusCode: 400 } },
    { label: 'accepts chrome-extension Origin', headers: () => ({ origin: `chrome-extension://${EXTENSION_ID}` }), expected: { opened: true } },
  ])('$label', async ({ headers, expected }) => {
    const { relay, port } = await createRelay();
    expect(await attemptUpgrade(relay.extensionEndpoint(), headers(port))).toEqual(expected);
  });
});

describe('extension protocol v3', () => {
  it('validates supported protocol versions and treats blank env values as unset', () => {
    for (const [input, expected] of [[undefined, undefined], ['', undefined], ['   ', undefined], ['2', 2], [' 3 ', 3]] as const)
      expect(parseExtensionProtocolVersion(input)).toBe(expected);
    for (const invalid of ['0', '1', '02', '03', '4', '2.5', '3abc', 'v3', '-1'])
      expect(() => parseExtensionProtocolVersion(invalid)).toThrow(/Invalid PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION.*supported versions are 2 and 3/);
  });

  it('probes Browser.getVersion for readiness and passes flat-session CDP messages through verbatim', async () => {
    const sentToExtension: CDPMessage[] = [];
    const sentToPlaywright: CDPMessage[] = [];
    const handler = new ExtensionProtocolV3(m => sentToExtension.push(m));
    handler.connectOverCDP(m => sentToPlaywright.push(m));

    handler.onExtensionConnect();
    handler.onExtensionConnect();
    expect(sentToExtension).toEqual([{ id: expect.any(Number), method: 'Browser.getVersion' }]);

    handler.handleExtensionMessage({ id: sentToExtension[0].id!, result: { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'CDP-Bridge-Server/1.0.0' } });
    await expect(handler.ready()).resolves.toBeUndefined();
    expect(sentToPlaywright).toEqual([]);

    const toExt: CDPMessage[] = [
      { id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } },
      { id: 2, sessionId: 'pw-tab-1', method: 'Runtime.evaluate', params: { expression: '1 + 1' } },
    ];
    for (const msg of toExt)
      handler.handlePlaywrightMessage(msg);
    expect(sentToExtension.slice(1)).toEqual(toExt);

    const toPw: CDPMessage[] = [
      { method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1', targetInfo: { targetId: 'target-7', type: 'page', attached: true, tabId: 7 } } },
      { id: 2, sessionId: 'pw-tab-1', error: { code: -32000, message: 'Cannot find context' } },
    ];
    for (const msg of toPw)
      handler.handleExtensionMessage(msg);
    expect(sentToPlaywright).toEqual(toPw);
  });

  it.each(['success', 'failure'])('settles the readiness probe once after %s, even on reconnect', async outcome => {
    const send = vi.fn<(message: CDPMessage) => void>();
    const handler = new ExtensionProtocolV3(send);
    handler.onExtensionConnect();
    const id = send.mock.calls[0][0].id;
    handler.handleExtensionMessage(outcome === 'success' ? { id, result: {} } : { id, error: { message: 'probe failed' } });
    handler.onExtensionDisconnect('late disconnect');
    handler.onExtensionConnect();
    expect(send).toHaveBeenCalledOnce();
    if (outcome === 'success')
      await expect(handler.ready()).resolves.toBeUndefined();
    else
      await expect(handler.ready()).rejects.toThrow('probe failed');
  });

  it('rejects readiness on probe error, early disconnect, or send failure, and reports send errors to Playwright', async () => {
    const sent: CDPMessage[] = [];
    const errorHandler = new ExtensionProtocolV3(m => sent.push(m));
    errorHandler.onExtensionConnect();
    errorHandler.handleExtensionMessage({ id: sent[0].id, error: { message: 'Session init failed' } });
    await expect(errorHandler.ready()).rejects.toThrow('Session init failed');

    const disconnectHandler = new ExtensionProtocolV3(() => {});
    disconnectHandler.onExtensionConnect();
    disconnectHandler.onExtensionDisconnect('User closed the connect page');
    await expect(disconnectHandler.ready()).rejects.toThrow('Extension disconnected before initialization: User closed the connect page');

    const failedConnect = new ExtensionProtocolV3(() => { throw new Error('Unexpected WebSocket state: 3'); });
    failedConnect.onExtensionConnect();
    await expect(failedConnect.ready()).rejects.toThrow('Unexpected WebSocket state: 3');

    const sendErrors: CDPMessage[] = [];
    const disconnectedSend = new ExtensionProtocolV3(() => { throw new Error('Extension not connected'); });
    disconnectedSend.connectOverCDP(m => sendErrors.push(m));
    disconnectedSend.handlePlaywrightMessage({ id: 9, sessionId: 'pw-tab-1', method: 'Page.enable' });
    expect(sendErrors).toEqual([{ id: 9, sessionId: 'pw-tab-1', error: { message: 'Extension not connected' } }]);
  });

  it('bridges flat-session CDP commands, errors, and events over WebSockets when protocolVersion=3 is configured', async () => {
    const { relay } = await createRelay({ browserChannel: 'chrome', executablePath: '/tmp/chrome', protocolVersion: 3 });
    const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(new URL((vi.mocked(spawn).mock.calls[0][1] as string[]).at(-1)!).searchParams.get('protocolVersion')).toBe('3');

    const extension = new WebSocket(relay.extensionEndpoint());
    onTestFinished(() => extension.close());
    const receivedByExtension: CDPMessage[] = [];
    extension.on('message', data => {
      const msg: CDPMessage = JSON.parse(data.toString());
      receivedByExtension.push(msg);
      if (msg.method === 'Browser.getVersion') {
        extension.send(JSON.stringify({ id: msg.id, result: { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'CDP-Bridge-Server/1.0.0' } }));
      } else if (msg.method === 'Target.setAutoAttach') {
        extension.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1', targetInfo: { targetId: 'target-7', type: 'page', attached: true, tabId: 7 }, waitingForDebugger: false } }));
        extension.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Runtime.evaluate') {
        extension.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, error: { code: -32000, message: 'Execution context was destroyed' } }));
      }
    });

    await expect(connecting).resolves.toBeUndefined();
    expect(receivedByExtension).toEqual([{ id: expect.any(Number), method: 'Browser.getVersion' }]);

    const client = await openSocket(relay.cdpEndpoint());
    const receivedByClient: CDPMessage[] = [];
    client.on('message', data => receivedByClient.push(JSON.parse(data.toString())));
    client.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
    client.send(JSON.stringify({ id: 2, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true } }));
    client.send(JSON.stringify({ id: 3, sessionId: 'pw-tab-1', method: 'Runtime.evaluate', params: { expression: '1 + 1' } }));

    await vi.waitFor(() => expect(receivedByClient).toHaveLength(4));
    expect(receivedByClient).toEqual([
      { id: 1, result: { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'CDP-Bridge-Server/1.0.0' } },
      { method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1', targetInfo: { targetId: 'target-7', type: 'page', attached: true, tabId: 7 }, waitingForDebugger: false } },
      { id: 2, result: {} },
      { id: 3, sessionId: 'pw-tab-1', error: { code: -32000, message: 'Execution context was destroyed' } },
    ]);
    expect(receivedByExtension.slice(1).map(m => m.method)).toEqual(['Browser.getVersion', 'Target.setAutoAttach', 'Runtime.evaluate']);
  });

  it('selects protocol v3 via env and includes the version-mismatch hint on connect timeout', async () => {
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION', '3');
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', 'test-token');
    const { relay } = await createRelay();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const connecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
    const failure = expect(connecting).rejects.toThrow('If the connect page reports a protocol version mismatch, update the Playwright Extension or unset PLAYWRIGHT_MCP_EXTENSION_PROTOCOL_VERSION.');
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    expect(new URL((vi.mocked(spawn).mock.calls[0][1] as string[]).at(-1)!).searchParams.get('protocolVersion')).toBe('3');
  });

  it('reports immediate close reasons, closes on malformed JSON, and reconnects in v3 mode', async () => {
    const { relay } = await createRelay({ browserChannel: 'chrome', executablePath: '/tmp/chrome', protocolVersion: 3 });

    const firstFailure = expect(relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal()))
        .rejects.toThrow('Extension disconnected before initialization: User closed the connect page');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const rejected = await openSocket(relay.extensionEndpoint());
    rejected.close(1000, 'User closed the connect page');
    await firstFailure;
    await vi.waitFor(() => expect((relay as any)._extensionConnection).toBeNull());

    for (const badPayload of ['{not-json', '[]']) {
      const badFailure = expect(relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal()))
          .rejects.toThrow('Extension disconnected before initialization');
      const malformed = await openSocket(relay.extensionEndpoint());
      malformed.send(badPayload);
      await once(malformed, 'close');
      await badFailure;
      await vi.waitFor(() => expect((relay as any)._extensionConnection).toBeNull());
    }

    const thirdAttempt = relay.ensureExtensionConnectionForMCPContext(clientInfo, makeSignal());
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(4));
    const connected = new WebSocket(relay.extensionEndpoint());
    onTestFinished(() => connected.close());
    connected.on('message', data => {
      const message: CDPMessage = JSON.parse(data.toString());
      if (message.method === 'Browser.getVersion')
        connected.send(JSON.stringify({ id: message.id, result: { protocolVersion: '1.3' } }));
    });
    await expect(thirdAttempt).resolves.toBeUndefined();
  });
});
