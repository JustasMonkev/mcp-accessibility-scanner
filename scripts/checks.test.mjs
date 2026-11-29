import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';

const scripts = dirname(fileURLToPath(import.meta.url));
const fixtures = [];
after(() => fixtures.forEach(directory => rmSync(directory, { recursive: true, force: true })));

const compilerOptions = { module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, verbatimModuleSyntax: true, noEmit: true };
const tsconfig = JSON.stringify({ compilerOptions, include: ['src'] });
const tsconfigWithoutVerbatim = JSON.stringify({ compilerOptions: { ...compilerOptions, verbatimModuleSyntax: false }, include: ['src'] });
const manifest = { name: 'fixture', version: '1.0.0', type: 'module', dependencies: { zod: '4.6.7' }, devDependencies: { vitest: '5.0.5' } };

describe('check-deps-list', () => {
  const layout = {
    'src/DEPS.list': '[*]\n./tools/\n./utils/\n',
    'src/tools/DEPS.list': '[*]\n../utils/\n',
    'src/utils/DEPS.list': '[*]\n',
    'src/tab.ts': 'export class Tab {}\n',
    'src/utils/log.ts': 'export const log = 1;\n',
    'src/tools/a.ts': 'export const a = 1;\n',
  };

  test('allows listed directories, own directory and type-only imports', () => {
    const result = run('check-deps-list.mjs', project({ ...layout, 'src/tools/b.ts': "import { log } from '../utils/log.js';\nimport { a } from './a.js';\nimport type { Tab } from '../tab.js';\nexport const b: Tab | number = log + a;\n" }));
    assert.equal(result.status, 0, result.output);
  });

  test('rejects a value import the nearest DEPS.list does not list, and names the rule', () => {
    const result = run('check-deps-list.mjs', project({ ...layout, 'src/tools/b.ts': "import { Tab } from '../tab.js';\nexport const b = new Tab();\n" }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src\/tools\/b\.ts:1 imports src\/tab\.ts; src\/tools\/DEPS\.list allows \.\.\/utils\//);
  });

  test('treats a re-export and a dynamic import as value imports', () => {
    const result = run('check-deps-list.mjs', project({ ...layout, 'src/utils/b.ts': "export { a } from '../tools/a.js';\nexport const load = () => import('../tab.js');\n" }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src\/utils\/b\.ts:1 imports src\/tools\/a\.ts/);
    assert.match(result.output, /src\/utils\/b\.ts:2 imports src\/tab\.ts/);
  });

  test('treats inline type-only imports and re-exports as value imports under verbatimModuleSyntax', () => {
    const result = run('check-deps-list.mjs', project({ ...layout, 'src/tools/b.ts': "import { type Tab } from '../tab.js';\nexport { type Tab as Other } from '../tab.js';\nexport const b: Tab | undefined = undefined;\n" }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src\/tools\/b\.ts:1 imports src\/tab\.ts/);
    assert.match(result.output, /src\/tools\/b\.ts:2 imports src\/tab\.ts/);
  });

  test('a [file] section adds an exception for that file only', () => {
    const files = { ...layout, 'src/tools/DEPS.list': '[*]\n../utils/\n[b.ts]\n../tab.js\n', 'src/tools/b.ts': "import { Tab } from '../tab.js';\nexport const b = new Tab();\n", 'src/tools/c.ts': "import { Tab } from '../tab.js';\nexport const c = new Tab();\n" };
    const result = run('check-deps-list.mjs', project(files));
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.output, /b\.ts:1/);
    assert.match(result.output, /src\/tools\/c\.ts:1 imports src\/tab\.ts/);
  });

  test('checks generated sibling directory names against directory, subtree and single-file exceptions', () => {
    fc.assert(fc.property(fc.stringMatching(/^[a-z]{1,8}$/), fc.stringMatching(/^[a-z]{1,5}$/), (name, extra) => {
      const base = './' + name;
      const child = 'src/' + name;
      const sibling = child + '-' + extra;
      const files = {
        'src/DEPS.list': '[*]\n' + base + '/**\n[b.ts]\n' + base + '-' + extra + '/secret.js\n',
        [child + '/nested/ok.ts']: 'export const ok = 1;',
        [sibling + '/secret.ts']: 'export const secret = 2;',
      };
      const source = "export { ok } from '" + base + "/nested/ok.js';\nexport { secret } from '" + base + '-' + extra + "/secret.js';\n";
      const result = run('check-deps-list.mjs', project({ ...files, 'src/a.ts': source, 'src/b.ts': source }));
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /src\/a\.ts:2 imports/);
      assert.doesNotMatch(result.output, /src\/a\.ts:1 imports|src\/b\.ts:\d+ imports/);
    }), { numRuns: 3 });
  });

  test('a dir/** entry allows that subtree, not a sibling directory sharing its prefix', () => {
    const files = {
      ...layout,
      'src/tools/DEPS.list': '[*]\n../utils/**\n',
      'src/utils/deep/x.ts': 'export const x = 1;\n',
      'src/utils-extra/y.ts': 'export const y = 1;\n',
      'src/tools/b.ts': "import { x } from '../utils/deep/x.js';\nimport { y } from '../utils-extra/y.js';\nexport const b = x + y;\n",
    };
    const result = run('check-deps-list.mjs', project(files));
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.output, /b\.ts:1/);
    assert.match(result.output, /src\/tools\/b\.ts:2 imports src\/utils-extra\/y\.ts/);
  });

  test('reports an entry that matches nothing', () => {
    const result = run('check-deps-list.mjs', project({ ...layout, 'src/tools/DEPS.list': '[*]\n../utils/\n../gone/\n' }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src\/tools\/DEPS\.list: entry \.\.\/gone\/ matches nothing/);
  });
});

describe('check-runtime-deps', () => {
  test('passes declared dependencies, builtins and type-only devDependency imports', () => {
    const result = run('check-runtime-deps.mjs', project({ 'src/a.ts': "import { z } from 'zod';\nimport { join } from 'node:path';\nimport type { Mock } from 'vitest';\nexport const a = [z, join] as unknown as Mock;\n" }));
    assert.equal(result.status, 0, result.output);
  });

  test('rejects a runtime import of a devDependency', () => {
    const result = run('check-runtime-deps.mjs', project({ 'src/a.ts': "import { vi } from 'vitest';\nexport const a = vi;\n" }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src[\\/]a\.ts:1: vitest is only a devDependency/);
  });

  test('rejects inline type-only imports and re-exports of a devDependency under verbatimModuleSyntax', () => {
    const source = "import { type Mock } from 'vitest';\nexport { type Mock as Other } from 'vitest';\nexport const a: Mock | undefined = undefined;\n";
    const result = run('check-runtime-deps.mjs', project({ 'src/a.ts': source }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src[\\/]a\.ts:1: vitest is only a devDependency/);
    assert.match(result.output, /src[\\/]a\.ts:2: vitest is only a devDependency/);
    const erased = run('check-runtime-deps.mjs', project({ 'src/a.ts': source, 'tsconfig.json': tsconfigWithoutVerbatim }));
    assert.equal(erased.status, 0, erased.output);
  });

  test('reports exactly the import forms emitted at runtime in both compiler modes', () => {
    const forms = [
      ["import type { Mock } from 'vitest';", 'never'],
      ["export type { Mock } from 'vitest';", 'never'],
      ["import { type Mock as A } from 'vitest';", 'verbatim'],
      ["export { type Mock as B } from 'vitest';", 'verbatim'],
      ["import 'vitest';", 'always'],
      ["export * from 'vitest';", 'always'],
      ["const p = import('vitest');", 'always'],
      ["const r = require('vitest');", 'always'],
    ];
    for (const verbatim of [true, false]) {
      const files = { 'src/a.ts': forms.map(([source]) => source).join('\n'), 'tsconfig.json': verbatim ? tsconfig : tsconfigWithoutVerbatim };
      const result = run('check-runtime-deps.mjs', project(files));
      const expected = forms.flatMap(([, kind], i) => kind === 'always' || (kind === 'verbatim' && verbatim) ? [i + 1] : []);
      assert.equal(result.status, 1, result.output);
      assert.deepEqual([...result.output.matchAll(/src[\\/]a\.ts:(\d+): vitest is only a devDependency/g)].map(match => Number(match[1])), expected);
    }
  });

  test('rejects an undeclared package reached through a subpath', () => {
    const result = run('check-runtime-deps.mjs', project({ 'src/a.ts': "import x from 'playwright-core/lib/coreBundle';\nexport const a = x;\n" }));
    assert.equal(result.status, 1);
    assert.match(result.output, /playwright-core\/lib\/coreBundle is not declared/);
  });
});

describe('check-pinned-deps', () => {
  test('checks aliased and ordinary registry versions alike in every dependency section', () => {
    const entry = fc.record({
      section: fc.constantFrom('dependencies', 'optionalDependencies', 'devDependencies'),
      alias: fc.boolean(), range: fc.constantFrom('', '^', '~'), patch: fc.nat(100),
    });
    fc.assert(fc.property(fc.array(entry, { minLength: 1, maxLength: 8 }), entries => {
      const deps = { dependencies: {}, optionalDependencies: {}, devDependencies: {} };
      const expected = [];
      for (const [i, { section, alias, range, patch }] of entries.entries()) {
        const name = `dep-${i}`;
        const spec = `${alias ? 'npm:@fixture/pkg@' : ''}${range}1.0.${patch}`;
        deps[section][name] = spec;
        if (range)
          expected.push(`${section}.${name} must be pinned, found ${spec}`);
      }
      const result = run('check-pinned-deps.mjs', project({}, { ...manifest, ...deps }));
      assert.equal(result.status, expected.length ? 1 : 0, result.output);
      const actual = [...result.output.matchAll(/package\.json: (.*)/g)].map(match => match[1]);
      assert.deepEqual(actual.sort(), expected.sort());
    }), { numRuns: 12 });
  });

  test('passes exact versions and non-registry specifiers', () => {
    const result = run('check-pinned-deps.mjs', project({}, { ...manifest, devDependencies: { local: 'file:../local', aliased: 'npm:zod@4.6.7' } }));
    assert.equal(result.status, 0, result.output);
  });

  test('rejects a range', () => {
    const result = run('check-pinned-deps.mjs', project({}, { ...manifest, dependencies: { zod: '^4.6.7' } }));
    assert.equal(result.status, 1);
    assert.match(result.output, /dependencies\.zod must be pinned, found \^4\.6\.7/);
  });
});

describe('check-lockfile-commit', () => {
  const lock = packages => JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages });
  const native = { 'node_modules/binding-linux-x64-gnu': { version: '1.0.0', optional: true, os: ['linux'], cpu: ['x64'], libc: ['glibc'] } };

  test('ignores commits that do not stage package-lock.json', () => {
    const cwd = repository(lock(native));
    stage(cwd, 'README.md', 'docs\n');
    assert.equal(run('check-lockfile-commit.mjs', cwd).status, 0);
  });

  test('blocks a staged lockfile change unless ALLOW_LOCKFILE_CHANGE is set', () => {
    const cwd = repository(lock(native));
    stage(cwd, 'package-lock.json', lock({ ...native, 'node_modules/zod': { version: '4.6.7' } }));
    const blocked = run('check-lockfile-commit.mjs', cwd);
    assert.equal(blocked.status, 1);
    assert.match(blocked.output, /added zod@4\.6\.7/);
    assert.equal(run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 0);
  });

  test('blocks dropped platform fields even when ALLOW_LOCKFILE_CHANGE is set', () => {
    const cwd = repository(lock(native));
    const withoutLibc = { version: '1.0.0', optional: true, os: ['linux'], cpu: ['x64'] };
    stage(cwd, 'package-lock.json', lock({ 'node_modules/binding-linux-x64-gnu': withoutLibc }));
    const result = run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' });
    assert.equal(result.status, 1);
    assert.match(result.output, /binding-linux-x64-gnu lost "libc"/);
  });

  test('accepts a platform-specific package update exactly when none of its platform fields are dropped', () => {
    const fields = { os: ['linux'], cpu: ['x64'], libc: ['musl'] };
    const packagePath = 'node_modules/@fixture/native';
    const cwd = repository(lock({ [packagePath]: { version: '1.0.0', ...fields } }));
    // There are only eight possible field subsets; run every one.
    for (let mask = 0; mask < 8; mask++) {
      const retained = Object.keys(fields).filter((_, index) => (mask & (1 << index)) !== 0);
      const entry = Object.fromEntries(retained.map(field => [field, fields[field]]));
      stage(cwd, 'package-lock.json', lock({ [packagePath]: { version: '1.1.0', ...entry } }));
      const result = run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' });
      assert.equal(result.status, retained.length === 3 ? 0 : 1, result.output);
      for (const field of Object.keys(fields))
        assert.equal(result.output.includes(`${packagePath} lost "${field}"`), !retained.includes(field), result.output);
    }
  });

  test('distinguishes absent, malformed and unreadable committed locks from a valid base before allowing a staged replacement', () => {
    for (const state of ['no HEAD', 'no committed lock', 'malformed', 'missing blob', 'valid']) {
      const cwd = ['no HEAD', 'no committed lock'].includes(state) ? project({}) : repository(state === 'malformed' ? '{"bad":' : lock(native));
      if (state === 'no HEAD' || state === 'no committed lock') {
        execFileSync('git', ['init', '-q'], { cwd });
        if (state === 'no committed lock')
          execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-verify', '--no-gpg-sign', '-qm', 'base'], { cwd });
      } else if (state === 'missing blob') {
        const blob = execFileSync('git', ['rev-parse', 'HEAD:package-lock.json'], { cwd, encoding: 'utf8' }).trim();
        rmSync(join(cwd, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
      }
      for (const malformed of [true, false]) {
        const staged = malformed ? '{' : lock({ ...native, 'node_modules/new': { version: '2.0.0' } });
        stage(cwd, 'package-lock.json', staged);
        // The working copy is not the candidate being committed.
        writeFileSync(join(cwd, 'package-lock.json'), malformed ? lock(native) : '{');
        const result = run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: 'yes' });
        const badHead = state === 'malformed' || state === 'missing blob';
        assert.equal(result.status, badHead || malformed ? 1 : 0, state + ': ' + result.output);
        if (badHead || malformed)
          assert.match(result.output, badHead ? /at HEAD cannot be read/ : /staged package-lock.json cannot be read/);
      }
    }
  });

  test('rejects a staged or committed lockfile that is not JSON, and allows deleting the lockfile', () => {
    const malformed = repository(lock(native));
    stage(malformed, 'package-lock.json', '{ "packages": ');
    const result = run('check-lockfile-commit.mjs', malformed, { ALLOW_LOCKFILE_CHANGE: '1' });
    assert.equal(result.status, 1);
    assert.match(result.output, /cannot be read as JSON/);

    const corruptBase = repository('{ "packages": ');
    stage(corruptBase, 'package-lock.json', lock(native));
    const unreadableBase = run('check-lockfile-commit.mjs', corruptBase, { ALLOW_LOCKFILE_CHANGE: '1' });
    assert.equal(unreadableBase.status, 1);
    assert.match(unreadableBase.output, /at HEAD cannot be read as JSON/);

    const missingBlob = repository(lock(native));
    const blob = execFileSync('git', ['rev-parse', 'HEAD:package-lock.json'], { cwd: missingBlob, encoding: 'utf8' }).trim();
    rmSync(join(missingBlob, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    stage(missingBlob, 'package-lock.json', lock({ ...native, 'node_modules/zod': { version: '4.6.7' } }));
    assert.equal(run('check-lockfile-commit.mjs', missingBlob, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 1);

    const firstCommit = project({});
    execFileSync('git', ['init', '-q'], { cwd: firstCommit });
    stage(firstCommit, 'package-lock.json', lock(native));
    assert.equal(run('check-lockfile-commit.mjs', firstCommit, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 0);

    const removed = repository(lock(native));
    execFileSync('git', ['rm', '-q', 'package-lock.json'], { cwd: removed });
    assert.equal(run('check-lockfile-commit.mjs', removed, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 0);
  });
});

test('every locked re2 and fsevents version has its own npm install approval', () => {
  const { allowScripts } = JSON.parse(readFileSync(join(scripts, '../package.json'), 'utf8'));
  const { packages } = JSON.parse(readFileSync(join(scripts, '../package-lock.json'), 'utf8'));
  for (const [path, entry] of Object.entries(packages)) {
    const name = entry.name ?? path.split('node_modules/').at(-1);
    if (name === 're2' || name === 'fsevents') {
      const key = name + '@' + entry.version;
      assert.equal(allowScripts[key], true, key);
    }
  }
});

test('history replay distinguishes silent failures on either revision from reported violations', () => {
  const runner = readFileSync(join(scripts, '../bench/checks-history.mjs'), 'utf8');
  const checks = {
    'pinned-deps': { output: '', status: 1 },
    'runtime-deps': { output: '  \n', status: 2 },
    'deps-list': { output: '  src/a.ts:1 reports a finding\n', status: 1 },
  };
  const files = { 'src/phase': 'ok', 'bench/checks-history.mjs': runner };
  for (const [name, { output, status }] of Object.entries(checks)) {
    files['scripts/check-' + name + '.mjs'] = `
      import { readFileSync } from 'node:fs';
      if (readFileSync('src/phase', 'utf8') === 'failed') {
        process.stderr.write(${JSON.stringify(output)});
        process.exitCode = ${status};
      }`;
  }
  const cwd = project(files);
  execFileSync('git', ['init', '-q'], { cwd });
  for (const phase of ['ok', 'failed', 'recovered']) {
    writeFileSync(join(cwd, 'src/phase'), phase);
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '--no-gpg-sign', '-m', phase], { cwd });
  }
  const output = execFileSync(process.execPath, ['bench/checks-history.mjs', '--range', 'HEAD~2..HEAD'], { cwd, encoding: 'utf8' });
  const [failure, recovery] = output.trim().split('\n').map(line => JSON.parse(line).checks);
  for (const [name, status] of [['pinned-deps', 1], ['runtime-deps', 2]]) {
    const error = `exited ${status} with no output`;
    assert.deepEqual(failure[name], { skipped: 'check failed to run', error });
    assert.deepEqual(recovery[name], { skipped: 'check failed to run on the base', error });
  }
  assert.deepEqual(failure['deps-list'].introduced, ['src/a.ts reports a finding']);
  assert.deepEqual(recovery['deps-list'].removed, ['src/a.ts reports a finding']);
});

test('coverage rejects passing tests that miss any of the four documented thresholds', () => {
  const cwd = project({
    'src/covered.ts': 'export const covered = () => true;\nexport function untested(value) {\n  return value ? 1 : 2;\n}\n',
    'covered.test.ts': "import { covered } from './src/covered.ts';\nit('passes', () => expect(covered()).toBe(true));",
  });
  const result = spawnSync(process.execPath, [
    join(scripts, '../node_modules/vitest/vitest.mjs'), 'run', '--root', cwd,
    '--config', join(scripts, '../vitest.config.ts'), '--coverage', '--coverage.reporter=text',
  ], { cwd: dirname(scripts), encoding: 'utf8' });
  const output = result.stderr + result.stdout;
  assert.equal(result.status, 1, output);
  for (const metric of ['lines', 'functions', 'branches', 'statements'])
    assert.match(output, new RegExp(String.raw`Coverage for ${metric} .* does not meet global threshold \(90%\)`), output);
});

function repository(lockfile) {
  const cwd = project({ 'package-lock.json': lockfile });
  const git = args => execFileSync('git', args, { cwd, stdio: 'ignore' });
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--no-verify', '--no-gpg-sign', '-m', 'base']);
  return cwd;
}

function stage(cwd, path, content) {
  writeFileSync(join(cwd, path), content);
  execFileSync('git', ['add', path], { cwd });
}

function project(files, packageJson = manifest) {
  const directory = mkdtempSync(join(tmpdir(), 'scanner-checks-'));
  fixtures.push(directory);
  for (const [path, content] of Object.entries({ 'tsconfig.json': tsconfig, 'package.json': JSON.stringify(packageJson), ...files })) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  return directory;
}

function run(script, cwd, env = {}) {
  const result = spawnSync(process.execPath, [join(scripts, script)], { cwd, encoding: 'utf8', env: { ...process.env, ALLOW_LOCKFILE_CHANGE: '', ...env } });
  return { status: result.status, output: result.stdout + result.stderr };
}
