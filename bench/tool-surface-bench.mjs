#!/usr/bin/env node
// Build first: this measures the public stdio server, not a source-level schema.
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = path.resolve(import.meta.dirname, '..');

async function measure(profile, extraArgs) {
  const client = new Client({ name: 'tool-surface-bench', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      cwd: root,
      args: ['cli.js', '--headless', '--isolated', '--browser', 'chromium', ...extraArgs],
    }));
    const result = await client.listTools();
    return { profile, tools: result.tools.length, resultBytes: Buffer.byteLength(JSON.stringify(result), 'utf8') };
  } finally {
    await client.close();
  }
}

const measurements = [
  await measure('default', []),
  await measure('compact', ['--config', 'docs/configs/compact-audit.json']),
];
process.stdout.write(JSON.stringify(measurements, null, 2) + '\n');
