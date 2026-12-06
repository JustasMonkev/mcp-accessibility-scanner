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
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import fc from 'fast-check';
import { verifyScreenReader } from '../bench/screen-reader.mjs';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

it('compares totals over only the shared end-to-end scenarios', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bench-test-'));
  temporaryDirectories.push(directory);
  const before = path.join(directory, 'before.json');
  const after = path.join(directory, 'after.json');
  const row = fc.record({
    inBoth: fc.boolean(), beforeMicro: fc.boolean(), afterMicro: fc.boolean(),
    beforeMs: fc.integer({ min: 1, max: 100 }), afterMs: fc.integer({ min: 1, max: 100 }),
  });
  fc.assert(fc.property(fc.array(row, { maxLength: 10 }), rows => {
    const old = [{ name: 'shared', median: 10, micro: false }];
    const next = [{ name: 'shared', median: 20, micro: false }];
    let beforeSum = 10;
    let afterSum = 20;
    for (const [i, r] of rows.entries()) {
      old.push({ name: 'case-' + i, median: r.beforeMs, micro: r.beforeMicro });
      next.push({ name: (r.inBoth ? 'case-' : 'new-') + i, median: r.afterMs, micro: r.afterMicro });
      if (r.inBoth && !r.beforeMicro && !r.afterMicro) {
        beforeSum += r.beforeMs;
        afterSum += r.afterMs;
      }
    }
    fs.writeFileSync(before, JSON.stringify({ label: 'before', totalMedianMs: 9000, scenarios: old }));
    fs.writeFileSync(after, JSON.stringify({ label: 'after', totalMedianMs: 8000, scenarios: next.reverse() }));
    const output = execFileSync(process.execPath, ['bench/mcp-bench.mjs', '--compare', before, after], {
      cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8',
    });
    const cells = output.split('\n').filter(line => line.startsWith('|')).map(line => line.split('|').map(cell => cell.trim()));
    expect(cells.map(c => c[1]).slice(2, -1).sort()).toEqual(['shared', ...rows.flatMap((r, i) => r.inBoth ? ['case-' + i] : [])].sort());
    expect(cells.at(-1)?.slice(1, 4)).toEqual(['TOTAL (end-to-end tool calls)', beforeSum.toFixed(1), afterSum.toFixed(1)]);
    const change = (afterSum - beforeSum) / beforeSum * 100;
    expect(cells.at(-1)?.slice(4, 6)).toEqual([`${change >= 0 ? '+' : ''}${change.toFixed(1)}%`, `${(beforeSum / afterSum).toFixed(2)}x`]);
  }), { numRuns: 12 });
});

it('sums response bytes over only the sized end-to-end scenarios', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bench-test-'));
  temporaryDirectories.push(directory);
  const before = path.join(directory, 'before.json');
  const after = path.join(directory, 'after.json');
  fs.writeFileSync(before, JSON.stringify({ label: 'before', scenarios: [
    { name: 'tool', median: 10, micro: false, responseBytes: 200 },
    { name: 'unsized', median: 10, micro: false },
    { name: 'micro', median: 10, micro: true, responseBytes: 500 },
  ] }));
  fs.writeFileSync(after, JSON.stringify({ label: 'after', scenarios: [
    { name: 'tool', median: 10, micro: false, responseBytes: 100 },
    { name: 'unsized', median: 10, micro: false, responseBytes: 40 },
    { name: 'micro', median: 10, micro: true, responseBytes: 500 },
  ] }));

  const output = execFileSync(process.execPath, ['bench/mcp-bench.mjs', '--compare', before, after], {
    cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8',
  });

  const sizes = Object.fromEntries(output.split('\n').filter(line => line.startsWith('|')).map(line => line.split('|').map(cell => cell.trim())).map(cells => [cells[1], cells.slice(6, 9)]));
  expect(sizes).toMatchObject({
    'Scenario': ['before (bytes)', 'after (bytes)', 'Smaller'],
    'tool': ['200', '100', '2.00x'],
    'unsized': ['-', '-', '-'],
    'micro': ['500', '500', '1.00x'],
    'TOTAL (end-to-end tool calls)': ['200', '100', '2.00x'],
  });
});

it.each(['--server', '--lib'])('rejects an unpaired %s override', flag => {
  const result = spawnSync(process.execPath, ['bench/mcp-bench.mjs', flag, '/tmp/revision'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
  });

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('--server and --lib must be provided together.');
});

it.each(['--out', '--server', '--lib', '--only', '--settle-mode'])('rejects a blank %s value', flag => {
  const result = spawnSync(process.execPath, ['bench/mcp-bench.mjs', flag, '  '], {
    cwd: path.resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
  });

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('needs a value');
});

it('preserves interaction benchmark evidence when the output directory is reused', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-interaction-bench-test-'));
  temporaryDirectories.push(directory);
  const summary = path.join(directory, 'summary.json');
  fs.writeFileSync(summary, '{"observations":3}');
  const result = spawnSync(process.execPath, [
    'bench/interaction-audits.mjs', '--server-root', directory, '--fixtures', directory,
    '--manifest', path.join(directory, 'missing.json'), '--output', directory,
  ], {
    cwd: path.resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
  });

  expect(result.status).toBe(1);
  expect(result.stderr).toContain('EEXIST');
  expect(fs.readdirSync(directory)).toEqual(['summary.json']);
  expect(fs.readFileSync(summary, 'utf8')).toBe('{"observations":3}');
});

it.each([
  { target: 'missing/report.json', diagnostic: 'ENOENT' },
  { target: 'file/report.json', diagnostic: '--out parent must be a directory' },
  { target: 'directory', diagnostic: '--out must name a file' },
])('rejects report target $target before starting any benchmark work', ({ target, diagnostic }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bench-test-'));
  temporaryDirectories.push(directory);
  fs.mkdirSync(path.join(directory, 'directory'));
  fs.writeFileSync(path.join(directory, 'file'), 'preserve');
  const result = spawnSync(process.execPath, [
    'bench/mcp-bench.mjs', '--out', path.join(directory, target),
    '--server', path.join(directory, 'missing-server'), '--lib', directory,
  ], {
    cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8',
    // Allocating a benchmark workspace before validation must not mask the report error.
    env: { ...process.env, TMPDIR: path.join(directory, 'absent-workspace') },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(diagnostic);
  expect(result.stderr).toContain(path.join(directory, target.split('/')[0]));
  expect(fs.readdirSync(directory).sort()).toEqual(['directory', 'file']);
  expect(fs.readFileSync(path.join(directory, 'file'), 'utf8')).toBe('preserve');
});

it('rejects an unmatched scenario prefix without launching the MCP server', () => {
  const result = spawnSync(process.execPath, [
    'bench/mcp-bench.mjs', '--only', 'not-a-scenario',
    '--server', '/missing/cli.js', '--lib', '/missing/lib',
  ], {
    cwd: path.resolve(import.meta.dirname, '..'),
    encoding: 'utf8',
    timeout: 5000,
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('No scenarios match --only not-a-scenario');
  expect(result.stderr).not.toContain('MODULE_NOT_FOUND');
});

function screenReaderRun(checkNames = true, check = 'missing-accessible-name', perFinding = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bench-test-'));
  temporaryDirectories.push(directory);
  const reportPath = path.join(directory, 'screen-reader.json');
  const reportUri = pathToFileURL(reportPath).href;
  const fixture = {
    path: '/screen-reader.html',
    options: { checkNames, checkReadingOrder: true, maxElements: 4, maxFindingsPerCheck: 2 },
    expected: { elements: 4, selectors: { [check]: ['button#a', 'button#b', 'button#c'] } },
  };
  const enabled = check === 'reading-order-mismatch' || checkNames;
  const countByCheck = { [check]: enabled ? 3 : 0 };
  const findings = enabled ? ['a', 'b'].map(id => ({ check, selector: `button#${id}`, ref: id, role: 'button', name: null })) : [];
  const checks = enabled ? { [check]: { wcag: '4.1.2', problem: 'No accessible name', fix: 'Add a name' } } : {};
  const reportFindings = findings.map(finding => ({ ...finding, problem: 'No accessible name', fix: 'Add a name', wcag: '4.1.2' }));
  const truncatedChecks = enabled ? [check] : [];
  const origin = 'http://127.0.0.1:1234';
  const totalFindings = enabled ? 3 : 0;
  const report = {
    version: 'v1',
    metadata: { url: `${origin}${fixture.path}`, options: fixture.options, generatedAt: '2026-01-01T00:00:00.000Z' },
    elements: { total: 4, analyzed: 4, unresolved: 0, unmeasuredNames: 0, truncated: false },
    countByCheck, totalFindings, truncatedChecks, findings: reportFindings,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const result = {
    content: [{ type: 'resource_link', uri: reportUri }],
    structuredContent: {
      kind: 'audit_screen_reader',
      page: { url: `${origin}${fixture.path}` },
      report: { uri: reportUri, mimeType: 'application/json' },
      reportUri,
      summary: {
        elementsTotal: 4, elementsAnalyzed: 4, elementsUnresolved: 0,
        elementsWithoutMeasuredName: 0, elementsTruncated: 0,
        totalFindings, countByCheck, truncatedChecks,
      },
      checks: perFinding ? undefined : checks,
      findings: perFinding ? reportFindings : findings,
    },
  };
  return { result, report, reportPath, fixture, origin };
}

it.each([true, false])('verifies full coverage, capped findings and persisted report with names %s', checkNames => {
  const { result, fixture, origin } = screenReaderRun(checkNames);
  expect(() => verifyScreenReader(result, fixture, origin)).not.toThrow();
});

it('verifies the per-finding result of a revision without check guidance', () => {
  const { result, fixture, origin } = screenReaderRun(true, 'missing-accessible-name', true);
  expect(() => verifyScreenReader(result, fixture, origin)).not.toThrow();
});

it('rejects a per-finding result whose findings lack their guidance', () => {
  const { result, fixture, origin, report, reportPath } = screenReaderRun(true, 'missing-accessible-name', true);
  for (const finding of report.findings)
    finding.problem = '';
  fs.writeFileSync(reportPath, JSON.stringify(report));
  expect(() => verifyScreenReader(result, fixture, origin)).toThrow('finding has its problem');
});

it('verifies reading-order findings independently of name checks', () => {
  const { result, fixture, origin } = screenReaderRun(false, 'reading-order-mismatch');
  expect(() => verifyScreenReader(result, fixture, origin)).not.toThrow();
});

it.each([
  ['dropped elements', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.summary.elementsAnalyzed--; }],
  ['unresolved elements', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.summary.elementsUnresolved++; }],
  ['unmeasured names', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.summary.elementsWithoutMeasuredName++; }],
  ['lost full finding count', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.summary.countByCheck['missing-accessible-name']--; }],
  ['dropped capped findings', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.findings.pop(); }],
  ['wrong finding target', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.findings[0].selector = 'button#wrong'; }],
  ['duplicate ref', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.findings[1].ref = 'a'; }],
])('rejects %s instead of recording an apparent speedup', (_, mutate) => {
  const run = screenReaderRun();
  mutate(run);
  expect(() => verifyScreenReader(run.result, run.fixture, run.origin)).toThrow();
});

it.each([
  ['finding detached from its check', 'checks are exactly the checks with findings', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.checks = {}; }],
  ['stale extra checks entry', 'checks are exactly the checks with findings', (run: ReturnType<typeof screenReaderRun>) => { Object.assign(run.result.structuredContent.checks!, { 'reading-order-mismatch': { wcag: '1.3.2', problem: 'p', fix: 'f' } }); }],
  ['check guidance that disagrees with the report', 'report finding has its check WCAG', (run: ReturnType<typeof screenReaderRun>) => { run.result.structuredContent.checks!['missing-accessible-name'].wcag = '1.1.1'; }],
])('rejects %s', (_, reason, mutate) => {
  const run = screenReaderRun();
  mutate(run);
  expect(() => verifyScreenReader(run.result, run.fixture, run.origin)).toThrow(reason);
});

it('rejects persisted report contents that disagree with the MCP result', () => {
  const { result, fixture, origin, report, reportPath } = screenReaderRun();
  report.elements.analyzed = 3;
  fs.writeFileSync(reportPath, JSON.stringify(report));
  expect(() => verifyScreenReader(result, fixture, origin)).toThrow();
});

it('rejects missing report files', () => {
  const { result, fixture, origin, reportPath } = screenReaderRun();
  fs.unlinkSync(reportPath);
  expect(() => verifyScreenReader(result, fixture, origin)).toThrow();
});
