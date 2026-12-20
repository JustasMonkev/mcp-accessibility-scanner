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

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '@tests/helpers/fixtures';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const oxlintBin = path.join(repoRoot, 'node_modules', 'oxlint', 'bin', 'oxlint');
const oxlintConfig = path.join(repoRoot, '.oxlintrc.json');

async function lintSnippet(code: string, relativePath = 'sample.ts') {
  const dir = await makeTempDir('oxlint-rules-');
  const file = path.join(dir, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `// Copyright\n${code}\n`, 'utf8');
  try {
    const { stdout } = await execFileAsync(process.execPath, [oxlintBin, '--config', oxlintConfig, '--format', 'json', file], { cwd: repoRoot });
    return JSON.parse(stdout).diagnostics as { code: string; message: string }[];
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout ?? '';
    return JSON.parse(stdout).diagnostics as { code: string; message: string }[];
  }
}

describe('anti-slop/no-playwright-namespace-types', () => {
  it('rejects namespace type imports and playwright.Page references', async () => {
    const diagnostics = await lintSnippet(`
import type * as playwright from 'playwright-core';
export function fn(page: playwright.Page): playwright.Locator { return page.locator('a'); }
`);
    const matches = diagnostics.filter(d => d.code === 'anti-slop(no-playwright-namespace-types)');
    expect(matches).toHaveLength(3);
    expect(matches.map(m => m.message).join('\n')).toContain('playwright.Page');
    expect(matches.map(m => m.message).join('\n')).toContain('playwright.Locator');
  });

  it('rejects playwright.Page even when playwright is imported as a runtime namespace', async () => {
    const diagnostics = await lintSnippet(`
import * as playwright from 'playwright-core';
export function fn(page: playwright.Page) { return [page, playwright.chromium]; }
`);
    const matches = diagnostics.filter(d => d.code === 'anti-slop(no-playwright-namespace-types)');
    expect(matches).toHaveLength(1);
    expect(matches[0].message).toContain('`Page` directly instead of `playwright.Page`');
  });

  it('resolves later namespace imports without flagging shadowed names', async () => {
    const diagnostics = await lintSnippet(`
export type Alias = pw.Page;
import * as pw from 'playwright-core';
export namespace Local {
  export namespace pw { export type Browser = string; }
  export type Alias = pw.Browser;
}
`);
    const matches = diagnostics.filter(d => d.code === 'anti-slop(no-playwright-namespace-types)');
    expect(matches).toHaveLength(1);
    expect(matches[0].message).toContain('pw.Page');
  });

  it('rejects inline import("playwright-core").Page types', async () => {
    const diagnostics = await lintSnippet(`
export type P = import('playwright-core').Page;
`);
    const matches = diagnostics.filter(d => d.code === 'anti-slop(no-playwright-namespace-types)');
    expect(matches).toHaveLength(1);
    expect(matches[0].message).toContain("import('playwright-core').Page");
  });

  it('allows named type imports, runtime namespace access, and typeof module types', async () => {
    const diagnostics = await lintSnippet(`
import * as playwright from 'playwright-core';
import type { Browser, Page } from 'playwright-core';
export type Mod = typeof import('playwright-core');
export type InlineChromium = typeof import('playwright-core').chromium;
export type Chromium = typeof playwright.chromium;
export function fn(page: Page, browser: Browser) { return [page, browser, playwright.chromium]; }
`);
    expect(diagnostics.filter(d => d.code === 'anti-slop(no-playwright-namespace-types)')).toEqual([]);
  });
});

async function lintSrcRuleSnippet(code: string) {
  const dir = await makeTempDir('oxlint-src-rules-');
  const rawConfig = JSON.parse(await fs.readFile(oxlintConfig, 'utf8'));
  const srcOverride = rawConfig.overrides.find((entry: { files: string[] }) => entry.files.includes('src/**/*.ts'));
  const configPath = path.join(dir, 'oxlint.json');
  await fs.writeFile(configPath, JSON.stringify({
    categories: { correctness: 'off' },
    overrides: [{ files: ['src/**/*.ts'], rules: { 'id-length': srcOverride.rules['id-length'] } }],
  }), 'utf8');
  const file = path.join(dir, 'src', 'sample.ts');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `// Copyright\n${code}\n`, 'utf8');
  try {
    const { stdout } = await execFileAsync(process.execPath, [oxlintBin, '--config', configPath, '--format', 'json', file], { cwd: dir });
    return JSON.parse(stdout).diagnostics as { code: string; message: string }[];
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout ?? '';
    return JSON.parse(stdout).diagnostics as { code: string; message: string }[];
  }
}

describe('eslint/id-length on src/**/*.ts', () => {
  it('rejects single-letter callback parameters like c => c.sequence', async () => {
    const diagnostics = await lintSrcRuleSnippet(`
export const findAction = (actions: { sequence: number }[], sequence: number) =>
  actions.findLast(c => c.sequence === sequence);
`);
    expect(diagnostics.filter(d => d.code === 'eslint(id-length)')).toHaveLength(1);
  });

  it('allows descriptive names, standard counters/comparators, and single-uppercase generics', async () => {
    const diagnostics = await lintSrcRuleSnippet(`
export function sortItems<T>(items: T[], compare: (a: T, b: T) => number): T[] {
  const result = [...items].sort(compare);
  for (let i = 0; i < result.length; i++)
    void result[i];
  return result.filter(candidate => candidate !== undefined);
}
`);
    expect(diagnostics.filter(d => d.code === 'eslint(id-length)')).toEqual([]);
  });
});
