#!/usr/bin/env node
/**
 * End-to-end latency benchmark for the MCP tool surface.
 *
 * Every scenario is a real `tools/call` against a real browser driven by the
 * built server, so the numbers include the MCP round trip, Playwright IPC and
 * the page work - the latency a client actually waits for.
 *
 * Usage:
 *   node bench/mcp-bench.mjs --out results.json [--label name] [--iterations 5]
 *   node bench/mcp-bench.mjs --server /path/to/other/cli.js --lib /path/to/other/lib
 *   node bench/mcp-bench.mjs --settle-mode adaptive-audits
 *   node bench/mcp-bench.mjs --compare before.json after.json
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { dataUrlHeavyText, pages, plainSnapshotText, screenReaderCases } from './fixture.mjs';
import { verifyScreenReader } from './screen-reader.mjs';

const projectRoot = path.resolve(import.meta.dirname, '..');
const options = parseArgs(process.argv.slice(2));
const siteAudits = [
  { maxPages: 6, maxDepth: 2, scannedPages: 5 },
  { maxPages: 12, maxDepth: 5, scannedPages: 11 },
].map(workload => ({
  ...workload,
  name: `audit_site (${workload.scannedPages} pages)`,
  previousName: `audit_site (${workload.maxPages} pages)`,
}));

if (options.compare) {
  compare(options.compare[0], options.compare[1]);
  // process.exit() drops whatever is still buffered, and stdout is only
  // synchronous on a TTY - piped into anything that applies backpressure, the
  // tail of the table is simply lost. Wait for the writes to drain first.
  await new Promise(resolve => process.stdout.write('', resolve));
  process.exit(0);
}
if (!!options.server !== !!options.lib)
  throw new Error('--server and --lib must be provided together.');

const serverEntry = options.server ? path.resolve(options.server) : path.join(projectRoot, 'cli.js');
const libRoot = options.lib ? path.resolve(options.lib) : path.join(projectRoot, 'lib');
const reportPath = options.out ? writableReportPath(options.out) : undefined;
const iterations = options.iterations ?? 5;
const warmups = options.warmups ?? 1;
const startedAt = new Date().toISOString();

let server;
let origin;
const outputDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'mcp-bench-'));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [
    serverEntry,
    '--headless',
    '--no-sandbox',
    '--isolated',
    '--browser', options.browser ?? 'chromium',
    '--viewport-size', '1280,720',
    '--output-dir', outputDir,
    // Sandboxes and CI images often ship a browser outside Playwright's own
    // download directory; point at it explicitly when asked.
    ...(options.executablePath ? ['--executable-path', options.executablePath] : []),
    ...(options.settleMode ? ['--settle-mode', options.settleMode] : []),
  ],
  cwd: projectRoot,
});
const client = new Client({ name: 'mcp-bench', version: '1.0.0' });

/**
 * Scenarios run in declaration order; `setup` is excluded from the timing so a
 * scenario measures one tool call and nothing else.
 */
const scenarios = [
  {
    name: 'tools/list',
    run: () => client.listTools(),
  },
  {
    name: 'browser_navigate (heavy page)',
    run: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
  },
  {
    name: 'browser_snapshot (heavy page)',
    setup: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
    run: () => call('browser_snapshot', {}),
  },
  {
    name: 'browser_click (ref + snapshot)',
    setup: async () => {
      const snapshot = await call('browser_navigate', { url: `${origin}/heavy.html` });
      return { ref: refFor(snapshot, 'Submit search') };
    },
    run: state => call('browser_click', { element: 'Submit search button', ref: state.ref }),
  },
  {
    // browser_type only asks for a snapshot on its `slowly` and `submit` paths,
    // so a plain fill is what this measures: ref resolution plus the settle.
    name: 'browser_type (ref, fill only)',
    setup: async () => {
      const snapshot = await call('browser_navigate', { url: `${origin}/heavy.html` });
      return { ref: refFor(snapshot, 'Search') };
    },
    run: state => call('browser_type', { element: 'Search box', ref: state.ref, text: 'benchmark' }),
  },
  {
    name: 'browser_hover (ref + snapshot)',
    setup: async () => {
      const snapshot = await call('browser_navigate', { url: `${origin}/heavy.html` });
      return { ref: refFor(snapshot, 'Home') };
    },
    run: state => call('browser_hover', { element: 'Home link', ref: state.ref }),
  },
  {
    name: 'browser_press_key',
    setup: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
    run: () => call('browser_press_key', { key: 'Tab' }),
  },
  {
    name: 'browser_press_key (after scan_page)',
    setup: async () => {
      await call('browser_navigate', { url: `${origin}/heavy.html` });
      await call('scan_page', {});
    },
    run: () => call('browser_press_key', { key: 'Tab' }),
  },
  {
    name: 'browser_find',
    setup: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
    run: () => call('browser_find', { text: 'Item 200 link' }),
  },
  ...['first read', 'after snapshot'].map(mode => ({
    name: `browser_console_messages (4 inline images, 1 MiB each, ${mode})`,
    setup: async () => {
      const url = `${origin}/console-images.html`;
      if (mode === 'after snapshot')
        return call('browser_navigate', { url });
      const snapshot = await call('browser_navigate', { url: `${url}?oninput` });
      await call('browser_type', { element: 'Log images input', ref: refFor(snapshot, 'Log images'), text: 'emit logs' });
    },
    run: () => call('browser_console_messages', {}),
    verify: result => {
      const output = textOf(result);
      for (let index = 0; index < 4; index++)
        assert.ok(output.includes(`image ${index}: data:image/png;base64,... end`));
      assert.ok(output.length < 2048);
    },
  })),
  {
    name: 'browser_console_messages (raw SVG with internal whitespace, first read)',
    setup: async () => {
      const snapshot = await call('browser_navigate', { url: `${origin}/console-svg.html` });
      await call('browser_type', { element: 'Log SVG input', ref: refFor(snapshot, 'Log SVG'), text: 'emit logs' });
    },
    run: () => call('browser_console_messages', {}),
    verify: result => {
      const output = textOf(result);
      for (let index = 0; index < 4; index++)
        assert.ok(output.includes(`image ${index}: data:image/svg+xml,... end`));
    },
  },
  {
    name: 'scan_page (axe)',
    setup: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
    run: () => call('scan_page', {}),
  },
  {
    name: 'audit_keyboard (12 tabs)',
    setup: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
    run: () => call('audit_keyboard', { maxTabs: 12 }),
  },
  ...[12, 50].map(maxTabs => ({
    name: `audit_keyboard (${maxTabs} tabs, settleAfterKeyMs=0)`,
    optIn: maxTabs === 50,
    supported: async () => (await client.listTools()).tools.some(tool =>
      tool.name === 'audit_keyboard' && tool.inputSchema.properties?.settleAfterKeyMs),
    setup: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
    run: () => call('audit_keyboard', { maxTabs, settleAfterKeyMs: 0 }),
    verify: result => {
      const report = JSON.parse(fs.readFileSync(new URL(result.structuredContent.reportUri), 'utf8'));
      assert.equal(report.metadata.options.settleAfterKeyMs, 0);
      assert.equal(report.stops.length, maxTabs);
      assert.equal(report.uniqueFingerprints, maxTabs);
      assert.equal(report.skipLink.step, 1);
    },
  })),
  {
    name: 'scan_page_matrix (3 variants)',
    setup: () => call('browser_navigate', { url: `${origin}/heavy.html` }),
    run: () => call('scan_page_matrix', {
      variants: [
        { name: 'baseline' },
        { name: 'mobile', viewport: { width: 375, height: 812 } },
        { name: 'zoom-200', zoomPercent: 200 },
      ],
    }),
  },
  ...siteAudits.map(({ name, previousName, maxPages, maxDepth, scannedPages }) => ({
    name,
    previousName,
    setup: () => call('browser_navigate', { url: `${origin}/page-0.html` }),
    run: () => call('audit_site', { startUrl: `${origin}/page-0.html`, maxPages, maxDepth }),
    verify: result => assert.equal(result.structuredContent.totals.scannedPages, scannedPages, name),
  })),
  ...screenReaderCases.map(fixture => ({
    name: fixture.name,
    setup: () => call('browser_navigate', { url: `${origin}${fixture.path}` }),
    run: () => call('audit_screen_reader', fixture.args ?? fixture.options),
    verify: result => verifyScreenReader(result, fixture, origin),
  })),
];

const results = [];
try {
  const selected = scenarios.filter(scenario => scenario.optIn
    ? options.only === scenario.name
    : !options.only || scenario.name.startsWith(options.only) || scenario.previousName?.startsWith(options.only));
  if (!selected.length)
    throw new Error(`No scenarios match --only ${options.only}`);
  server = await startFixtureServer();
  origin = `http://127.0.0.1:${server.address().port}`;
  // Inside the guard: a missing or unbuilt --server rejects here, and the temp
  // output directory has already been created.
  await client.connect(transport);

  for (const scenario of selected) {
    if (scenario.supported && !await scenario.supported()) {
      if (selected.length === 1)
        throw new Error(`Unsupported by this server: ${scenario.name}`);
      continue;
    }
    const samples = [];
    let state;
    let responseBytes;
    for (let index = 0; index < warmups + iterations; index++) {
      state = scenario.setup ? await scenario.setup() : undefined;
      const startedAt = performance.now();
      const result = await scenario.run(state);
      const elapsed = performance.now() - startedAt;
      scenario.verify?.(result);
      responseBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      if (index >= warmups)
        samples.push(elapsed);
    }
    const stats = summarize(samples);
    results.push({ name: scenario.name, ...stats, responseBytes });
    process.stderr.write(`${scenario.name.padEnd(34)} median ${stats.median.toFixed(1).padStart(9)} ms   mean ${stats.mean.toFixed(1).padStart(9)} ms   ${String(responseBytes).padStart(8)} bytes\n`);
  }

  if (!options.only)
    results.push(...await runMicroBenchmarks());
} finally {
  // A scenario that throws must not leave the server process, the browser it
  // launched, or the temporary report directory behind: a few failed runs would
  // otherwise pile up orphaned Chromiums.
  await client.close().catch(() => {});
  if (server)
    await new Promise(resolve => server.close(resolve));
  fs.rmSync(outputDir, { recursive: true, force: true });
}

const report = {
  label: options.label ?? 'run',
  server: serverEntry,
  node: process.version,
  startedAt,
  platform: process.platform,
  architecture: process.arch,
  osRelease: os.release(),
  cpu: os.cpus()[0]?.model,
  availableParallelism: os.availableParallelism(),
  browser: options.browser ?? 'chromium',
  executablePath: options.executablePath,
  settleMode: options.settleMode,
  iterations,
  warmups,
  scenarios: results,
  totalMedianMs: results.filter(entry => !entry.micro).reduce((sum, entry) => sum + entry.median, 0),
  totalResponseBytes: results.filter(entry => !entry.micro).reduce((sum, entry) => sum + entry.responseBytes, 0),
};

if (reportPath) {
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stderr.write(`\nWrote ${options.out}\n`);
}
process.stderr.write(`\nTotal median tool latency: ${report.totalMedianMs.toFixed(1)} ms\n`);
process.stderr.write(`Total response size: ${report.totalResponseBytes} bytes\n`);

// --- helpers -------------------------------------------------------------

async function runMicroBenchmarks() {
  const { truncateDataUrls } = await import(pathToFileURL(path.join(libRoot, 'utils/dataUrl.js')));
  const { toMcpTool } = await import(pathToFileURL(path.join(libRoot, 'mcp/tool.js')));
  const { allTools } = await import(pathToFileURL(path.join(libRoot, 'tools.js')));

  const plain = plainSnapshotText();
  const withDataUrls = dataUrlHeavyText();
  const micro = [
    ['micro: truncateDataUrls (no data urls, 240 KB)', () => truncateDataUrls(plain)],
    ['micro: truncateDataUrls (data url heavy)', () => truncateDataUrls(withDataUrls)],
    ['micro: tool schema -> JSON schema (all tools)', () => allTools.map(tool => toMcpTool(tool.schema))],
  ];

  const out = [];
  for (const [name, run] of micro) {
    const samples = [];
    for (let index = 0; index < 25; index++) {
      const startedAt = performance.now();
      run();
      const elapsed = performance.now() - startedAt;
      if (index >= 5)
        samples.push(elapsed);
    }
    const stats = summarize(samples);
    out.push({ name, micro: true, ...stats });
    process.stderr.write(`${name.padEnd(34)} median ${stats.median.toFixed(3).padStart(9)} ms\n`);
  }
  return out;
}

function summarize(samples) {
  const sorted = [...samples].sort((first, second) => first - second);
  const middle = Math.floor(sorted.length / 2);
  return {
    samples: samples.length,
    samplesMs: samples,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError)
    throw new Error(`${name} failed: ${textOf(result).slice(0, 400)}`);
  return result;
}

function textOf(result) {
  return (result.content ?? []).filter(entry => entry.type === 'text').map(entry => entry.text).join('\n');
}

function refFor(result, needle) {
  const line = textOf(result).split('\n').find(entry => entry.includes(needle) && entry.includes('[ref='));
  const ref = line && /\[ref=([^\]]+)\]/.exec(line);
  if (!ref)
    throw new Error(`No ref found for "${needle}"`);
  return ref[1];
}

function startFixtureServer() {
  const httpServer = http.createServer((request, response) => {
    const body = pages.get(new URL(request.url, 'http://localhost').pathname);
    if (body === undefined) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  });
  return new Promise(resolve => httpServer.listen(0, '127.0.0.1', () => resolve(httpServer)));
}

function compare(beforePath, afterPath) {
  const before = JSON.parse(fs.readFileSync(beforePath, 'utf-8'));
  const after = JSON.parse(fs.readFileSync(afterPath, 'utf-8'));
  const correctedNames = new Map(siteAudits.map(({ name, previousName }) => [previousName, name]));
  const byName = new Map(before.scenarios.map(entry => [correctedNames.get(entry.name) ?? entry.name, entry]));
  const rows = [['Scenario', `${before.label} (ms)`, `${after.label} (ms)`, 'Change', 'Speedup', `${before.label} (bytes)`, `${after.label} (bytes)`, 'Smaller']];
  let beforeTotal = 0;
  let afterTotal = 0;
  let beforeBytes = 0;
  let afterBytes = 0;
  for (const entry of after.scenarios) {
    const name = correctedNames.get(entry.name) ?? entry.name;
    const baseline = byName.get(name);
    if (!baseline)
      continue;
    const sized = baseline.responseBytes !== undefined && entry.responseBytes !== undefined;
    if (!entry.micro && !baseline.micro) {
      beforeTotal += baseline.median;
      afterTotal += entry.median;
      if (sized) {
        beforeBytes += baseline.responseBytes;
        afterBytes += entry.responseBytes;
      }
    }
    const change = (entry.median - baseline.median) / baseline.median * 100;
    rows.push([
      name,
      format(baseline.median),
      format(entry.median),
      `${change >= 0 ? '+' : ''}${change.toFixed(1)}%`,
      `${(baseline.median / entry.median).toFixed(2)}x`,
      ...(sized ? sizeCells(baseline.responseBytes, entry.responseBytes) : ['-', '-', '-']),
    ]);
  }
  if (!beforeTotal)
    throw new Error('The reports have no end-to-end scenarios in common.');
  const totalChange = (afterTotal - beforeTotal) / beforeTotal * 100;
  rows.push([
    'TOTAL (end-to-end tool calls)',
    format(beforeTotal),
    format(afterTotal),
    `${totalChange >= 0 ? '+' : ''}${totalChange.toFixed(1)}%`,
    `${(beforeTotal / afterTotal).toFixed(2)}x`,
    ...(afterBytes ? sizeCells(beforeBytes, afterBytes) : ['-', '-', '-']),
  ]);
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
  rows.forEach((row, index) => {
    process.stdout.write(`| ${row.map((cell, column) => cell.padEnd(widths[column])).join(' | ')} |\n`);
    if (index === 0)
      process.stdout.write(`|${widths.map(width => '-'.repeat(width + 2)).join('|')}|\n`);
  });
}

function sizeCells(beforeBytes, afterBytes) {
  return [String(beforeBytes), String(afterBytes), `${(beforeBytes / afterBytes).toFixed(2)}x`];
}

function format(value) {
  return value >= 10 ? value.toFixed(1) : value.toFixed(3);
}

function parseArgs(argv) {
  const parsed = {};
  // Every flag takes a value, and a missing one must fail here rather than as a
  // silently skipped report after a full benchmark run.
  const value = (index, flag) => {
    const next = argv[index];
    if (next === undefined || next.startsWith('--') || !next.trim())
      throw new Error(`${flag} needs a value, got: ${next ?? '(nothing)'}`);
    return next;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--compare')
      parsed.compare = [value(++index, arg), value(++index, arg)];
    else if (arg === '--out')
      parsed.out = value(++index, arg);
    else if (arg === '--label')
      parsed.label = value(++index, arg);
    else if (arg === '--only')
      parsed.only = value(++index, arg);
    else if (arg === '--server')
      parsed.server = value(++index, arg);
    else if (arg === '--lib')
      parsed.lib = value(++index, arg);
    else if (arg === '--browser')
      parsed.browser = value(++index, arg);
    else if (arg === '--executable-path')
      parsed.executablePath = value(++index, arg);
    else if (arg === '--settle-mode')
      parsed.settleMode = value(++index, arg);
    else if (arg === '--iterations')
      parsed.iterations = wholeNumber(value(++index, arg), arg, 1);
    else if (arg === '--warmups')
      parsed.warmups = wholeNumber(value(++index, arg), arg, 0);
    else
      throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

// A missing or non-numeric count would otherwise reach the sampling loop as NaN,
// collect no samples, and crash while formatting undefined statistics - after
// the fixture server and the browser have already started.
function wholeNumber(value, flag, minimum) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum)
    throw new Error(`${flag} needs an integer >= ${minimum}, got: ${value ?? '(nothing)'}`);
  return parsed;
}

function writableReportPath(value) {
  const resolved = path.resolve(value);
  const parent = path.dirname(resolved);
  if (!fs.statSync(parent).isDirectory())
    throw new Error(`--out parent must be a directory: ${parent}`);
  fs.accessSync(parent, fs.constants.W_OK);
  if (fs.existsSync(resolved)) {
    if (!fs.statSync(resolved).isFile())
      throw new Error(`--out must name a file: ${resolved}`);
    fs.accessSync(resolved, fs.constants.W_OK);
  }
  return resolved;
}
