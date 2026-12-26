/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { sanitizeForFilePath } from '@/utils/fileUtils';
import { makeTempDirSync } from '@tests/helpers/fixtures';

function runInteractionBench(second: { id: string; page: string; body: string }) {
  const directory = makeTempDirSync('interaction-bench-');
  const output = path.join(directory, 'results');
  const manifest = path.join(directory, 'manifest.json');
  const cases = [{ id: 'a_b', page: 'first.html', body: 'first' }, second].map(({ id, page, body }) => {
    fs.writeFileSync(path.join(directory, page), body);
    return {
      id, page, sha256: createHash('sha256').update(body).digest('hex'), urlPath: '/shared',
      disposition: 'included', tool: 'audit_keyboard_operation', label: 0,
    };
  });
  fs.writeFileSync(manifest, JSON.stringify({ cases }));
  // Echo the requested report filename into the response without launching a browser.
  fs.writeFileSync(path.join(directory, 'cli.js'), `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { content: [{ type: 'text', text: params.arguments.reportFile ?? 'navigated' }] };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    });
  `);
  const result = spawnSync(process.execPath, [
    path.resolve(import.meta.dirname, '../../bench/interaction-audits.mjs'),
    '--server-root', directory, '--fixtures', directory, '--manifest', manifest, '--output', output, '--repeats', '1',
  ], { encoding: 'utf8', timeout: 10000 });
  return { ...result, outputDirectory: output };
}

it.each([
  ['a_b', 'other.html', 'first', 'Duplicate benchmark case ID: a_b'],
  ['a-b', 'other.html', 'second', 'Conflicting benchmark fixtures for route: /shared'],
  ['a-b', 'other.js', 'first', 'Conflicting benchmark fixtures for route: /shared'],
])('rejects ambiguous benchmark inputs (%s, %s, %s)', (id, page, body, diagnostic) => {
  const result = runInteractionBench({ id, page, body });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
});

it('allows identical routes and keeps evidence distinct when case IDs sanitize alike', () => {
  const result = runInteractionBench({ id: 'a-b', page: 'other.html', body: 'first' });
  expect(result.status, result.stderr).toBe(0);
  const responses = fs.readdirSync(result.outputDirectory).filter(file => file.endsWith('.response.json'));
  expect(responses).toHaveLength(2);
  const names = responses.map(file => {
    const response = JSON.parse(fs.readFileSync(path.join(result.outputDirectory, file), 'utf8'));
    return sanitizeForFilePath(response.content[0].text);
  });
  expect(new Set(names).size).toBe(2);
});
