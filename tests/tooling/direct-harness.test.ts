/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { makeTempDirSync } from '@tests/helpers/fixtures';

function listTools(...args: string[]) {
  const resultsDir = makeTempDirSync('mcp-direct-list-');
  const runner = path.resolve(import.meta.dirname, '../../.codex/run-mcp-direct-harness.mjs');
  const result = spawnSync(process.execPath, [runner, '--list', ...args], {
    encoding: 'utf8',
    env: { ...process.env, MCP_HARNESS_RESULTS_DIR: resultsDir },
  });
  expect(fs.readdirSync(resultsDir)).toEqual([]);
  return result;
}

it('lists direct harness tools without creating run artifacts', () => {
  const { stdout, status, stderr } = listTools();
  expect(status, stderr).toBe(0);
  expect(stdout).toContain('browser_install (optional)');
});

it.each([[], [''], ['  '], ['--fail-fast']])('rejects invalid --only before setup: %j', (...args) => {
  const { status, stderr } = listTools('--only', ...args);
  expect(status).not.toBe(0);
  expect(stderr).toContain('--only needs a tool name');
});
