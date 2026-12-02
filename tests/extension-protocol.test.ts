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
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as playwright from 'playwright';
import { CDPRelayServer } from '../src/extension/cdpRelay.js';
import { ExtensionContextFactory } from '../src/extension/extensionContextFactory.js';
import { ExtensionProtocolV2 } from '../src/extension/cdpRelayV2.js';
import { EXTENSION_ID, VERSION } from '../src/extension/protocol.js';

import type { CDPMessage } from '../src/extension/browserModel.js';
import type { Tab } from '../src/extension/protocol.js';

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  // A launched browser reports a successful spawn on the next tick.
  const spawnedChild = () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit('spawn'));
    return child;
  };
  return { spawn: vi.fn(spawnedChild) };
});

describe('extension protocol v2', () => {
  it('tracks tabs and routes top-level, child, and browser CDP commands', async () => {
    const tabs = new Map<number, Tab>([
      [7, { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false }],
    ]);
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create') {
        const tab = { id: 8, index: 1, windowId: 1, url: params[0].url, active: true, pinned: false };
        tabs.set(8, tab);
        handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
        return tab;
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        return { targetInfo: { targetId: `target-${params[0].tabId}`, type: 'page', url: tabs.get(params[0].tabId)?.url } };
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));

    expect(VERSION).toBe(2);
    expect(EXTENSION_ID).toBe('mmlmfjhmonkocbjadbfplnigmagldckm');
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tabs.get(7)]);
    handler.handleExtensionEvent('extension.initialized', []);
    await expect(handler.ready()).resolves.toBeUndefined();

    await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined))
        .resolves.toEqual({ result: {} });
    expect(sendCommand).toHaveBeenNthCalledWith(1, 'chrome.debugger.attach', [{ tabId: 7 }, '1.3']);
    expect(sendCommand).toHaveBeenNthCalledWith(2, 'chrome.debugger.sendCommand', [{ tabId: 7 }, 'Target.getTargetInfo']);
    expect(messages[0]).toMatchObject({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'pw-tab-1', targetInfo: { targetId: 'target-7', attached: true } },
    });

    await handler.forwardToExtension('Runtime.evaluate', { expression: '1 + 1' }, 'pw-tab-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7, sessionId: undefined },
      'Runtime.evaluate',
      { expression: '1 + 1' },
    ]);

    await handler.forwardToExtension('Page.enable', undefined, 'pw-tab-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7, sessionId: undefined },
      'Page.enable',
    ]);

    handler.handleExtensionEvent('chrome.debugger.onEvent', [
      { tabId: 7 },
      'Target.attachedToTarget',
      { sessionId: 'child-1' },
    ]);
    await handler.forwardToExtension('Runtime.enable', {}, 'child-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7, sessionId: 'child-1' },
      'Runtime.enable',
      {},
    ]);

    await expect(handler.handleCDPCommand('Target.createTarget', { url: 'https://example.org' }, undefined))
        .resolves.toEqual({ result: { targetId: 'target-8' } });
    expect(sendCommand.mock.calls.filter(([method, params]) => method === 'chrome.debugger.attach' && params[0].tabId === 8)).toHaveLength(1);
    await expect(handler.handleCDPCommand('Target.closeTarget', { targetId: 'target-8' }, undefined))
        .resolves.toEqual({ result: { success: true } });
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.tabs.remove', [8]);

    await handler.forwardToExtension('Storage.getCookies', {}, undefined);
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7 },
      'Storage.getCookies',
      {},
    ]);

    await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined))
        .resolves.toEqual({ result: {} });
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.detach')).toEqual([
      ['chrome.debugger.detach', [{ tabId: 7 }]],
      ['chrome.debugger.detach', [{ tabId: 8 }]],
    ]);
    expect(messages.filter(message => message.method === 'Target.detachedFromTarget')).toHaveLength(2);
  });

  it('rejects initial auto-attach when an existing tab cannot be attached', async () => {
    const sendCommand = vi.fn(async (method: string) => {
      if (method === 'chrome.debugger.attach')
        throw new Error('attach failed');
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [
      { id: 7, index: 0, windowId: 1, active: true, pinned: false },
    ]);

    await expect(handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined))
        .rejects.toThrow('attach failed');
  });

  it('best-effort removes only this relay\'s seed while it is still on the connect page', async () => {
    const connectPage = new URL(`chrome-extension://${EXTENSION_ID}/connect.html`);
    connectPage.searchParams.set('mcpRelayUrl', 'ws://127.0.0.1/current');
    const connectPagePrefix = connectPage.toString();
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return { id: 8, url: params[0].url };
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        const tabId = params[0].tabId;
        const url = tabId === 7 ? `${connectPagePrefix}&client=current` : tabId === 10 ? 'https://example.com' : undefined;
        return { targetInfo: { targetId: `target-${tabId}`, type: 'page', url } };
      }
      if (method === 'chrome.tabs.remove')
        throw new Error('tab already closed');
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand, connectPagePrefix);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [
      { id: 7, url: `${connectPagePrefix}&client=current` },
      { id: 9, url: `chrome-extension://${EXTENSION_ID}/connect.html?mcpRelayUrl=ws%3A%2F%2F127.0.0.1%2Fother` },
      { id: 10, url: `${connectPagePrefix}&client=current` },
    ]);

    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await expect(handler.handleCDPCommand('Target.createTarget', {}, undefined))
        .resolves.toEqual({ result: { targetId: 'target-8' } });

    expect(sendCommand).toHaveBeenCalledWith('chrome.tabs.remove', [7]);
    expect(sendCommand).not.toHaveBeenCalledWith('chrome.tabs.remove', [9]);
    expect(sendCommand).not.toHaveBeenCalledWith('chrome.tabs.remove', [10]);
  });

  it('cleans only this connection’s seed tabs that have not navigated away', async () => {
    const status = fc.constantFrom('seed', 'other relay', 'navigated', 'ordinary');
    await fc.assert(fc.asyncProperty(fc.array(status, { minLength: 1, maxLength: 7 }), async statuses => {
      const connectPage = new URL(`chrome-extension://${EXTENSION_ID}/connect.html`);
      connectPage.searchParams.set('mcpRelayUrl', 'ws://127.0.0.1/current');
      const prefix = connectPage.toString();
      const seed = `${prefix}&client=current`;
      const url = 'https://example.test';
      const removed: number[] = [];
      const handler = new ExtensionProtocolV2(async (method: string, params) => {
        if (method === 'chrome.tabs.create')
          return { id: 100, url };
        if (method === 'chrome.tabs.remove')
          removed.push(params[0]);
        if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
          const id = params[0].tabId;
          return { targetInfo: { targetId: `target-${id}`, type: 'page', url: statuses[id] === 'seed' ? seed : url } };
        }
        return {};
      }, prefix);
      for (const [id, status] of statuses.entries()) {
        const original = status === 'seed' || status === 'navigated' ? seed : status === 'ordinary' ? url : prefix.replace('current', 'other');
        handler.handleExtensionEvent('chrome.tabs.onCreated', [{ id, url: original }]);
      }
      await handler.handleCDPCommand('Target.createTarget', { url }, undefined);
      expect(removed.sort()).toEqual(statuses.flatMap((state, id) => state === 'seed' ? [id] : []));
    }), { numRuns: 24, examples: [[['seed', 'navigated', 'other relay']]] });
  });

  it('serializes concurrent auto-attach state changes', async () => {
    let resolveDetach!: () => void;
    const detach = new Promise<void>(resolve => resolveDetach = resolve);
    const sendCommand = vi.fn(async (method: string) => {
      if (method === 'chrome.debugger.sendCommand')
        return { targetInfo: { targetId: 'target-7', type: 'page' } };
      if (method === 'chrome.debugger.detach')
        await detach;
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [
      { id: 7, index: 0, windowId: 1, active: true, pinned: false },
    ]);
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);

    const disabling = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
    await vi.waitFor(() => expect(sendCommand.mock.calls.some(([method]) => method === 'chrome.debugger.detach')).toBe(true));
    const enabling = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    let enabled = false;
    void enabling.then(() => enabled = true);
    await Promise.resolve();
    expect(enabled).toBe(false);
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toHaveLength(1);

    resolveDetach();
    await expect(Promise.all([disabling, enabling])).resolves.toEqual([{ result: {} }, { result: {} }]);
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toHaveLength(2);
  });

  it('re-attaches the tab when the extension recovers from an involuntary detach', async () => {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);

    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    expect(messages.at(-1)).toMatchObject({
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'pw-tab-1', targetId: 'target-7' },
    });
    await expect(handler.forwardToExtension('Page.enable', undefined, 'pw-tab-1'))
        .rejects.toThrow('No tab found for sessionId: pw-tab-1');

    // The extension re-attaches an involuntarily detached tab by replaying
    // chrome.tabs.onCreated for it, so recovery runs through the normal
    // auto-attach path rather than anything keyed off the detach reason.
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await vi.waitFor(() => expect(messages.at(-1)).toMatchObject({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'pw-tab-2', targetInfo: { targetId: 'target-7', attached: true } },
    }));
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toEqual([
      ['chrome.debugger.attach', [{ tabId: 7 }, '1.3']],
      ['chrome.debugger.attach', [{ tabId: 7 }, '1.3']],
    ]);
    await handler.forwardToExtension('Page.enable', undefined, 'pw-tab-2');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7, sessionId: undefined },
      'Page.enable',
    ]);
  });

  it('forgets a detached tab until the extension announces it again', async () => {
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        return { targetInfo: { targetId: `target-${params[0].tabId}`, type: 'page' } };
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(() => {});
    handler.handleExtensionEvent('chrome.tabs.onCreated', [{ id: 7, index: 0, windowId: 1, active: true, pinned: false }]);
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);

    // A tab released by the client, for example dragged out of its tab group.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
    sendCommand.mockClear();
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);

    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toEqual([]);
  });

  it('discards an attach that a detach cancelled while it was in flight', async () => {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let resolveTargetInfo!: () => void;
    const targetInfo = new Promise<void>(resolve => resolveTargetInfo = resolve);
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        await targetInfo;
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      }
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7 },
      'Target.getTargetInfo',
    ]));

    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    resolveTargetInfo();
    // Playwright awaits this command while connecting, and the factory stops
    // the relay if the connection fails, so a cancelled attach must not fail
    // it — the tab is simply unattached until the extension replays it.
    await expect(autoAttach).resolves.toEqual({ result: {} });
    expect(messages).toEqual([]);

    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'pw-tab-1', targetInfo: { targetId: 'target-7', attached: true } },
    });
    // The abandoned attempt's successful attach was undone, so nothing was
    // left attached with no session behind it.
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.detach').length).toBeGreaterThanOrEqual(1);
  });

  it('treats a debugger call that fails after a detach as a cancelled attach', async () => {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let rejectTargetInfo!: (error: Error) => void;
    const targetInfo = new Promise<never>((_, reject) => rejectTargetInfo = reject);
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1)
          return await targetInfo;
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      }
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7 },
      'Target.getTargetInfo',
    ]));

    // Chrome tears the debuggee down before answering, so the in-flight command
    // fails rather than replying late. That is still the detach, not a failure
    // to attach, and it must not take the connection down with it.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    rejectTargetInfo(new Error('Debugger is not attached to the tab with id: 7'));
    await expect(autoAttach).resolves.toEqual({ result: {} });
    expect(messages).toEqual([]);

    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toMatchObject({ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } });
  });

  async function checkAttachFailure(create: boolean, first: string, second: string) {
    let chromeAttached = false;
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return { id: 7 };
      if (method === 'chrome.debugger.attach') {
        if (chromeAttached)
          throw new Error('Another debugger is already attached');
        chromeAttached = true;
        return {};
      }
      if (method === 'chrome.debugger.detach') {
        if (!chromeAttached)
          throw new Error('Debugger is not attached to the tab with id: 7');
        chromeAttached = false;
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        throw new Error(++targetInfoCalls === 1 ? `first:${first}` : `second:${second}`);
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [
      { id: 7, index: 0, windowId: 1, active: true, pinned: false },
    ]);

    // Both failures are the command's own — the debugger stays attached until
    // the undo detaches it, which is what lets the retry attach at all.
    const failure = await (create ? handler.handleCDPCommand('Target.createTarget', { url: 'about:blank' }, undefined)
      : handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined))
        .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    // SAFETY: asserted to be an Error on the line above.
    const error = failure as Error;
    // The relay forwards only Error.message, so both failures have to be in it
    // for Playwright to see why the attach started failing.
    expect(error.message).toContain(`second:${second}`);
    expect(error.message).toContain(`first:${first}`);
    expect(`${error.cause}`).toContain(`second:${second}`);
    expect(`${error.cause}`).not.toContain(`first:${first}`);
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toHaveLength(2);
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.detach')).toHaveLength(2);
  }

  it('undoes failed attachments and reports both causes through auto-attach and createTarget', async () => {
    const detail = fc.stringMatching(/^[a-z]{1,12}$/);
    await fc.assert(fc.asyncProperty(fc.boolean(), detail, detail, checkAttachFailure), { numRuns: 12, examples: [[false, 'timedout', 'busy'], [true, 'closed', 'gone']] });
  });

  async function checkDetachDuringUndo(early: boolean, replayCount: number) {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let chromeAttached = false;
    let releaseUndo!: () => void;
    const undoGate = new Promise<void>(resolve => releaseUndo = resolve);
    let detachCalls = 0;
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.attach') {
        if (chromeAttached)
          throw new Error('Another debugger is already attached');
        chromeAttached = true;
        return {};
      }
      if (method === 'chrome.debugger.detach') {
        if (++detachCalls === 1)
          await undoGate;
        if (!chromeAttached)
          throw new Error('Debugger is not attached to the tab with id: 7');
        chromeAttached = false;
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1) {
          chromeAttached = false;
          throw new Error('Detached while handling command.');
        }
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      }
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(detachCalls).toBe(1));

    const detach = () => handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    if (early)
      detach();
    releaseUndo();
    await expect(autoAttach).resolves.toEqual({ result: {} });
    if (!early)
      detach();
    for (let replay = 0; replay < replayCount; replay++)
      handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await vi.waitFor(() => expect(messages).toMatchObject([
      { method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } },
    ]));

    // No owed count leaked: the next genuine detach still tears down.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    expect(messages.at(-1)).toMatchObject({
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'pw-tab-1', targetId: 'target-7' },
    });
  }

  it('consumes a stale detach exactly once, whether it arrives during undo or after retry', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 4 }), checkDetachDuringUndo), { numRuns: 8, examples: [[true, 1], [false, 1]] });
  });

  it('treats the tab closing during the undo as a cancellation, not a failure', async () => {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let chromeAttached = false;
    let releaseUndo!: () => void;
    const undoGate = new Promise<void>(resolve => releaseUndo = resolve);
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.attach') {
        if (chromeAttached)
          throw new Error('Another debugger is already attached');
        chromeAttached = true;
        return {};
      }
      if (method === 'chrome.debugger.detach') {
        await undoGate;
        if (!chromeAttached)
          throw new Error('Debugger is not attached to the tab with id: 7');
        chromeAttached = false;
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        throw new Error('Target.getTargetInfo timed out');
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(sendCommand.mock.calls.some(([method]) => method === 'chrome.debugger.detach')).toBe(true));

    // The tab closes while the genuine failure's undo is in flight. Retrying
    // the raw failure would attach a tab that no longer exists.
    handler.handleExtensionEvent('chrome.tabs.onRemoved', [7, { windowId: 1, isWindowClosing: false }]);
    releaseUndo();
    await expect(autoAttach).resolves.toEqual({ result: {} });
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toHaveLength(1);
  });

  it('never publishes the obsolete generation when an attachment loses its tab before target discovery returns', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 10000 }), fc.boolean(), fc.boolean(), async (id, createTarget, rejects) => {
      const entered = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const tab = { id, index: 0, windowId: 1, active: true, pinned: false };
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
      await attaching;
      if (!createTarget) {
        expect(messages).toEqual([]);
        handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
        await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
      }
      expect(discoveries).toBe(2);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ method: 'Target.attachedToTarget', params: { targetInfo: { targetId: 'target-2' } } });
      await handler.forwardToExtension('Page.enable', undefined, messages[0].params.sessionId);
      expect(send).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [{ tabId: id, sessionId: undefined }, 'Page.enable']);
      await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
      await expect(handler.forwardToExtension('Page.enable', undefined, messages[0].params.sessionId)).rejects.toThrow('No tab found');
    }), { numRuns: 24, examples: [[7, false, true], [8, true, false]] });
  });

  it('retries an attachment that a detach cancelled while creating a target', async () => {
    let targetInfoCalls = 0;
    let releaseFirstTargetInfo!: () => void;
    const firstTargetInfo = new Promise<void>(resolve => releaseFirstTargetInfo = resolve);
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return { id: 8, index: 0, windowId: 1, url: params[0].url, active: true, pinned: false };
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1)
          await firstTargetInfo;
        return { targetInfo: { targetId: 'target-8', type: 'page' } };
      }
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(() => {});

    const created = handler.handleCDPCommand('Target.createTarget', { url: 'https://example.com' }, undefined);
    await vi.waitFor(() => expect(targetInfoCalls).toBe(1));
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 8 }, 'target_closed']);
    releaseFirstTargetInfo();

    await expect(created).resolves.toEqual({ result: { targetId: 'target-8' } });
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toEqual([
      ['chrome.debugger.attach', [{ tabId: 8 }, '1.3']],
      ['chrome.debugger.attach', [{ tabId: 8 }, '1.3']],
    ]);
  });

  it('retries a cancelled createTarget attachment once and surfaces why the retry failed', async () => {
    let targetInfoCalls = 0;
    let releaseFirstTargetInfo!: () => void;
    const firstTargetInfo = new Promise<void>(resolve => releaseFirstTargetInfo = resolve);
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return { id: 8, index: 0, windowId: 1, url: params[0].url, active: true, pinned: false };
      if (method === 'chrome.debugger.attach' && targetInfoCalls > 0)
        throw new Error('No tab with given id: 8');
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1)
          await firstTargetInfo;
        return { targetInfo: { targetId: 'target-8', type: 'page' } };
      }
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);

    const created = handler.handleCDPCommand('Target.createTarget', { url: 'https://example.com' }, undefined);
    await vi.waitFor(() => expect(targetInfoCalls).toBe(1));
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 8 }, 'target_closed']);
    releaseFirstTargetInfo();

    await expect(created).rejects.toThrow('No tab with given id: 8');
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toHaveLength(2);
  });

  it('ignores the stale detach of an attachment the retry replaced', async () => {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let chromeAttached = false;
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.attach') {
        if (chromeAttached)
          throw new Error('Another debugger is already attached');
        chromeAttached = true;
        return {};
      }
      if (method === 'chrome.debugger.detach') {
        if (!chromeAttached)
          throw new Error('Debugger is not attached to the tab with id: 7');
        chromeAttached = false;
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1) {
          // Chrome force-detaches and answers the in-flight command with the
          // failure before delivering the onDetach event.
          chromeAttached = false;
          throw new Error('Detached while handling command.');
        }
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      }
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    expect(messages).toMatchObject([{ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } }]);

    // The detach behind the first failure is delivered only now, after the
    // retry attached: it ends the replaced attachment, not the live one.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    expect(messages.filter(message => message.method === 'Target.detachedFromTarget')).toHaveLength(0);
    await handler.forwardToExtension('Page.enable', undefined, 'pw-tab-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7, sessionId: undefined },
      'Page.enable',
    ]);

    // Only one stale event is owed; the next detach ends the live attachment.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    expect(messages.at(-1)).toMatchObject({
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'pw-tab-1', targetId: 'target-7' },
    });
  });

  async function checkReplacementTakesOver(rejectReply: boolean, replays: number) {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let chromeAttached = false;
    const firstTargetInfo = Promise.withResolvers<unknown>();
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.attach') {
        if (chromeAttached)
          throw new Error('Another debugger is already attached');
        chromeAttached = true;
        return {};
      }
      if (method === 'chrome.debugger.detach') {
        if (!chromeAttached)
          throw new Error('Debugger is not attached to the tab with id: 7');
        chromeAttached = false;
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1)
          return await firstTargetInfo.promise;
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      }
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(targetInfoCalls).toBe(1));

    // Chrome force-detaches; the event cancels the first attempt while its
    // Target.getTargetInfo response is still outstanding, and the extension's
    // replay attaches a replacement that installs a session.
    chromeAttached = false;
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    for (let replay = 0; replay < replays; replay++)
      handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    await vi.waitFor(() => expect(messages).toMatchObject([
      { method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } },
    ]));

    // The first attempt's reply settles only now. Its undo names the tab, not
    // the attempt, so issuing it would end the replacement's attachment.
    if (rejectReply)
      firstTargetInfo.reject(new Error('Detached while handling command.'));
    else
      firstTargetInfo.resolve({ targetInfo: { targetId: 'obsolete', type: 'page' } });
    await expect(autoAttach).resolves.toEqual({ result: {} });
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.detach')).toHaveLength(0);
    expect(messages.filter(message => message.method === 'Target.detachedFromTarget')).toHaveLength(0);
    await handler.forwardToExtension('Page.enable', undefined, 'pw-tab-1');
    expect(sendCommand).toHaveBeenLastCalledWith('chrome.debugger.sendCommand', [
      { tabId: 7, sessionId: undefined },
      'Page.enable',
    ]);
  }

  it('does not undo a successor when the late target-info reply succeeds or fails', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 5 }), checkReplacementTakesOver), { numRuns: 8, examples: [[true, 1], [false, 2]] });
  });

  it('consumes the owed detach while the retry is still attaching', async () => {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let chromeAttached = false;
    let attachCalls = 0;
    let releaseSecondAttach!: () => void;
    const secondAttach = new Promise<void>(resolve => releaseSecondAttach = resolve);
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.attach') {
        if (++attachCalls === 2)
          await secondAttach;
        if (chromeAttached)
          throw new Error('Another debugger is already attached');
        chromeAttached = true;
        return {};
      }
      if (method === 'chrome.debugger.detach') {
        if (!chromeAttached)
          throw new Error('Debugger is not attached to the tab with id: 7');
        chromeAttached = false;
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1) {
          chromeAttached = false;
          throw new Error('Detached while handling command.');
        }
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      }
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(attachCalls).toBe(2));

    // The owed event lands while the retry's own attach is in flight. It ends
    // the attachment the failed undo already proved gone, so it must not
    // cancel the retry, which goes on to install the session.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    releaseSecondAttach();
    await expect(autoAttach).resolves.toEqual({ result: {} });
    expect(messages).toMatchObject([{ method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } }]);
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.detach')).toHaveLength(1);
  });

  async function checkAbandonedUndo(count: number, refused: boolean) {
    const tab = { id: 7, index: 0, windowId: 1, url: 'https://example.com', active: true, pinned: false };
    let releaseFirstTargetInfo!: () => void;
    const firstTargetInfo = new Promise<void>(resolve => releaseFirstTargetInfo = resolve);
    let releaseUndo!: () => void;
    const undoGate = new Promise<void>(resolve => releaseUndo = resolve);
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.debugger.detach') {
        await undoGate;
        if (refused)
          throw new Error('debugger already detached');
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1)
          await firstTargetInfo;
        return { targetInfo: { targetId: 'target-7', type: 'page', url: tab.url } };
      }
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(() => {});
    handler.handleExtensionEvent('chrome.tabs.onCreated', [tab]);
    const autoAttach = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: true }, undefined);
    await vi.waitFor(() => expect(targetInfoCalls).toBe(1));

    // Cancel the attempt, then let its reply settle: the abandoned attempt
    // fires an undo detach that is still in flight when disable is queued.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 7 }, 'target_closed']);
    releaseFirstTargetInfo();
    await expect(autoAttach).resolves.toEqual({ result: {} });

    let disabled = 0;
    const disabling = Promise.all(Array.from({ length: count }, async () => {
      await handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);
      disabled++;
    }));
    await new Promise(resolve => setImmediate(resolve));
    // Disable's contract is that nothing is in flight when it resolves, and
    // the undo is in flight.
    expect(disabled).toBe(0);

    releaseUndo();
    await disabling;
    expect(disabled).toBe(count);
  }

  it('holds all queued disable operations until even an abandoned undo settles', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.boolean(), checkAbandonedUndo), { numRuns: 8, examples: [[1, false], [2, true]] });
  });

  it('holds Target.setAutoAttach(false) until a replacement attachment is torn down', async () => {
    let rejectFirstTargetInfo!: (error: Error) => void;
    const firstTargetInfo = new Promise<never>((_, reject) => rejectFirstTargetInfo = reject);
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return { id: 8, index: 0, windowId: 1, url: params[0].url, active: true, pinned: false };
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo') {
        if (++targetInfoCalls === 1)
          return await firstTargetInfo;
        return { targetInfo: { targetId: 'target-8', type: 'page' } };
      }
      return {};
    });
    const messages: CDPMessage[] = [];
    const handler = new ExtensionProtocolV2(sendCommand);
    handler.connectOverCDP(message => messages.push(message));

    const created = handler.handleCDPCommand('Target.createTarget', { url: 'https://example.com' }, undefined);
    await vi.waitFor(() => expect(targetInfoCalls).toBe(1));
    const disabling = handler.handleCDPCommand('Target.setAutoAttach', { autoAttach: false }, undefined);

    // Cancel the original attempt while the disable barrier waits on it; the
    // retry replacing it registers only once the original settles, which is
    // exactly when a one-shot snapshot would have stopped waiting.
    handler.handleExtensionEvent('chrome.debugger.onDetach', [{ tabId: 8 }, 'target_closed']);
    rejectFirstTargetInfo(new Error('Detached while handling command.'));

    await expect(created).resolves.toEqual({ result: { targetId: 'target-8' } });
    await expect(disabling).resolves.toEqual({ result: {} });
    expect(messages).toMatchObject([
      { method: 'Target.attachedToTarget', params: { sessionId: 'pw-tab-1' } },
      { method: 'Target.detachedFromTarget', params: { sessionId: 'pw-tab-1' } },
    ]);
  });

  it('retries a createTarget attachment that failed for its own reason and keeps the cause', async () => {
    let chromeAttached = false;
    let targetInfoCalls = 0;
    const sendCommand = vi.fn(async (method: string, params: any[]) => {
      if (method === 'chrome.tabs.create')
        return { id: 8, index: 0, windowId: 1, url: params[0].url, active: true, pinned: false };
      if (method === 'chrome.debugger.attach') {
        if (chromeAttached)
          throw new Error('Another debugger is already attached');
        chromeAttached = true;
        return {};
      }
      if (method === 'chrome.debugger.detach') {
        if (!chromeAttached)
          throw new Error('Debugger is not attached to the tab with id: 8');
        chromeAttached = false;
        return {};
      }
      if (method === 'chrome.debugger.sendCommand' && params[1] === 'Target.getTargetInfo')
        throw new Error(`Target.getTargetInfo timed out (call ${++targetInfoCalls})`);
      return {};
    });
    const handler = new ExtensionProtocolV2(sendCommand);

    const failure = await handler.handleCDPCommand('Target.createTarget', { url: 'https://example.com' }, undefined)
        .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    // SAFETY: asserted to be an Error on the line above.
    const error = failure as Error;
    expect(error.message).toContain('Target.getTargetInfo timed out (call 2)');
    expect(error.message).toContain('Target.getTargetInfo timed out (call 1)');
    expect(`${error.cause}`).toContain('Target.getTargetInfo timed out (call 2)');
    expect(`${error.cause}`).not.toContain('call 1');
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.attach')).toHaveLength(2);
    expect(sendCommand.mock.calls.filter(([method]) => method === 'chrome.debugger.detach')).toHaveLength(2);
  });

  it('accepts a replacement extension connection after disconnect', async () => {
    vi.mocked(spawn).mockClear();
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', executablePath: '/tmp/chrome' });
    const clientInfo = { name: 'test-client', version: '1.0.0' };
    let second: WebSocket | undefined;
    try {
      const first = new WebSocket(relay.extensionEndpoint());
      await once(first, 'open');
      first.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
      await relay.ensureExtensionConnectionForMCPContext(clientInfo, new AbortController().signal);

      let launches = 0;
      let connection = first;
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async reconnects => {
        for (let i = 0; i < reconnects; i++) {
          connection.close();
          await once(connection, 'close');
          await vi.waitFor(() => expect((relay as any)._extensionConnection).toBeNull());

          const reconnecting = relay.ensureExtensionConnectionForMCPContext(clientInfo, new AbortController().signal);
          let reconnected = false;
          void reconnecting.then(() => reconnected = true, () => {});
          expect(spawn).toHaveBeenCalledTimes(++launches);
          second = new WebSocket(relay.extensionEndpoint());
          await once(second, 'open');
          await Promise.resolve();
          expect(reconnected).toBe(false);
          second.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
          await expect(reconnecting).resolves.toBeUndefined();
          expect(second.readyState).toBe(WebSocket.OPEN);
          connection = second!;
        }
      }), { numRuns: 4, examples: [[1]] });
    } finally {
      second?.close();
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('releases the relay HTTP server port on stop, and stop is idempotent', async () => {
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', executablePath: '/tmp/chrome' });
    expect(server.listening).toBe(true);

    relay.stop();
    expect(server.listening).toBe(false);
    expect(() => relay.stop()).not.toThrow();
  });

  it.each(['extension connection', 'CDP attachment'])('stops the relay and retries when %s fails', async phase => {
    onTestFinished(() => vi.restoreAllMocks());
    const ensure = vi.spyOn(CDPRelayServer.prototype, 'ensureExtensionConnectionForMCPContext').mockResolvedValue(undefined);
    if (phase === 'extension connection')
      ensure.mockRejectedValue(new Error('attach failed'));
    const stop = vi.spyOn(CDPRelayServer.prototype, 'stop');
    vi.spyOn(playwright.chromium, 'connectOverCDP').mockRejectedValue(new Error('attach failed'));
    onTestFinished(() => (ensure.mock.instances[0] as CDPRelayServer | undefined)?.stop());

    const factory = new ExtensionContextFactory({ browserChannel: 'chrome', executablePath: '/tmp/chrome' });
    await expect(factory.createContext(
        { name: 'test-client', version: '1.0.0' }, new AbortController().signal)).rejects.toThrow('attach failed');
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(factory.createContext(
        { name: 'test-client', version: '1.0.0' }, new AbortController().signal)).rejects.toThrow('attach failed');
    expect(stop).toHaveBeenCalledTimes(2);
    expect(ensure.mock.instances[1]).not.toBe(ensure.mock.instances[0]);
  });

  async function checkExtensionDeadline(phase: string, before: number) {
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', phase === 'manual approval' || phase === 'approval timeout' ? '' : 'test-token');
    const server = http.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', executablePath: '/tmp/chrome' });
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    // SAFETY: This real relay owns these private fields; the test drives setup without launching Chrome.
    const relayState = relay as unknown as {
      _connectBrowser: () => Promise<void>;
      _extensionConnectionPromise: { resolve(): void };
      _handler: ExtensionProtocolV2;
    };
    vi.spyOn(relayState, '_connectBrowser').mockResolvedValue(undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' }, controller.signal);
      let settled = false;
      void connecting.then(() => settled = true, () => settled = true);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(before);
      expect(settled).toBe(false);
      if (phase === 'no initialization' || phase === 'success')
        relayState._extensionConnectionPromise.resolve();
      if (phase === 'success') {
        relayState._handler.handleExtensionEvent('extension.initialized', []);
        await expect(connecting).resolves.toBeUndefined();
      } else if (phase === 'cancel' || phase === 'manual approval') {
        if (phase === 'manual approval') {
          await vi.advanceTimersByTimeAsync(60_000);
          expect(settled).toBe(false);
        }
        controller.abort(new Error('cancelled'));
        await expect(connecting).rejects.toThrow('cancelled');
      } else if (phase === 'approval timeout') {
        await vi.advanceTimersByTimeAsync(299_999 - before);
        expect(settled).toBe(false);
        const failure = expect(connecting).rejects.toThrow('not approved within 5 minutes');
        await vi.advanceTimersByTimeAsync(1);
        await failure;
      } else {
        await vi.advanceTimersByTimeAsync(29_999 - before);
        expect(settled).toBe(false);
        const failure = expect(connecting).rejects.toThrow('did not connect within 30s');
        await vi.advanceTimersByTimeAsync(1);
        await failure;
      }
      expect(vi.getTimerCount()).toBe(0);
      relay.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(addListener).toHaveBeenCalledTimes(2);
      expect(removeListener.mock.calls).toEqual(addListener.mock.calls.map(([type, listener]) => [type, listener]));
    } finally {
      vi.useRealTimers();
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }

  it('bounds token and manual approval and cleans its timer and abort listeners across connection and initialization delays', async () => {
    const phase = fc.constantFrom('no connection', 'no initialization', 'success', 'manual approval', 'approval timeout', 'cancel');
    await fc.assert(fc.asyncProperty(phase, fc.integer({ min: 0, max: 29999 }), checkExtensionDeadline), {
      numRuns: 8, examples: [['no connection', 0], ['no initialization', 29999], ['success', 29999], ['manual approval', 0], ['approval timeout', 29999], ['cancel', 29999]],
    });
  });

  it.each([undefined, true, false])('waits for extension approval and forwards token with tabGroup=%s', async tabGroup => {
    vi.mocked(spawn).mockClear();
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', 'test-token');
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', executablePath: '/tmp/chrome', tabGroup });
    let extension: WebSocket | undefined;
    try {
      const aborted = new AbortController();
      aborted.abort(new Error('cancelled'));
      await expect(relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' }, aborted.signal)).rejects.toThrow('cancelled');
      expect(spawn).not.toHaveBeenCalled();

      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          new AbortController().signal);
      let settled = false;
      void connecting.then(() => settled = true, () => settled = true);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(settled).toBe(false);

      const args = vi.mocked(spawn).mock.calls[0][1] as string[];
      const params = new URL(args.at(-1)!).searchParams;
      expect(params.get('token')).toBe('test-token');
      expect(params.get('tabGroup')).toBe(tabGroup === false ? 'false' : null);
      expect(params.get('protocolVersion')).toBe(VERSION.toString());
      expect(JSON.parse(params.get('client')!)).toEqual({ name: 'test-client', version: '1.0.0' });
      expect(params.get('mcpRelayUrl')).toBe(relay.extensionEndpoint());
      const cdpToken = new URL(relay.cdpEndpoint()).searchParams.get('token');
      expect(cdpToken).toBeTruthy();
      expect(args.join(' ')).not.toContain(cdpToken!);
      expect(relay.extensionEndpoint()).not.toContain(cdpToken!);

      extension = new WebSocket(relay.extensionEndpoint());
      await once(extension, 'open');
      extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
      await expect(connecting).resolves.toBeUndefined();
    } finally {
      extension?.close();
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['a missing browser executable', (child: EventEmitter) => child.emit('error', Object.assign(new Error('spawn /missing/chrome ENOENT'), { code: 'ENOENT' })), /Failed to launch the browser for the Playwright extension \(\/missing\/chrome\): spawn \/missing\/chrome ENOENT/],
    ['a browser that exits unsuccessfully', (child: EventEmitter) => { child.emit('spawn'); child.emit('exit', 1, null); }, /exited with code 1 before the extension connected/],
  ])('fails the attach instead of the server for %s', async (_label, fail, message) => {
    // An 'error' event on the dropped child process had no listener, so a
    // missing browser terminated the whole MCP server.
    const child = new EventEmitter();
    vi.mocked(spawn).mockClear();
    vi.mocked(spawn).mockImplementationOnce((() => {
      process.nextTick(() => fail(child));
      return child;
    }) as any);
    const factory = new ExtensionContextFactory({ browserChannel: 'chrome', executablePath: '/missing/chrome' });
    await expect(factory.createContext({ name: 'test-client', version: '1.0.0' }, new AbortController().signal)).rejects.toThrow(message);
    expect(spawn).toHaveBeenCalledTimes(1);
    // A later error from the same child stays handled.
    expect(() => child.emit('error', new Error('late failure'))).not.toThrow();
  });

  it('passes the grouping setting from the extension browser provider to the connect URL', async () => {
    vi.mocked(spawn).mockClear();
    const controller = new AbortController();
    const factory = new ExtensionContextFactory({ browserChannel: 'chrome', executablePath: '/tmp/chrome', tabGroup: false });
    const connecting = factory.createContext({ name: 'test-client', version: '1.0.0' }, controller.signal);
    const failure = expect(connecting).rejects.toThrow('cancelled');
    try {
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      const url = vi.mocked(spawn).mock.calls[0][1]?.at(-1);
      expect(url).toBeDefined();
      expect(new URL(url!).searchParams.get('tabGroup')).toBe('false');
    } finally {
      controller.abort(new Error('cancelled'));
      await failure;
    }
  });

  it.each([undefined, 'test-token'])('requires a separate CDP token with extension token %s', async extensionToken => {
    vi.stubEnv('PLAYWRIGHT_MCP_EXTENSION_TOKEN', extensionToken);
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', executablePath: '/tmp/chrome' });
    const cdpEndpoint = relay.cdpEndpoint();
    const cdpPath = cdpEndpoint.slice(0, cdpEndpoint.indexOf('?token='));
    const cdpToken = new URL(cdpEndpoint).searchParams.get('token');
    const rejectedStatus = (url: string) => new Promise<number | undefined>((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode);
        socket.terminate();
      });
      socket.once('error', reject);
      socket.once('open', () => {
        socket.close();
        reject(new Error('Expected the CDP upgrade to be rejected'));
      });
    });
    try {
      expect(cdpToken).toBeTruthy();
      expect(cdpToken).not.toBe(extensionToken);
      expect(relay.cdpEndpoint()).toBe(cdpEndpoint);
      expect(await rejectedStatus(cdpPath)).toBe(401);
      expect(await rejectedStatus(`${cdpPath}?token=wrong`)).toBe(401);
      expect(await rejectedStatus(`${cdpPath}?token=${'0'.repeat(cdpToken!.length)}`)).toBe(401);
      if (extensionToken)
        expect(await rejectedStatus(`${cdpPath}?token=${extensionToken}`)).toBe(401);
      const authorized = new WebSocket(cdpEndpoint);
      // The upgrade itself proves the token gate; the relay may already be
      // closing this connection ("extension not connected") by the time the
      // open event is observed, so readyState must not be asserted here.
      await once(authorized, 'open');
      authorized.close();
      await once(authorized, 'close');
    } finally {
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.unstubAllEnvs();
    }
  });

  it.each(['Preferences', 'Secure Preferences'] as const)('launches the profile containing the extension registered in %s', async preferenceFile => {
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    await fs.mkdir(path.join(userDataDir, 'Default', 'Extensions', EXTENSION_ID), { recursive: true });
    await fs.mkdir(path.join(userDataDir, 'Profile 1', 'Extensions', EXTENSION_ID), { recursive: true });
    await fs.writeFile(path.join(userDataDir, 'Profile 1', preferenceFile), JSON.stringify({
      extensions: { settings: { [EXTENSION_ID]: { state: 1 } } },
    }));
    await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 1' } }));
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });
    let extension: WebSocket | undefined;
    try {
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          new AbortController().signal);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      expect(vi.mocked(spawn).mock.calls[0][1]).toContain('--profile-directory=Profile 1');

      extension = new WebSocket(relay.extensionEndpoint());
      await once(extension, 'open');
      extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
      await expect(connecting).resolves.toBeUndefined();
    } finally {
      extension?.close();
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
    }
  });

  it('selects a last-used profile only when its packed or unpacked registration is still enabled and installed', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-catalog-'));
    onTestFinished(() => fs.rm(userDataDir, { recursive: true, force: true }));
    const profile = path.join(userDataDir, 'Profile 2');
    const packed = path.join(profile, 'Extensions', EXTENSION_ID);
    const unpacked = path.join(userDataDir, 'unpacked');
    await fs.mkdir(profile);
    await fs.mkdir(unpacked);
    const prefs = (record: object) => JSON.stringify({ extensions: { settings: { [EXTENSION_ID]: record } } });
    await fs.mkdir(path.join(userDataDir, 'Default', 'Extensions', EXTENSION_ID), { recursive: true });
    await fs.writeFile(path.join(userDataDir, 'Default', 'Preferences'), prefs({ state: 1 }));
    await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 2' } }));
    const server = http.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });
    try {
      const state = fc.constantFrom(undefined, 0, 1, 2);
      await fc.assert(fc.asyncProperty(state, state, fc.boolean(), fc.boolean(), async (pref, secure, directory, manifest) => {
        if (directory)
          await fs.mkdir(packed, { recursive: true });
        else
          await fs.rm(packed, { recursive: true, force: true });
        if (manifest)
          await fs.writeFile(path.join(unpacked, 'manifest.json'), '{}');
        else
          await fs.rm(path.join(unpacked, 'manifest.json'), { force: true });
        await fs.writeFile(path.join(profile, 'Preferences'), prefs({ state: pref, path: unpacked }));
        await fs.writeFile(path.join(profile, 'Secure Preferences'), prefs({ state: secure }));
        vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('launch intercepted'); });
        await expect(relay.ensureExtensionConnectionForMCPContext({}, new AbortController().signal)).rejects.toThrow('launch intercepted');
        const states = [pref, secure];
        const eligible = states.every(value => value === undefined || value === 1) && (manifest || directory && states.includes(1));
        expect(vi.mocked(spawn).mock.lastCall?.[1]).toContain(`--profile-directory=${eligible ? 'Profile 2' : 'Default'}`);
      }), { numRuns: 24, examples: [[1, 0, true, true], [undefined, undefined, true, false], [undefined, undefined, false, true]] });
    } finally {
      relay.stop();
    }
  });

  it('launches the explicitly requested profile instead of the last-used one', async () => {
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    await fs.mkdir(path.join(userDataDir, 'Default', 'Extensions', EXTENSION_ID), { recursive: true });
    await fs.mkdir(path.join(userDataDir, 'Profile 1', 'Extensions', EXTENSION_ID), { recursive: true });
    await fs.writeFile(path.join(userDataDir, 'Profile 1', 'Preferences'), JSON.stringify({
      extensions: { settings: { [EXTENSION_ID]: { state: 1 } } },
    }));
    await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' } }));
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome', profileDirName: 'Profile 1' });
    let extension: WebSocket | undefined;
    try {
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          new AbortController().signal);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      expect(vi.mocked(spawn).mock.calls[0][1]).toContain('--profile-directory=Profile 1');
      expect(vi.mocked(spawn).mock.calls[0][1]).not.toContain('--profile-directory=Default');

      extension = new WebSocket(relay.extensionEndpoint());
      await once(extension, 'open');
      extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
      await expect(connecting).resolves.toBeUndefined();
    } finally {
      extension?.close();
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
    }
  });

  it.each([
    ['Preferences', 'Secure Preferences', 0],
    ['Preferences', 'Secure Preferences', 2],
    ['Secure Preferences', 'Preferences', 0],
    ['Secure Preferences', 'Preferences', 2],
  ] as const)('rejects an explicitly selected packed extension when %s disables it even if %s enables it', async (disabledFile, enabledFile, disabledState) => {
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    const profileDir = path.join(userDataDir, 'Profile 1');
    await fs.mkdir(path.join(profileDir, 'Extensions', EXTENSION_ID), { recursive: true });
    const settings = (state: number) => ({ extensions: { settings: { [EXTENSION_ID]: { state } } } });
    await fs.writeFile(path.join(profileDir, disabledFile), JSON.stringify(settings(disabledState)));
    await fs.writeFile(path.join(profileDir, enabledFile), JSON.stringify(settings(1)));
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chromium', userDataDir, profileDirName: 'Profile 1' });
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(new Error('test timeout')), 1000);
    try {
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          controller.signal);
      await expect(connecting).rejects.toThrow('Playwright Extension is not installed in profile "Profile 1"');
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      clearTimeout(abortTimer);
      controller.abort(new Error('test cleanup'));
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
    }
  });

  const packedOrphanPreferences: [string, (profileDir: string) => Promise<void>][] = [
    ['a disabled registration', async profileDir => {
      await fs.writeFile(path.join(profileDir, 'Preferences'), JSON.stringify({
        extensions: { settings: { [EXTENSION_ID]: { state: 0 } } },
      }));
    }],
    ['no preferences file', async () => {}],
    ['an empty settings record', async profileDir => {
      await fs.writeFile(path.join(profileDir, 'Preferences'), JSON.stringify({
        extensions: { settings: { [EXTENSION_ID]: {} } },
      }));
    }],
    ['a null settings record', async profileDir => {
      await fs.writeFile(path.join(profileDir, 'Preferences'), JSON.stringify({
        extensions: { settings: { [EXTENSION_ID]: null } },
      }));
    }],
    ['malformed preferences', async profileDir => {
      await fs.writeFile(path.join(profileDir, 'Preferences'), '{');
    }],
  ];

  it.each(packedOrphanPreferences)('skips a packed extension directory with %s in the last-used profile', async (_label, writePreferences) => {
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    const lastUsedProfile = path.join(userDataDir, 'Default');
    const validProfile = path.join(userDataDir, 'Profile 1');
    await fs.mkdir(path.join(lastUsedProfile, 'Extensions', EXTENSION_ID), { recursive: true });
    await fs.mkdir(path.join(validProfile, 'Extensions', EXTENSION_ID), { recursive: true });
    await writePreferences(lastUsedProfile);
    await fs.writeFile(path.join(validProfile, 'Preferences'), JSON.stringify({
      extensions: { settings: { [EXTENSION_ID]: { state: 1 } } },
    }));
    await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_used: 'Default' } }));
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });
    const controller = new AbortController();
    try {
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          controller.signal);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      controller.abort(new Error('done asserting'));
      await expect(connecting).rejects.toThrow('done asserting');
      expect(vi.mocked(spawn).mock.calls[0][1]).toContain('--profile-directory=Profile 1');
      expect(vi.mocked(spawn).mock.calls[0][1]).not.toContain('--profile-directory=Default');
    } finally {
      controller.abort(new Error('test cleanup'));
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
    }
  });

  it.each(packedOrphanPreferences)('rejects an explicitly selected packed extension with %s', async (_label, writePreferences) => {
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    const profileDir = path.join(userDataDir, 'Profile 1');
    await fs.mkdir(path.join(profileDir, 'Extensions', EXTENSION_ID), { recursive: true });
    await writePreferences(profileDir);
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chromium', userDataDir, profileDirName: 'Profile 1' });
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(new Error('test timeout')), 250);
    try {
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          controller.signal);
      await expect(connecting).rejects.toThrow('Playwright Extension is not installed in profile "Profile 1"');
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      clearTimeout(abortTimer);
      controller.abort(new Error('test cleanup'));
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
    }
  });

  it('launches an explicit profile without an installed-extension check when the executable is custom', async () => {
    // With a custom executable the data dir may live on another filesystem
    // (e.g. WSL2), so its profiles cannot be inspected from here by design.
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    await fs.mkdir(path.join(userDataDir, 'Default', 'Extensions', EXTENSION_ID), { recursive: true });
    await fs.mkdir(path.join(userDataDir, 'Profile 1'), { recursive: true });
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome', profileDirName: 'Profile 1' });
    let extension: WebSocket | undefined;
    try {
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          new AbortController().signal);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      expect(vi.mocked(spawn).mock.calls[0][1]).toContain('--profile-directory=Profile 1');
      expect(vi.mocked(spawn).mock.calls[0][1]).not.toContain('--profile-directory=Default');

      extension = new WebSocket(relay.extensionEndpoint());
      await once(extension, 'open');
      extension.send(JSON.stringify({ method: 'extension.initialized', params: [] }));
      await expect(connecting).resolves.toBeUndefined();
    } finally {
      extension?.close();
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
    }
  });

  it.each([1, undefined])('launches the profile whose preferences hold an unpacked extension record with state %s', async state => {
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-unpacked-'));
    await fs.writeFile(path.join(extensionDir, 'manifest.json'), '{}');
    await fs.mkdir(path.join(userDataDir, 'Default'));
    const record: { path: string, state?: number } = { path: extensionDir };
    if (state !== undefined)
      record.state = state;
    await fs.writeFile(path.join(userDataDir, 'Default', 'Preferences'), JSON.stringify({
      extensions: { settings: { [EXTENSION_ID]: record } },
    }));
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });
    try {
      const controller = new AbortController();
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          controller.signal);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      expect(vi.mocked(spawn).mock.calls[0][1]).toContain('--profile-directory=Default');

      controller.abort(new Error('done asserting'));
      await expect(connecting).rejects.toThrow('done asserting');
    } finally {
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
      await fs.rm(extensionDir, { recursive: true });
    }
  });

  const uninstallRecords: [string, (userDataDir: string) => Promise<unknown>][] = [
    ['an empty settings record', async () => ({})],
    ['a null settings record', async () => null],
    ['a stale record pointing at a deleted unpacked directory', async userDataDir => ({ path: path.join(userDataDir, 'gone'), state: 1 })],
    ['a record whose path is relative to a store install without the Extensions directory', async () => ({ path: 'mfjhbgfplnigmagldckm/1.0.0_0', state: 1 })],
    ['a record whose unpacked directory exists but has no manifest.json', async userDataDir => {
      const extensionDir = await fs.mkdtemp(path.join(userDataDir, 'mcp-extension-unpacked-'));
      return { path: extensionDir, state: 1 };
    }],
    ['a record for a disabled extension', async userDataDir => {
      const extensionDir = await fs.mkdtemp(path.join(userDataDir, 'mcp-extension-unpacked-'));
      await fs.writeFile(path.join(extensionDir, 'manifest.json'), '{}');
      return { path: extensionDir, state: 0 };
    }],
  ];
  it.each(uninstallRecords)('does not launch a profile with only %s left from an uninstall', async (_label, makeRecord) => {
    vi.mocked(spawn).mockClear();
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-extension-profile-'));
    await fs.mkdir(path.join(userDataDir, 'Default'));
    await fs.writeFile(path.join(userDataDir, 'Default', 'Preferences'), JSON.stringify({
      extensions: { settings: { [EXTENSION_ID]: await makeRecord(userDataDir) } },
    }));
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir, executablePath: '/tmp/chrome' });
    try {
      const controller = new AbortController();
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          controller.signal);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
      expect(vi.mocked(spawn).mock.calls[0][1].some(arg => /^--profile-directory=/.test(arg))).toBe(false);

      controller.abort(new Error('done asserting'));
      await expect(connecting).rejects.toThrow('done asserting');
    } finally {
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(userDataDir, { recursive: true });
    }
  });

  it('does not launch Chrome when cancelled during profile discovery', async () => {
    vi.mocked(spawn).mockClear();
    let finishScan!: () => void;
    const scan = new Promise<void>(resolve => finishScan = resolve);
    const readdir = vi.spyOn(fs, 'readdir').mockImplementationOnce(async () => {
      await scan;
      return [];
    });
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', userDataDir: '/tmp/profile', executablePath: '/tmp/chrome' });
    try {
      const controller = new AbortController();
      const connecting = relay.ensureExtensionConnectionForMCPContext(
          { name: 'test-client', version: '1.0.0' },
          controller.signal);
      await vi.waitFor(() => expect(readdir).toHaveBeenCalled());
      controller.abort(new Error('cancelled during profile discovery'));

      await expect(connecting).rejects.toThrow('cancelled during profile discovery');
      expect(spawn).not.toHaveBeenCalled();
      finishScan();
      await Promise.resolve();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('cdp relay upgrade hardening', () => {
  async function startRelay() {
    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const relay = new CDPRelayServer(server, { browserChannel: 'chrome', executablePath: '/tmp/chrome' });
    onTestFinished(async () => {
      relay.stop();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected TCP server address');
    return { relay, port: address.port };
  }

  // Attempts the WebSocket upgrade and resolves with whether it opened or the
  // HTTP status the relay answered the upgrade with when it rejected it.
  function attemptUpgrade(endpoint: string, headers: Record<string, string>) {
    return new Promise<{ opened: boolean, statusCode?: number }>((resolve, reject) => {
      const ws = new WebSocket(endpoint, { headers });
      ws.on('open', () => {
        ws.close();
        resolve({ opened: true });
      });
      ws.on('unexpected-response', (_req, res) => {
        ws.terminate();
        resolve({ opened: false, statusCode: res.statusCode });
      });
      ws.on('error', reject);
    });
  }

  it('rejects an upgrade with a non-loopback Host header', async () => {
    const { relay, port } = await startRelay();
    const result = await attemptUpgrade(relay.extensionEndpoint(), { host: `evil.example:${port}` });
    expect(result).toEqual({ opened: false, statusCode: 403 });
  });

  it('rejects an upgrade with a non-loopback Host even if the relay is reachable there', async () => {
    // The allowlist is loopback-only and never widens to the bind address, so a
    // relay reachable on a LAN/public interface still rejects that Host.
    const { relay, port } = await startRelay();
    const result = await attemptUpgrade(relay.extensionEndpoint(), { host: `192.168.1.10:${port}` });
    expect(result).toEqual({ opened: false, statusCode: 403 });
  });

  it('rejects an upgrade carrying a web-page Origin', async () => {
    const { relay, port } = await startRelay();
    const result = await attemptUpgrade(relay.extensionEndpoint(), {
      host: `127.0.0.1:${port}`,
      origin: 'https://evil.example',
    });
    expect(result).toEqual({ opened: false, statusCode: 403 });
  });

  it('accepts an upgrade from the extension chrome-extension:// Origin', async () => {
    const { relay } = await startRelay();
    const result = await attemptUpgrade(relay.extensionEndpoint(), {
      origin: `chrome-extension://${EXTENSION_ID}`,
    });
    expect(result).toEqual({ opened: true });
  });

  it('accepts an upgrade from the local Playwright client without an Origin', async () => {
    const { relay } = await startRelay();
    const result = await attemptUpgrade(relay.extensionEndpoint(), {});
    expect(result).toEqual({ opened: true });
  });
});
