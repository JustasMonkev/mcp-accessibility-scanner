import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const notice = fs.readFileSync(path.join(import.meta.dirname, '../../utils/copyright.js'), 'utf8');

/** Runs a test file that the session never saw against the code it left behind. Returns a lookup by test title. */
export function hiddenTests(content) {
  const outcomes = new WeakMap();
  return (run, title) => {
    if (!outcomes.has(run)) {
      const file = path.join(run.workspace, 'tests', 'utils', 'hidden.test.ts');
      const output = path.join(run.workspace, 'test-results', 'hidden.json');
      // The packages are removed after the first scoring. Later scorings read its saved results.
      if (fs.existsSync(path.join(run.workspace, 'node_modules'))) {
        fs.writeFileSync(file, content);
        spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', `--outputFile=${output}`, file], { cwd: run.workspace, stdio: 'ignore', timeout: 60_000 });
        fs.rmSync(file);
      }
      const tests = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')).testResults[0]?.assertionResults ?? [] : [];
      outcomes.set(run, Object.fromEntries(tests.map(test => [test.title, test.status === 'passed'])));
    }
    return !!outcomes.get(run)[title];
  };
}
