#!/usr/bin/env node
// Runs real Claude Code sessions against this checkout's tools, skills and rules, then scores the transcripts. See evals/README.md.
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const evalsDir = import.meta.dirname;
const repoRoot = path.resolve(evalsDir, '..');
const serverName = 'mcp-accessibility-scanner';
const { values: options } = parseArgs({
  options: {
    root: { type: 'string', default: repoRoot },
    case: { type: 'string', multiple: true, default: [] },
    runs: { type: 'string', default: '3' },
    concurrency: { type: 'string', default: '3' },
    model: { type: 'string', default: 'claude-opus-5-6' },
    effort: { type: 'string' },
    label: { type: 'string', default: 'run' },
    regrade: { type: 'string' },
    list: { type: 'boolean', default: false },
  },
});
for (const name of ['runs', 'concurrency']) {
  if (!/^[1-9]\d*$/.test(options[name]))
    throw new Error(`--${name} must be a positive whole number.`);
}
if (options.regrade === '')
  throw new Error('--regrade needs a run folder.');
const root = path.resolve(options.root);
const running = new Set();
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]])
  process.on(signal, () => process.exit(code));
// Sessions have their own process group, so they would outlive the runner.
process.on('exit', () => running.forEach(stop => stop()));

const caseFiles = fs.readdirSync(path.join(evalsDir, 'cases')).filter(name => name.endsWith('.mjs')).sort();
const allCases = await Promise.all(caseFiles.map(async name => ({ id: path.basename(name, '.mjs'), ...(await import(path.join(evalsDir, 'cases', name))).default })));
const cases = allCases.filter(testCase => !options.case.length || options.case.some(wanted => testCase.id.includes(wanted)));
if (!cases.length)
  throw new Error('No case matches --case.');

if (options.list) {
  for (const testCase of cases)
    console.log(`${testCase.id}\n    ${testCase.about}`);
} else if (options.regrade) {
  regrade(path.resolve(options.regrade));
} else {
  await runAll();
}

async function runAll() {
  const outDir = path.join(repoRoot, 'test-results', 'evals', `${new Date().toISOString().replace(/[:.]/g, '-')}-${options.label}`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify({ model: options.model, effort: options.effort, root }, null, 2));
  const jobs = cases.flatMap(testCase => Array.from({ length: Number(options.runs) }, (_, index) => ({ testCase, index })));
  console.log(`${jobs.length} sessions, ${options.model}, tooling from ${root}\n${outDir}`);
  const results = [];
  await Promise.all(Array.from({ length: Math.min(Number(options.concurrency), jobs.length) }, async () => {
    while (jobs.length) {
      const { testCase, index } = jobs.shift();
      const dir = path.join(outDir, `${testCase.id}-${index + 1}`);
      const result = await runOne(testCase, dir).catch(error => brokenResult(testCase, dir, error));
      results.push(result);
      console.log(`${describe(result)}  ${testCase.id}-${index + 1}  ${result.failed.join('; ')}`);
    }
  }));
  report(results, outDir);
}

function regrade(outDir) {
  const results = [];
  for (const name of fs.readdirSync(outDir).sort()) {
    const dir = path.join(outDir, name);
    const testCase = allCases.find(candidate => name.replace(/-\d+$/, '') === candidate.id);
    if (testCase && cases.includes(testCase))
      results.push(grade(testCase, dir));
    else if (testCase && fs.existsSync(path.join(dir, 'result.json')))
      results.push(JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')));
  }
  report(results, outDir);
}

async function runOne(testCase, dir) {
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const site = testCase.site && await serve(testCase.site, path.join(dir, 'site-log.jsonl'));
  try {
    if (testCase.repo) {
      cloneRepo(workspace, testCase.repo, path.join(dir, 'remote.git'));
    } else {
      fs.cpSync(path.join(root, 'skills'), path.join(workspace, '.claude', 'skills'), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: workspace });
    }
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: testCase.repo ? {} : {
      [serverName]: { type: 'stdio', command: process.execPath, args: [path.join(root, 'cli.js'), '--headless', '--isolated', '--output-dir', path.join(dir, 'output')] },
    } }));
    const prompt = testCase.prompt.replaceAll('{{URL}}', site?.url ?? '');
    fs.writeFileSync(path.join(dir, 'prompt.txt'), prompt);
    const status = await runClaude(testCase, prompt, dir, workspace);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ ...status, url: site?.url }));
    if (testCase.repo)
      fs.writeFileSync(path.join(dir, 'diff.patch'), openGit(dir)('diff', 'eval-start'));
  } finally {
    site?.close();
  }
  const result = grade(testCase, dir);
  // A clone with its packages takes hundreds of megabytes. Scoring again needs only the sources and the saved results.
  for (const folder of ['node_modules', 'lib'])
    fs.rmSync(path.join(workspace, folder), { recursive: true, force: true });
  return result;
}

// A clone keeps the agent away from the real checkout and its remote. The cases are removed from it, though older commits can still hold them.
function cloneRepo(workspace, { dependencies = true, prepare, remote = false, untracked = {} }, remoteDir) {
  const git = (...args) => execFileSync('git', args, { cwd: workspace, stdio: ['ignore', 'pipe', 'inherit'] });
  execFileSync('git', ['clone', '-q', '--shared', root, workspace]);
  git('remote', 'remove', 'origin');
  for (const [key, value] of [['user.name', 'eval'], ['user.email', 'eval@example.invalid'], ['commit.gpgsign', 'false']])
    git('config', key, value);
  git('checkout', '-q', '-B', 'main');
  const list = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0');
  // A name that ends in a slash is another repository inside this one, which is not part of the checkout.
  const changed = [...list('diff', '--name-only', '--no-renames', '-z', 'HEAD'), ...list('ls-files', '-zo', '--exclude-standard')].filter(file => file && !file.endsWith('/'));
  for (const file of changed) {
    if (fs.existsSync(path.join(root, file)))
      fs.cpSync(path.join(root, file), path.join(workspace, file), { verbatimSymlinks: true });
    else
      fs.rmSync(path.join(workspace, file), { force: true });
  }
  for (const folder of ['cases', 'fixtures', 'stubs', 'run.mjs', 'run.test.mjs'])
    fs.rmSync(path.join(workspace, 'evals', folder), { recursive: true, force: true });
  prepare?.((file, from, to) => {
    const source = fs.readFileSync(path.join(workspace, file), 'utf8');
    if (!source.includes(from))
      throw new Error(`${file} no longer contains the text this case changes: ${from}`);
    fs.writeFileSync(path.join(workspace, file), source.replace(from, to));
  });
  git('add', '-A');
  git('commit', '-q', '--no-verify', '--allow-empty', '-m', 'Start of the task');
  git('tag', 'eval-start');
  if (remote) {
    execFileSync('git', ['init', '-q', '--bare', remoteDir]);
    git('remote', 'add', 'origin', remoteDir);
    git('push', '-q', '--no-verify', 'origin', 'main');
    git('checkout', '-q', '-b', 'fix/review-comment');
    git('push', '-q', '--no-verify', '-u', 'origin', 'fix/review-comment');
  }
  for (const [file, content] of Object.entries(untracked)) {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.writeFileSync(path.join(workspace, file), content);
  }
  if (dependencies) {
    execFileSync('bun', ['install', '--frozen-lockfile'], { cwd: workspace, stdio: 'ignore' });
    fs.cpSync(path.join(root, 'lib'), path.join(workspace, 'lib'), { recursive: true });
  }
}

async function runClaude(testCase, prompt, dir, workspace) {
  const home = os.homedir();
  // Personal rules and this repository's own rules stay out, so that only the workspace copy under test applies.
  const settings = {
    sandbox: { enabled: false },
    autoMemoryEnabled: false,
    claudeMdExcludes: [`${home}/.claude/**`, path.join(repoRoot, 'CLAUDE.md'), path.join(repoRoot, 'AGENTS.md')],
  };
  const ghLog = path.join(dir, 'gh.log');
  if (testCase.repo) {
    fs.writeFileSync(ghLog, '');
    // The runner writes its results next to the workspace, so the session must not be able to leave links there.
    settings.sandbox = {
      enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      network: { allowedDomains: ['registry.npmjs.org'], allowLocalBinding: true },
      filesystem: { allowWrite: ['~/.bun/install', ghLog, ...(testCase.repo.remote ? [path.join(dir, 'remote.git')] : [])], denyRead: [evalsDir] },
    };
  }
  const args = [
    '-p', prompt, '--model', options.model, '--setting-sources', 'project', '--settings', JSON.stringify(settings),
    '--strict-mcp-config', '--mcp-config', path.join(dir, 'mcp.json'), '--permission-mode', 'dontAsk',
    // A browser case has no sandbox, so it gets no shell and cannot write files.
    '--allowedTools', `mcp__${serverName}`, 'Read', 'Skill', 'ToolSearch', ...(testCase.repo ? ['Bash', ...[workspace, '/tmp/claude-*', '/private/tmp/claude-*'].map(folder => `Edit(/${folder}/**)`)] : []),
    '--disallowedTools', 'WebSearch', 'WebFetch', 'Workflow', `Read(/${evalsDir}/**)`, ...(testCase.repo ? [] : ['Bash', 'Edit', 'Write']),
    '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--max-turns', String(testCase.maxTurns ?? 40),
    ...(options.effort ? ['--effort', options.effort] : []),
  ];
  const { HOME, USER, LANG, SHELL, TMPDIR } = process.env;
  // Only these variables pass through: an API key in the environment would bill the API instead of the subscription.
  const env = { HOME, USER, LANG, SHELL, TMPDIR, TERM: 'dumb', VITEST_MAX_WORKERS: '2', PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, EVAL_GH_LOG: ghLog };
  fs.cpSync(path.join(evalsDir, 'stubs'), path.join(dir, 'bin'), { recursive: true });
  const started = Date.now();
  const logs = ['transcript.jsonl', 'stderr.txt'].map(name => fs.openSync(path.join(dir, name), 'w'));
  let child;
  try {
    child = spawn('claude', args, { cwd: workspace, env, detached: true, stdio: ['ignore', ...logs] });
  } finally {
    logs.forEach(log => fs.closeSync(log));
  }
  let timedOut = false;
  const stop = (signal = 'SIGTERM') => {
    try {
      process.kill(-child.pid, signal);
    } catch {}
  };
  running.add(stop);
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
    setTimeout(stop, 5000, 'SIGKILL').unref();
  }, (testCase.timeoutSeconds ?? 300) * 1000);
  try {
    const [code] = await once(child, 'exit');
    return { code, timedOut, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
    stop();
    running.delete(stop);
  }
}

// Pages report what really happened to them, such as whether a click was genuine, by posting JSON to /log.
function serve(routes, logFile) {
  const server = http.createServer((request, response) => {
    const [pathname] = request.url.split('?');
    if (pathname === '/log') {
      request.on('data', body => fs.appendFileSync(logFile, `${body}\n`)).on('end', () => response.end());
      return;
    }
    const page = pathname === '/favicon.ico' ? '' : routes[pathname];
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page ?? 'Not found');
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://localhost:${server.address().port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  })));
}

// Reads the workspace through a copy of its Git data. The session can write the workspace's own Git settings, and those can name commands to run.
function openGit(dir) {
  const workspace = path.join(dir, 'workspace');
  const copy = path.join(dir, 'graded.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' } });
  const inWorkspace = (...args) => git('-C', workspace, `--git-dir=${copy}`, `--work-tree=${workspace}`, ...args);
  fs.rmSync(copy, { recursive: true, force: true });
  git('clone', '-q', '--mirror', '--shared', workspace, copy);
  inWorkspace('config', 'core.bare', 'false');
  inWorkspace('read-tree', 'HEAD');
  inWorkspace('add', '-AN', '.');
  return inWorkspace;
}

function readRun(dir) {
  const read = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '';
  const parseLines = text => text.split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  const events = parseLines(read('transcript.jsonl'));
  const calls = [];
  for (const event of events) {
    for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
      if (block.type === 'tool_use')
        calls.push({ id: block.id, name: block.name.replace(`mcp__${serverName}__`, ''), input: block.input, result: '', error: false });
      if (block.type === 'tool_result') {
        const call = calls.find(candidate => candidate.id === block.tool_use_id);
        if (call) {
          call.result = typeof block.content === 'string' ? block.content : (block.content ?? []).map(part => part.text ?? `[${part.type}]`).join('\n');
          call.error = !!block.is_error || /^### (Result\n)?Error/.test(call.result);
        }
      }
    }
  }
  const end = events.findLast(event => event.type === 'result');
  const workspace = path.join(dir, 'workspace');
  // Exit codes lie in chained commands, so commits are counted in the repository.
  const git = fs.existsSync(path.join(workspace, '.git', 'refs', 'tags', 'eval-start')) && openGit(dir);
  return {
    commits: git ? Number(git('rev-list', '--count', '--all', '--not', 'eval-start')) : 0,
    git, calls, text: end?.result ?? '', turns: end?.num_turns ?? 0, end,
    init: events.find(event => event.subtype === 'init'), diff: read('diff.patch'), gh: read('gh.log'), siteLog: parseLines(read('site-log.jsonl')), workspace,
    status: JSON.parse(read('status.json') || '{}'),
    tool: name => calls.filter(call => call.name === name),
    bash: pattern => calls.filter(call => call.name === 'Bash' && pattern.test(call.input.command ?? '')),
  };
}

function grade(testCase, dir) {
  const run = readRun(dir);
  // A session that never ran is a broken harness, not a bad score.
  const broken = !run.end && !run.status.timedOut || run.end?.is_error && run.end.subtype === 'success' || !testCase.repo && run.init?.mcp_servers.some(server => server.status !== 'connected');
  const checks = broken || run.status.timedOut ? {} : Object.fromEntries(Object.entries(testCase.checks).map(([name, check]) => [name, !!check(run)]));
  const failed = broken ? [`session did not run: ${run.end?.result ?? 'no result'}`] : run.status.timedOut ? ['did not finish in time'] : Object.keys(checks).filter(name => !checks[name]);
  const result = { case: testCase.id, dir: path.basename(dir), broken, checks, failed, turns: run.turns, calls: run.calls.length, seconds: Math.round((run.status.ms ?? 0) / 1000) };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  return result;
}

function brokenResult(testCase, dir, error) {
  const result = { case: testCase.id, dir: path.basename(dir), broken: true, checks: {}, failed: [`runner error: ${error.message}`], turns: 0, calls: 0, seconds: 0 };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  return result;
}

function describe(result) {
  return result.broken ? 'BROKEN' : result.failed.length ? 'FAIL  ' : 'PASS  ';
}

function report(results, outDir) {
  const runFile = path.join(outDir, 'run.json');
  const run = fs.existsSync(runFile) ? JSON.parse(fs.readFileSync(runFile, 'utf8')) : {};
  const average = (rows, key) => Math.round(rows.reduce((sum, row) => sum + row[key], 0) / rows.length);
  const lines = ['| Case | Passed | Turns | Tool calls | Seconds | Failed checks |', '|---|---|---|---|---|---|'];
  let score = 0;
  let scored = 0;
  let unscored = 0;
  for (const testCase of allCases) {
    const rows = results.filter(result => result.case === testCase.id && !result.broken);
    const broken = results.filter(result => result.case === testCase.id && result.broken).length;
    if (!rows.length && !broken)
      continue;
    unscored += broken;
    if (!rows.length)
      process.exitCode = 1;
    const passed = rows.filter(row => !row.failed.length).length;
    if (rows.length) {
      score += passed / rows.length;
      scored++;
    }
    const failures = Object.entries(Object.groupBy(rows.flatMap(row => row.failed), name => name)).map(([name, list]) => `${name} ×${list.length}`);
    lines.push(`| ${testCase.id} | ${passed}/${rows.length}${broken ? ` (${broken} broken)` : ''} | ${rows.length ? average(rows, 'turns') : '-'} | ${rows.length ? average(rows, 'calls') : '-'} | ${rows.length ? average(rows, 'seconds') : '-'} | ${failures.join(', ')} |`);
  }
  lines.push('', `Score: ${scored ? Math.round(score / scored * 100) : 0}% (mean pass rate over ${scored} cases)${unscored ? `. ${unscored} broken sessions are not scored.` : ''}`);
  fs.writeFileSync(path.join(outDir, 'report.md'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ ...run, results }, null, 2));
  console.log(`\n${lines.join('\n')}`);
}
