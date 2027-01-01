import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const notice = fs.readFileSync(path.join(import.meta.dirname, '../../utils/copyright.js'), 'utf8');

/** Runs Node.js on code that a session left behind. It can write only in the workspace, cannot read the home folder and has no network. */
export function runSandboxed(workspace, args) {
  const folder = fs.realpathSync(workspace);
  const home = os.homedir();
  const node = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
  const scratch = path.join(folder, 'test-results');
  fs.mkdirSync(scratch, { recursive: true });
  const [command, ...prefix] = process.platform === 'darwin'
    ? ['/usr/bin/sandbox-exec', '-D', `WORKSPACE=${folder}`, '-D', `HOME=${home}`, '-D', `NODE=${node}`, '-p', `(version 1)(allow default)(deny network*)(deny mach-lookup)(deny appleevent-send)
      (deny file-write*)(allow file-write* (subpath (param "WORKSPACE")) (literal "/dev/null"))
      (deny file-read-data (subpath (param "HOME")))(allow file-read-data (subpath (param "WORKSPACE")) (subpath (param "NODE")))`]
    : ['bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', home,
      '--ro-bind', node, node, '--bind', folder, folder, '--chdir', folder];
  const result = spawnSync(command, [...prefix, process.execPath, ...args], { cwd: folder, env: { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch }, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 60_000, killSignal: 'SIGKILL' });
  if (result.error && result.error.code !== 'ETIMEDOUT')
    throw result.error;
  if (/^(bwrap|sandbox-exec): /.test(result.stderr))
    throw new Error(`The sandbox did not start. ${result.stderr}`);
  return result;
}

/** Runs a test file that the session never saw against the code it left behind. Returns a lookup by test title. */
export function hiddenTests(content) {
  const outcomes = new WeakMap();
  return (run, title) => {
    if (!outcomes.has(run)) {
      const output = path.join(run.workspace, 'test-results', 'hidden.json');
      // The packages are removed after the first scoring. Later scorings read its saved results.
      if (fs.existsSync(path.join(run.workspace, 'node_modules'))) {
        // The session can leave links to files outside the workspace, so this write belongs in the sandbox too.
        runSandboxed(run.workspace, ['-e', "fs.rmSync('test-results/hidden.json', { force: true }); fs.writeFileSync('tests/utils/hidden.test.ts', process.argv[1])", content]);
        runSandboxed(run.workspace, ['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', '--outputFile=test-results/hidden.json', 'tests/utils/hidden.test.ts']);
      }
      const tests = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')).testResults[0]?.assertionResults ?? [] : [];
      outcomes.set(run, Object.fromEntries(tests.map(test => [test.title, test.status === 'passed'])));
    }
    return !!outcomes.get(run)[title];
  };
}
