#!/usr/bin/env node
/**
 * Measure real MCP `tools/list` surface size (tool count and UTF-8 JSON bytes)
 * for the default catalog versus an audit-focused `blockedTools` config, and
 * optionally run a real local-fixture smoke test on the compact profile.
 *
 * Build first (`npm run build`), because this script launches the built CLI
 * (`cli.js`) over MCP stdio.
 *
 * Usage:
 *   node bench/tool-surface-bench.mjs
 *   node bench/tool-surface-bench.mjs --smoke
 *   node bench/tool-surface-bench.mjs --config docs/configs/compact-audit.json --json
 *   node bench/tool-surface-bench.mjs --smoke --browser chromium --executable-path /path/to/chrome
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const projectRoot = path.resolve(import.meta.dirname, '..');
const defaultCompactConfig = path.join(projectRoot, 'docs/configs/compact-audit.json');
const defaultFixturePath = path.join(projectRoot, 'docs/assets/accessibility-demo.html');

function parseArgs(argv) {
  const options = {
    browser: 'chromium',
    config: defaultCompactConfig,
    executablePath: undefined,
    fixture: defaultFixturePath,
    json: false,
    out: undefined,
    server: path.join(projectRoot, 'cli.js'),
    smoke: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--smoke')
      options.smoke = true;
    else if (arg === '--json')
      options.json = true;
    else if (arg === '--config')
      options.config = path.resolve(requireValue(argv, ++index, '--config'));
    else if (arg === '--fixture')
      options.fixture = path.resolve(requireValue(argv, ++index, '--fixture'));
    else if (arg === '--browser')
      options.browser = requireValue(argv, ++index, '--browser');
    else if (arg === '--executable-path')
      options.executablePath = requireValue(argv, ++index, '--executable-path');
    else if (arg === '--server')
      options.server = path.resolve(requireValue(argv, ++index, '--server'));
    else if (arg === '--out')
      options.out = writableReportPath(requireValue(argv, ++index, '--out'));
    else
      throw new Error(`Unknown argument: ${arg}`);
  }
  requireExistingFile(options.server, '--server');
  requireExistingFile(options.config, '--config');
  if (options.smoke)
    requireExistingFile(options.fixture, '--fixture');
  return options;
}

function requireValue(argv, index, flag) {
  const value = argv[index];
  if (!value || value.startsWith('--') || !value.trim())
    throw new Error(`Missing value for ${flag}`);
  return value;
}

function requireExistingFile(filePath, flag) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile())
    throw new Error(`${flag} must name an existing file: ${filePath}`);
}

function writableReportPath(value) {
  const resolved = path.resolve(value);
  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory())
    throw new Error(`--out parent must be a directory: ${parent}`);
  fs.accessSync(parent, fs.constants.W_OK);
  if (fs.existsSync(resolved)) {
    if (!fs.statSync(resolved).isFile())
      throw new Error(`--out must name a file: ${resolved}`);
    fs.accessSync(resolved, fs.constants.W_OK);
  }
  return resolved;
}

function serverArgs(options, configPath, outputDir) {
  return [
    options.server,
    '--headless',
    '--no-sandbox',
    '--isolated',
    '--browser', options.browser,
    ...(options.executablePath ? ['--executable-path', options.executablePath] : []),
    ...(outputDir ? ['--output-dir', outputDir] : []),
    ...(configPath ? ['--config', configPath] : []),
  ];
}

async function connectClient(options, configPath, outputDir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: serverArgs(options, configPath, outputDir),
    cwd: projectRoot,
  });
  const client = new Client({ name: 'tool-surface-bench', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

async function measureProfile(options, configPath) {
  const client = await connectClient(options, configPath);
  try {
    const result = await client.listTools();
    const instructions = client.getInstructions() ?? '';
    const tools = result.tools.map(tool => ({
      name: tool.name,
      bytes: Buffer.byteLength(JSON.stringify(tool), 'utf8'),
    }));
    return {
      configPath: configPath ? path.relative(projectRoot, configPath) : null,
      toolCount: result.tools.length,
      resultBytes: Buffer.byteLength(JSON.stringify(result), 'utf8'),
      toolsArrayBytes: Buffer.byteLength(JSON.stringify(result.tools), 'utf8'),
      instructionsBytes: Buffer.byteLength(instructions, 'utf8'),
      toolNames: result.tools.map(tool => tool.name),
      tools,
    };
  } finally {
    await client.close().catch(() => {});
  }
}

function startFixtureServer(fixturePath) {
  const html = fs.readFileSync(fixturePath, 'utf8');
  const route = `/${path.basename(fixturePath)}`;
  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (urlPath === route || urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Unexpected server address'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${address.port}${route}` });
    });
  });
}

function textOf(result) {
  return (result.content ?? [])
    .flatMap(item => item.type === 'text' ? [item.text] : [])
    .join('\n');
}

function resourceUrisOf(result) {
  return (result.content ?? [])
    .flatMap(item => item.type === 'resource_link' && typeof item.uri === 'string' ? [item.uri] : []);
}

async function runCompactSmoke(options) {
  let outputDir;
  let server;
  let client;
  try {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-compact-smoke-'));
    const fixture = await startFixtureServer(options.fixture);
    server = fixture.server;
    client = await connectClient(options, options.config, outputDir);

    const listed = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(!listed.includes('browser_click'), 'browser_click must be absent from compact tools/list');

    let blockedRejected = false;
    try {
      await client.callTool({ name: 'browser_click', arguments: { element: 'button', ref: 'e1' } });
    } catch (error) {
      assert.match(String(error), /not found/i);
      blockedRejected = true;
    }
    assert.equal(blockedRejected, true, 'blocked tool browser_click must be rejected on tools/call');

    const nav = await client.callTool({ name: 'browser_navigate', arguments: { url: fixture.url } });
    assert.notEqual(nav.isError, true, `browser_navigate failed: ${textOf(nav)}`);

    const scan = await client.callTool({
      name: 'scan_page',
      arguments: { retainFindings: true, maxNodesPerViolation: 1, annotateScreenshot: true },
    });
    assert.notEqual(scan.isError, true, `scan_page failed: ${textOf(scan)}`);
    const scanStructured = scan.structuredContent;
    assert.ok(scanStructured && typeof scanStructured.scanId === 'string', 'scan_page must return a retained scanId');
    assert.ok(Array.isArray(scanStructured.rules), 'scan_page must return structured rules');

    const violationRules = scanStructured.rules.filter(rule => rule.outcome === 'violation');
    assert.ok(violationRules.length > 0, 'fixture must produce at least one Axe violation');
    const annotatedUri = resourceUrisOf(scan).find(uri => uri.startsWith('file://') && uri.endsWith('.png'));
    assert.ok(annotatedUri, 'scan_page must return an annotated screenshot resource link');
    const annotatedPath = fileURLToPath(annotatedUri);
    const annotatedBytes = fs.statSync(annotatedPath).size;
    assert.ok(annotatedBytes > 0, 'annotated screenshot must be non-empty');

    const keyboard = await client.callTool({
      name: 'audit_keyboard',
      arguments: { maxTabs: 10 },
    });
    assert.notEqual(keyboard.isError, true, `audit_keyboard failed: ${textOf(keyboard)}`);
    const keyboardStructured = keyboard.structuredContent;
    assert.ok(keyboardStructured && typeof keyboardStructured.reportUri === 'string', 'audit_keyboard must return reportUri');
    const keyboardReportPath = fileURLToPath(keyboardStructured.reportUri);
    const keyboardReport = JSON.parse(fs.readFileSync(keyboardReportPath, 'utf8'));
    assert.ok(Array.isArray(keyboardReport.stops) && keyboardReport.stops.length > 0, 'keyboard report must record focus stops');

    const retrievedRules = [];
    for (const rule of violationRules) {
      const nodes = [];
      let offset = 0;
      let total = 0;
      for (;;) {
        const findings = await client.callTool({
          name: 'get_scan_findings',
          arguments: { scanId: scanStructured.scanId, ruleId: rule.ruleId, outcome: 'violation', offset, limit: 10 },
        });
        assert.notEqual(findings.isError, true, `get_scan_findings failed for ${rule.ruleId}: ${textOf(findings)}`);
        const payload = findings.structuredContent;
        assert.equal(payload?.total, rule.count, `retained count mismatch for ${rule.ruleId}`);
        total = payload.total;
        nodes.push(...(payload.nodes ?? []));
        if (payload.nextOffset === null)
          break;
        offset = payload.nextOffset;
      }
      assert.equal(nodes.length, total, `returned node count mismatch for ${rule.ruleId}`);
      retrievedRules.push({
        ruleId: rule.ruleId,
        count: total,
        targets: nodes.map(node => node.target),
      });
    }

    return {
      fixture: path.relative(projectRoot, options.fixture),
      blockedToolRejected: 'browser_click',
      navigateOk: true,
      scanPage: {
        retainedScanIdPresent: true,
        violationRuleCount: violationRules.length,
        violationRuleIds: violationRules.map(rule => rule.ruleId),
        annotatedScreenshotBytes: annotatedBytes,
      },
      auditKeyboard: {
        focusStops: keyboardReport.stops.length,
        uniqueFingerprints: keyboardReport.uniqueFingerprints,
        focusVisibilityIssues: keyboardReport.focusVisibilityIssues.length,
        skipLinkFound: Boolean(keyboardReport.skipLink?.found),
        focusTrapDetected: Boolean(keyboardReport.focusTrap?.detected),
        reportBytes: fs.statSync(keyboardReportPath).size,
      },
      evidenceRetrieved: {
        rulesRetrieved: retrievedRules.length,
        totalViolationNodes: retrievedRules.reduce((sum, rule) => sum + rule.count, 0),
        rules: retrievedRules,
      },
    };
  } finally {
    if (client)
      await client.close().catch(() => {});
    if (server)
      await new Promise(resolve => server.close(resolve));
    if (outputDir)
      fs.rmSync(outputDir, { recursive: true, force: true });
  }
}

function pctDelta(before, after) {
  return Number((((after - before) / before) * 100).toFixed(1));
}

function formatTable(report) {
  const { defaultProfile, compactProfile, delta, smoke } = report;
  const lines = [
    'MCP tools/list surface comparison (real stdio server, no WebMCP page tools, no extra --caps)',
    '',
    'Profile   Tools   tools/list JSON (UTF-8 B)   tools array (UTF-8 B)   instructions (UTF-8 B)',
    '-------   -----   -------------------------   ---------------------   ----------------------',
    `default   ${String(defaultProfile.toolCount).padStart(5)}   ${String(defaultProfile.resultBytes).padStart(25)}   ${String(defaultProfile.toolsArrayBytes).padStart(21)}   ${String(defaultProfile.instructionsBytes).padStart(22)}`,
    `compact   ${String(compactProfile.toolCount).padStart(5)}   ${String(compactProfile.resultBytes).padStart(25)}   ${String(compactProfile.toolsArrayBytes).padStart(21)}   ${String(compactProfile.instructionsBytes).padStart(22)}`,
    `delta     ${String(delta.toolCount).padStart(5)}   ${`${delta.resultBytes} (${delta.resultBytesPct}%)`.padStart(25)}   ${`${delta.toolsArrayBytes} (${delta.toolsArrayBytesPct}%)`.padStart(21)}   ${`${delta.instructionsBytes} (${delta.instructionsBytesPct}%)`.padStart(22)}`,
    '',
    `Compact tools (${compactProfile.toolCount}): ${compactProfile.toolNames.join(', ')}`,
  ];
  if (smoke) {
    lines.push(
      '',
      `Compact smoke test (${smoke.fixture}): PASS`,
      `  blocked tool rejected: ${smoke.blockedToolRejected}`,
      `  scan_page violations: ${smoke.scanPage.violationRuleCount} rules (${smoke.scanPage.violationRuleIds.join(', ')}), annotated PNG ${smoke.scanPage.annotatedScreenshotBytes} B`,
      `  audit_keyboard: ${smoke.auditKeyboard.focusStops} stops (${smoke.auditKeyboard.uniqueFingerprints} unique), ${smoke.auditKeyboard.focusVisibilityIssues} focus visibility issues, skipLinkFound=${smoke.auditKeyboard.skipLinkFound}, report JSON ${smoke.auditKeyboard.reportBytes} B`,
      `  get_scan_findings: retrieved ${smoke.evidenceRetrieved.totalViolationNodes} violation nodes across ${smoke.evidenceRetrieved.rulesRetrieved} rules`,
    );
  }
  return `${lines.join('\n')}\n`;
}

process.stdout.on('error', error => {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'EPIPE')
    process.exit(0);
  throw error;
});

const options = parseArgs(process.argv.slice(2));
const defaultProfile = await measureProfile(options, undefined);
const compactProfile = await measureProfile(options, options.config);
const report = {
  measuredAt: new Date().toISOString(),
  nodeVersion: process.version,
  defaultProfile,
  compactProfile,
  delta: {
    toolCount: compactProfile.toolCount - defaultProfile.toolCount,
    toolCountPct: pctDelta(defaultProfile.toolCount, compactProfile.toolCount),
    resultBytes: compactProfile.resultBytes - defaultProfile.resultBytes,
    resultBytesPct: pctDelta(defaultProfile.resultBytes, compactProfile.resultBytes),
    toolsArrayBytes: compactProfile.toolsArrayBytes - defaultProfile.toolsArrayBytes,
    toolsArrayBytesPct: pctDelta(defaultProfile.toolsArrayBytes, compactProfile.toolsArrayBytes),
    instructionsBytes: compactProfile.instructionsBytes - defaultProfile.instructionsBytes,
    instructionsBytesPct: pctDelta(defaultProfile.instructionsBytes, compactProfile.instructionsBytes),
  },
  smoke: options.smoke ? await runCompactSmoke(options) : null,
};

if (options.out)
  fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

const output = options.json ? `${JSON.stringify(report, null, 2)}\n` : formatTable(report);
process.stdout.write(output);
