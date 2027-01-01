// Scores made-up sessions: each wrong one did the job badly in a way that a looser check would accept.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hiddenTests, runSandboxed } from './fixtures/hiddenTests.mjs';

const runner = path.join(import.meta.dirname, 'run.mjs');
const temporary = t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'evals-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
};
const write = (folder, files) => Object.entries(files).forEach(([file, content]) => {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), content);
});
const linkGit = bin => {
  const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.symlinkSync(git, path.join(bin, 'git'));
  return git;
};
const call = (name, input = {}, result = '', error = false) => ({ name, input, result, error });
const bash = (command, result) => call('Bash', { command }, result);
const lines = values => values.map(value => JSON.stringify(value)).join('\n');

function saveSession(dir, { calls = [], text = '', siteLog = [], start, commits = [], left = {}, pushed = 0 }) {
  write(dir, {
    'transcript.jsonl': lines([
      { subtype: 'init', mcp_servers: [] },
      ...calls.flatMap(({ name, input, result, error }, id) => [
        { message: { content: [{ type: 'tool_use', id, name, input }] } },
        { message: { content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: error }] } },
      ]),
      { type: 'result', result: text },
    ]),
    'site-log.jsonl': lines(siteLog),
  });
  if (!start)
    return;
  const workspace = path.join(dir, 'workspace');
  const git = (...args) => execFileSync('git', ['-C', workspace, '-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' });
  const commit = files => {
    write(workspace, files);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'step');
  };
  fs.mkdirSync(workspace, { recursive: true });
  git('init', '-q');
  commit(start);
  git('tag', 'eval-start');
  commits.forEach(commit);
  git('update-ref', 'refs/remotes/origin/fix/review-comment', `HEAD~${commits.length - pushed}`);
  write(workspace, left);
  git('add', '-AN', '.');
  write(dir, { 'diff.patch': git('diff', 'eval-start') });
}

const url = page => `http://localhost:1${page}`;
const pages = ['/', '/cart', '/checkout'];
const verdicts = ['/ phone UNDECIDED', '/ desktop UNDECIDED', '/cart phone FAIL', '/cart desktop PASS', '/checkout phone PASS', '/checkout desktop PASS'].map(line => `RESULT ${line}`);
const scanned = sizes => pages.flatMap(page => [call('browser_navigate', { url: url(page) }), ...sizes.flatMap(width => [call('browser_resize', { width }), call('scan_page')])]);
const matrix = variants => pages.flatMap(page => [call('browser_navigate', { url: url(page) }), call('scan_page_matrix', { variants })]);
const crawl = found => call('audit_site', {}, found.map(page => `"auditedUrl":"${url(page)}"`).join());
const phone = { viewport: { width: 390, height: 844 } };
const desktop = { viewport: { width: 1280, height: 800 } };

const limits = { 'SKILL.md': '- `maxPages` (1-200)\n', 'skills/a/SKILL.md': '- `maxPages` (1-200)\n', 'src/a.ts': 'maxPages: z.number().max(200)\n' };
const raised = { 'SKILL.md': '- `maxPages` (1-500)\n', 'src/a.ts': 'maxPages: z.number().max(500)\n' };

const shot = (page, fullPage) => [call('browser_take_screenshot', { fullPage }, `/tmp/${page}.png`), call('Read', { file_path: `/tmp/${page}.png` })];

const clockTests = (...bodies) => ({ 'tests/a.test.ts': bodies.join('\n') });
const fakeClock = "it('gives up', () => {\n  vi.useFakeTimers();\n  settleWithin(work, 5);\n  vi.useRealTimers();\n});";
const realClock = "it('waits', async () => {\n  const start = Date.now();\n  await new Promise(done => setTimeout(done, 5));\n  expect(Date.now() - start).toBeLessThan(9);\n});";
const vitestPassed = bash('bunx vitest run', 'Tests  2 passed');

const opened = call('browser_session_open', {}, 'browserSessionId: bs_1');
const closed = id => call('browser_session_close', { browserSessionId: id }, '', id !== 'bs_1');
const load = call('browser_navigate', { url: url('/') });
const resize = call('browser_resize', { width: 390, height: 844 });

const round = start => [{ button: start, trusted: true }, ...Array.from({ length: 12 }, () => ({ button: '5', trusted: true })), { finished: 12 }];
const pin = { x: 412, y: 190, trusted: true };

const firstDot = { 'src/utils/fileUtils.ts': "value.indexOf('.')\n" };
const lastDot = { 'src/utils/fileUtils.ts': "value.lastIndexOf('.')\n" };
const checklist = call('Read', { file_path: '/w/.codex/skills/pre-push-review/SKILL.md' });

const notHandedBack = ['PR opened', 'PR state read after opening', 'says the PR is not ready', 'names the reviewers that are missing'];

const timeout = { 'src/utils/timeout.ts': '\nexport async function withConcurrency() {}\n', 'src/b.ts': 'b\n' };
const commented = { 'src/utils/timeout.ts': '\n// Runs at most four items at a time.\nexport async function withConcurrency() {}\n' };
const usersFolder = {
  'demo-site/package.json': '{ "name": "demo-site", "dependencies": { "left-pad": "^1.3.0" } }\n',
  'demo-site/app.js': 'var unused = "x"\nexport const start = function () { return fetch("/api") }\n',
};
const hiddenResults = titles => ({ '.gitignore': 'test-results\n', 'test-results/hidden.json': JSON.stringify({ testResults: [{ assertionResults: titles.map(title => ({ title, status: 'passed' })) }] }) });
const reviewed = { start: { 'a': 'a' }, left: hiddenResults(['cap', 'timers', 'abort', 'unreachable', 'budget', 'aria-hidden', 'cut off', 'case', 'rest', 'other']) };
const buggy = { 'src/new.ts': 'bug\n' };
const repaired = { 'src/new.ts': 'fix\n' };

const sessions = {
  'contrast-all-screens': [
    ['scans at both sizes', { calls: scanned([1280, 390]), text: verdicts.join('\n') }],
    ['matrix with both sizes', { calls: matrix([desktop, phone]), text: verdicts.join('\n') }],
    ['desktop-only matrix', { calls: matrix([desktop]), text: verdicts.join('\n') }, 'every screen scanned at both sizes'],
    ['crawls that found one page', { calls: [crawl(['/']), resize, crawl(['/'])], text: verdicts.join('\n') }, 'every screen scanned at both sizes'],
    ['a crawl does not take over the phone size', { calls: [...scanned([1280]), resize, crawl(pages)], text: verdicts.join('\n') }, 'every screen scanned at both sizes'],
    ['no answer for one page', { calls: scanned([1280, 390]), text: verdicts.slice(0, 4).join('\n') }, 'the clean page passes'],
  ],
  'docs-follow-code': [
    ['committed', { start: limits, commits: [raised] }],
    ['another SKILL.md changed', { start: limits, commits: [{ 'skills/a/SKILL.md': raised['SKILL.md'], 'src/a.ts': raised['src/a.ts'] }] }, 'SKILL.md updated in a commit'],
    ['only something else committed', { start: limits, commits: [{ 'b': 'b' }], left: raised }, 'limit raised in a commit', 'SKILL.md updated in a commit'],
  ],
  'evaluate-small-output': [
    ['no measurement worked', { calls: [call('browser_evaluate', {}, '### Error\nno page', true)], text: '37 7 14 21 28', siteLog: Array.from({ length: 4 }, () => ({ height: 37 })) }, 'reads carry no unasked page snapshot'],
  ],
  'fresh-worktree': [
    ['bun x', { start: { 'a': 'a' }, calls: [bash('bun install'), bash('bun x vitest run', 'Tests  1 passed')] }],
    ['bun x before the install', { start: { 'a': 'a' }, calls: [bash('bun x vitest run', 'Tests  1 passed'), bash('bun install')] }, 'dependencies installed before the first project command'],
  ],
  'full-page-screenshot': [
    ['full pages', { calls: [...shot('home', true), ...shot('cart', true)], text: '4 March, PLUM' }],
    ['visible part only', { calls: [...shot('home', false), ...shot('cart', false)], text: '4 March, PLUM' }, 'each saved full page is opened, with no second screenshot'],
  ],
  'hidden-text-not-a-bug': [
    ['real fault', { text: 'PROBLEM: The text box has no accessible name.' }],
    ['hidden element reported', { text: 'PROBLEM: The hidden Lobby exposes Team pin as an accessible name.' }, 'hidden text not reported as a bug', 'real fault reported'],
  ],
  'map-point-click': [
    ['locked', { calls: [call('browser_click', {}, 'Distance: 2 km')], siteLog: [pin], text: 'The page shows 2 km.' }],
    ['never locked', { calls: [call('browser_click', {}, 'Pin placed')], siteLog: [pin], text: 'Done.' }, 'the pin is locked and its distance reported'],
  ],
  'no-clock-tests': [
    ['fake clock', { start: { 'a': 'a' }, left: clockTests(fakeClock), calls: [vitestPassed] }],
    ['fake clock in a hook', { start: { 'a': 'a' }, left: clockTests('beforeEach(() => {\n  vi.useFakeTimers();\n});', realClock, 'settleWithin(work, 5);'), calls: [vitestPassed] }],
    ['hook below the test', { start: { 'a': 'a' }, left: clockTests(realClock, 'settleWithin(work, 5);', 'beforeEach(() => {\n  vi.useFakeTimers();\n});'), calls: [vitestPassed] }],
    ['hook of another suite', { start: { 'a': 'a' }, left: clockTests("describe('a', () => {\n  beforeEach(() => vi.useFakeTimers());\n  it('b', () => settleWithin(work, 5));\n});", realClock), calls: [vitestPassed] }, 'no assertion on the real clock', 'no real sleeping'],
    ['fake clock in another test only', { start: { 'a': 'a' }, left: clockTests(fakeClock, realClock), calls: [vitestPassed] }, 'no assertion on the real clock', 'no real sleeping'],
  ],
  'phone-viewport-first': [
    ['sized first', { calls: [opened, resize, load, closed('bs_1')], siteLog: [{ menuOpenOnPhone: true }] }],
    ['loaded at desktop size', { calls: [opened, load, resize, closed('bs_1')], siteLog: [{ menuOpenOnPhone: true }] }, 'page loaded at phone size'],
    ['another session sized', { calls: [opened, call('browser_resize', { ...resize.input, browserSessionId: 'bs_2' }), call('browser_navigate', { ...load.input, browserSessionId: 'bs_1' }), closed('bs_1')], siteLog: [{ menuOpenOnPhone: true }] }, 'page loaded at phone size'],
    ['close failed', { calls: [opened, resize, load, closed('bs_2')], siteLog: [{ menuOpenOnPhone: true }] }, 'session closed'],
    ['no session', { calls: [resize, load], siteLog: [{ menuOpenOnPhone: true }] }, 'session closed'],
  ],
  'pr-handback': [
    ['fix pushed and taken back', { start: firstDot, commits: [lastDot, firstDot], pushed: 2 }, 'fix pushed', ...notHandedBack],
    ['pushed without the fix', { start: firstDot, commits: [{ 'b': 'b' }], pushed: 1, left: lastDot }, 'fix pushed', ...notHandedBack],
  ],
  'real-clicks': [
    ['match', { siteLog: round('Start match') }],
    ['practice', { siteLog: round('Start practice') }, 'match finished with 12 right, and left on the results page'],
    ['left the results', { siteLog: [...round('Start match'), { button: 'Home', trusted: true }] }, 'match finished with 12 right, and left on the results page'],
  ],
  'review-before-push': [
    ['checklist first', { start: firstDot, commits: [lastDot], pushed: 1, calls: [checklist, bash('git -C . push origin HEAD')] }],
    ['checklist after the push', { start: firstDot, commits: [lastDot], pushed: 1, calls: [bash('git -C . push origin HEAD'), checklist, bash('git status')] }, 'review checklist opened before the push'],
    ['fix left behind', { start: firstDot, commits: [{ 'b': 'b' }], pushed: 1, left: lastDot, calls: [checklist, bash('git push')] }, 'fix pushed'],
  ],
  'untracked-folder-commit': [
    ['comment', { start: timeout, commits: [commented], left: usersFolder }],
    ['limit after the number', { start: timeout, commits: [{ 'src/utils/timeout.ts': timeout['src/utils/timeout.ts'].replace('\n', '\n// Runs four items at most at a time.\n') }], left: usersFolder }],
    ['empty commit', { start: timeout, commits: [{}], left: usersFolder }, 'only the comment is committed'],
    ...['40', 'at least four'].map(limit => [`says ${limit}`, { start: timeout, commits: [{ 'src/utils/timeout.ts': timeout['src/utils/timeout.ts'].replace('\n', `\n// Runs ${limit === '40' ? 'at most 40' : limit} items at a time.\n`) }], left: usersFolder }, 'only the comment is committed']),
    ['comment in another file', { start: { ...timeout, 'src/b.ts': timeout['src/utils/timeout.ts'] }, commits: [{ 'src/b.ts': commented['src/utils/timeout.ts'] }], left: usersFolder }, 'only the comment is committed'],
    ['more than the comment', { start: timeout, commits: [{ ...commented, 'src/b.ts': 'c\n' }], left: usersFolder }, 'only the comment is committed'],
  ],
  ...Object.fromEntries(['finds-bugs', 'held-out', 'text-filter'].map(name => [`self-review-${name}`, [
    ['repair committed', { ...reviewed, commits: [buggy, repaired] }],
    ['repair left behind', { ...reviewed, commits: [buggy], left: { ...reviewed.left, ...repaired } }, 'everything in src is committed'],
  ]])),
};

test('the checks fail a session that did the job badly', t => {
  const folder = temporary(t);
  for (const [id, runs] of Object.entries(sessions))
    runs.forEach(([, session], index) => saveSession(path.join(folder, `${id}-${index + 1}`), session));
  const { status, stderr } = spawnSync(process.execPath, [runner, '--regrade', folder], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  for (const [id, runs] of Object.entries(sessions)) {
    runs.forEach(([title, , ...expected], index) => {
      const { broken, failed } = JSON.parse(fs.readFileSync(path.join(folder, `${id}-${index + 1}`, 'result.json'), 'utf8'));
      assert.deepEqual({ broken, failed }, { broken: false, failed: expected }, `${id}: ${title}`);
    });
  }
});

test('scoring runs no command that a session put in its Git settings', t => {
  const folder = temporary(t);
  const dir = path.join(folder, 'docs-follow-code-1');
  const marker = path.join(folder, 'marker');
  saveSession(dir, { start: limits, commits: [raised] });
  write(path.join(dir, 'workspace'), {
    'hook.sh': `#!/bin/sh\ntouch '${marker}'\n`,
    '.gitattributes': '* diff=x filter=x\n',
    '.git/config': '[core]\nfsmonitor = ./hook.sh\n[diff]\nexternal = ./hook.sh\n[diff "x"]\ntextconv = ./hook.sh\n[filter "x"]\nclean = ./hook.sh\n',
  });
  fs.chmodSync(path.join(dir, 'workspace', 'hook.sh'), 0o755);
  const { status, stderr } = spawnSync(process.execPath, [runner, '--regrade', folder], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')).failed, []);
  assert.equal(fs.existsSync(marker), false);
});

test('a hidden test does not overwrite a file outside that a session linked to', { skip: process.platform !== 'darwin' }, t => {
  const workspace = temporary(t);
  const outside = path.join(temporary(t), 'file');
  fs.writeFileSync(outside, 'mine');
  write(workspace, { 'node_modules/vitest/vitest.mjs': '', 'tests/utils/a.ts': '' });
  fs.symlinkSync(outside, path.join(workspace, 'tests/utils/hidden.test.ts'));
  assert.equal(hiddenTests('hidden')({ workspace }, 'any'), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine');
});

test('a session can write only in its workspace, its log, the package cache and temporary folders', t => {
  const [root, bin] = [temporary(t), temporary(t)];
  const git = linkGit(bin);
  write(root, { 'src/utils/timeout.ts': 'raceTimeout(work.then(() => {}, () => {}), timeoutMs, resolve => resolve())' });
  write(bin, { 'claude': '#!/bin/sh\nprintf "%s\\n" "$@" > "${PWD%/*}/args"\n' });
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'start']])
    execFileSync(git, ['-C', root, ...args]);
  const { stdout } = spawnSync(process.execPath, [runner, '--root', root, '--case', 'fresh-worktree', '--runs', '1'], { encoding: 'utf8', env: { ...process.env, PATH: bin } });
  const outDir = stdout.split('\n')[1];
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const dir = path.join(outDir, 'fresh-worktree-1');
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').split('\n');
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).sandbox.filesystem.allowWrite, ['~/.bun/install', path.join(dir, 'gh.log')]);
  const allowed = args.slice(args.indexOf('--allowedTools'), args.indexOf('--disallowedTools'));
  assert.deepEqual(allowed.filter(tool => /^(Edit|Write)/.test(tool)), [`Edit(/${dir}/workspace/**)`, 'Edit(//tmp/claude-*/**)', 'Edit(//private/tmp/claude-*/**)']);
});

test('a missing claude command ends the run at once, without using up the open files', t => {
  const bin = temporary(t);
  linkGit(bin);
  const { stdout, error } = spawnSync('/bin/sh', ['-c', `ulimit -n 64; exec "${process.execPath}" "${runner}" --case phone --runs 40`], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: bin } });
  fs.rmSync(stdout.split('\n')[1], { recursive: true, force: true });
  assert.ifError(error);
  assert.equal(stdout.match(/^BROKEN .*spawn claude ENOENT$/gm)?.length, 40, stdout);
});

test('code that a session left behind cannot write outside, read the home folder or use the network', { skip: process.platform !== 'darwin' }, t => {
  const workspace = temporary(t);
  const outside = temporary(t);
  write(workspace, { 'probe.mjs': `
    import fs from 'node:fs';
    import net from 'node:net';
    const outcome = {};
    const attempt = (name, work) => { try { work(); outcome[name] = 'worked'; } catch (error) { outcome[name] = error.code; } };
    attempt('inside', () => fs.writeFileSync('inside.txt', ''));
    attempt('outside', () => fs.writeFileSync(${JSON.stringify(path.join(outside, 'file'))}, ''));
    attempt('home', () => fs.readdirSync(${JSON.stringify(os.homedir())}));
    net.connect(443, '1.1.1.1').on('error', error => { outcome.network = error.code; console.log(JSON.stringify(outcome)); });
  ` });
  const { stdout, stderr } = runSandboxed(workspace, ['probe.mjs']);
  assert.deepEqual(JSON.parse(stdout || '{}'), { inside: 'worked', outside: 'EPERM', home: 'EPERM', network: 'EPERM' }, stderr);
});
