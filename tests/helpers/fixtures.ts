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
import { afterAll, beforeAll, onTestFinished } from 'vitest';
import { chromium, type Browser, type LaunchOptions, type Page } from 'playwright-core';
import { wrapInProcess, type ServerBackend } from '../../src/mcp/server.js';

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

export async function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; origin: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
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
  };
}

export function useChromiumBrowser(options: LaunchOptions = { headless: true, chromiumSandbox: false }) {
  let browser: Browser | undefined;
  beforeAll(async () => {
    browser = await chromium.launch(options);
  });
  afterAll(async () => {
    await browser?.close();
    browser = undefined;
  });
  return {
    get: () => {
      if (!browser)
        throw new Error('Browser not launched');
      return browser;
    },
    newPage: async (): Promise<Page> => {
      if (!browser)
        throw new Error('Browser not launched');
      const page = await browser.newPage();
      onTestFinished(() => page.close().catch(() => {}));
      return page;
    },
  };
}
