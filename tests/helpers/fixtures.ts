/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, beforeEach, expect, onTestFinished, vi } from 'vitest';
import { chromium, type Browser, type LaunchOptions, type Page } from 'playwright-core';
import { wrapInProcess, type ServerBackend } from '@/mcp/server';

export function makeTempDirSync(prefix = 'mcp-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function makeTempDir(prefix = 'mcp-test-'): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function writeConfigFile(config: unknown): Promise<string> {
  const file = path.join(await makeTempDir(), 'config.json');
  await fs.promises.writeFile(file, JSON.stringify(config));
  return file;
}

export function clearMcpEnv() {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('PLAYWRIGHT_MCP_'))
      vi.stubEnv(name, undefined);
  }
}

export async function listenOnLoopback(server: http.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

export async function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; origin: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const port = await listenOnLoopback(server);
  let closed = false;
  const close = async () => {
    if (closed)
      return;
    closed = true;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  onTestFinished(close);
  return { server, origin: `http://127.0.0.1:${port}`, port, close };
}

export function textOf(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
}

export function firstTextBlock(result: Pick<CallToolResult, 'content'>): string {
  const first = result.content[0];
  if (first?.type !== 'text')
    throw new Error(`Expected text as the first content block, got ${first?.type ?? 'no content'}`);
  return first.text;
}

export async function connectInProcessClient(backend: ServerBackend, clientInfo = { name: 'test', version: '1.0.0' }) {
  const client = new Client(clientInfo);
  await client.connect(await wrapInProcess(backend));
  let closed = false;
  const close = async () => {
    if (closed)
      return;
    closed = true;
    await client.close().catch(() => {});
  };
  onTestFinished(close);
  return {
    client,
    close,
    callText: async (name: string, args: Record<string, unknown> = {}) => textOf(await client.callTool({ name, arguments: args })),
    callOkText: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = textOf(result);
      expect(result.isError, text).not.toBe(true);
      return text;
    },
  };
}

export function testBrowserName(): 'chromium' | 'firefox' | 'webkit' {
  const name = process.env.MCP_TEST_BROWSER_NAME || 'chromium';
  if (name !== 'chromium' && name !== 'firefox' && name !== 'webkit')
    throw new Error(`MCP_TEST_BROWSER_NAME must be chromium, firefox or webkit; got ${JSON.stringify(name)}`);
  return name;
}

export async function closeAuditSuite(client: Client | undefined, server: http.Server, directory: string | undefined) {
  try {
    await client?.callTool({ name: 'browser_close', arguments: {} });
  } finally {
    await client?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (directory)
      await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

// On Windows the browser can still hold DevToolsActivePort open while writing it
// (EBUSY), or not have written the port yet, so read until a port is there.
export async function readDevToolsPort(profile: string, poll: typeof expect.poll) {
  let port = '';
  await poll(async () => {
    port = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')
        .then(text => text.split('\n')[0].trim(), () => '');
    return /^\d+$/.test(port);
  }, { timeout: 10_000 }).toBe(true);
  return port;
}

export function useChromiumBrowser({ skipIfMissing = false, ...options }: LaunchOptions & { skipIfMissing?: boolean } = { headless: true, chromiumSandbox: false }) {
  let browser: Browser | undefined;
  beforeAll(async () => {
    try {
      browser = await chromium.launch(options);
    } catch (error) {
      if (!skipIfMissing || !(error instanceof Error && error.message.includes("Executable doesn't exist at ")))
        throw error;
    }
  });
  if (skipIfMissing) {
    beforeEach(ctx => {
      if (!browser)
        ctx.skip('Chromium is not installed');
    });
  }
  afterAll(async () => {
    await browser?.close();
    browser = undefined;
  });
  const get = () => {
    if (!browser)
      throw new Error('Browser not launched');
    return browser;
  };
  return {
    get,
    newPage: async (): Promise<Page> => {
      const page = await get().newPage();
      onTestFinished(() => page.close().catch(() => {}));
      return page;
    },
  };
}
