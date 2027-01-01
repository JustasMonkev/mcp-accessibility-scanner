import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import fc from 'fast-check';
import { installScriptProblems, parseBunLock, trustedDependencyProblems } from './bunLock.mjs';

const scripts = dirname(fileURLToPath(import.meta.url));
const fixtures = [];
after(() => fixtures.forEach(directory => rmSync(directory, { recursive: true, force: true })));

const compilerOptions = { module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, verbatimModuleSyntax: true, noEmit: true };
const tsconfig = JSON.stringify({ compilerOptions, include: ['src'] });
const tsconfigWithoutVerbatim = JSON.stringify({ compilerOptions: { ...compilerOptions, verbatimModuleSyntax: false }, include: ['src'] });
const tsconfigWithAlias = JSON.stringify({ compilerOptions: { ...compilerOptions, rootDir: 'src', outDir: 'lib', paths: { '@/*': ['./src/*.ts'] } }, include: ['src'] });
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

  test('checks re-exports, dynamic imports and external import-equals declarations', () => {
    const source = "export { a } from '../tools/a.js';\nexport const load = () => import('../tab.js');\nimport tab = require('../tab.js');\nimport type types = require('../tab.js');\nexport const page: types.Tab = new tab.Tab();\n";
    const result = run('check-deps-list.mjs', project({ ...layout, 'src/utils/b.ts': source }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src\/utils\/b\.ts:1 imports src\/tools\/a\.ts/);
    assert.match(result.output, /src\/utils\/b\.ts:2 imports src\/tab\.ts/);
    assert.match(result.output, /src\/utils\/b\.ts:3 imports src\/tab\.ts/);
    assert.doesNotMatch(result.output, /src\/utils\/b\.ts:4 imports/);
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

  test('reports an entry that matches nothing', () => {
    const result = run('check-deps-list.mjs', project({ ...layout, 'src/tools/DEPS.list': '[*]\n../utils/\n../gone/\n' }));
    assert.equal(result.status, 1);
    assert.match(result.output, /src\/tools\/DEPS\.list: entry \.\.\/gone\/ matches nothing/);
  });

  test('applies the same rules to an aliased import as to the relative path it stands for', () => {
    const aliased = { ...layout, 'tsconfig.json': tsconfigWithAlias };
    const allowed = run('check-deps-list.mjs', project({ ...aliased, 'src/tools/b.ts': "import { log } from '@/utils/log';\nimport { a } from '@/tools/a';\nimport type { Tab } from '@/tab';\nexport const b: Tab | number = log + a;\n" }));
    assert.equal(allowed.status, 0, allowed.output);
    const rejected = run('check-deps-list.mjs', project({ ...aliased, 'src/tools/b.ts': "import { log } from '@/utils/log';\nimport { Tab } from '@/tab';\nexport const load = () => import('@/tab');\nexport const b = [log, Tab];\n" }));
    assert.equal(rejected.status, 1);
    assert.deepEqual(rejected.output.match(/^ {2}src.*/gm), [
      '  src/tools/b.ts:2 imports src/tab.ts; src/tools/DEPS.list allows ../utils/',
      '  src/tools/b.ts:3 imports src/tab.ts; src/tools/DEPS.list allows ../utils/',
    ]);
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
      ["import v = require('vitest'); export const api = v;", 'always'],
      ["import type types = require('vitest');", 'never'],
      ['import alias = v.vi;', 'never'],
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

  test('takes a specifier for a source file only when it matches a tsconfig.json paths alias', () => {
    const files = { 'src/log.ts': 'export const log = 1;\n', 'src/a.ts': "import { log } from '@/log';\nimport scoped from '@scope/pkg';\nexport const a = [log, scoped];\n" };
    const aliased = run('check-runtime-deps.mjs', project({ ...files, 'tsconfig.json': tsconfigWithAlias }));
    assert.equal(aliased.status, 1);
    assert.deepEqual(aliased.output.match(/^ {2}src.*/gm)?.map(line => line.split(' ')[3]), ['@scope/pkg']);
    // Without the alias, Node.js would look for a package named `@/log`.
    const plain = run('check-runtime-deps.mjs', project(files));
    assert.deepEqual(plain.output.match(/^ {2}src.*/gm)?.map(line => line.split(' ')[3]), ['@/log', '@scope/pkg']);
  });
});

describe('rewrite-import-aliases', () => {
  const built = files => project({ 'tsconfig.json': tsconfigWithAlias, 'lib/tab.js': 'export class Tab {}\n', 'lib/utils/log.js': 'export const log = 1;\n', ...files });
  // A regular expression, a template, a string and a comment hold text that only looks like an aliased import.
  const lookAlikes = "const text = [/'@\\/tab'/, `import '@/tab' ${1}`, \"import('@/tab')\", '@/tab'];\n// import '@/tab';\n";

  test('rewrites each import form to the relative .js path and nothing else, and a second run changes nothing', () => {
    const cwd = built({
      'lib/tools/b.js': 'export const b = 2;\n',
      'lib/tools/a.js': "/* žodis */ import { log } from '@/utils/log';\nimport '@/tab';\nexport { Tab } from \"@/tab\";\nexport * from '@/tools/b';\nimport scoped from '@scope/pkg';\nexport const load = () => [scoped, log, import('@/tools/page/c'), import(`@/tab`)];\n" + lookAlikes,
      'lib/tools/page/c.js': "import { b } from '@/tools/b';\nexport const c = b;\n",
    });
    const expected = "/* žodis */ import { log } from '../utils/log.js';\nimport '../tab.js';\nexport { Tab } from \"../tab.js\";\nexport * from './b.js';\nimport scoped from '@scope/pkg';\nexport const load = () => [scoped, log, import('./page/c.js'), import(`../tab.js`)];\n" + lookAlikes;
    for (const output of [/Rewrote 7 aliased imports in 2 files under lib\//, /^$/]) {
      const result = run('rewrite-import-aliases.mjs', cwd);
      assert.equal(result.status, 0, result.output);
      assert.match(result.output, output);
      assert.equal(readFileSync(join(cwd, 'lib/tools/a.js'), 'utf8'), expected);
      assert.equal(readFileSync(join(cwd, 'lib/tools/page/c.js'), 'utf8'), "import { b } from '../b.js';\nexport const c = b;\n");
    }
  });

  test('keeps source map columns aligned after multiple dynamic imports on one line', () => {
    const source = "const load = () => [import('@/tab'), import('@/utils/log')];";
    const columns = text => [text.indexOf('import'), text.lastIndexOf('import'), text.indexOf(']')];
    const original = columns(source).map(column => [column, 0, 0, column]);
    const cwd = built({
      'lib/a.js': source,
      'lib/a.js.map': JSON.stringify({ version: 3, sources: ['../src/a.ts'], names: [], mappings: encode([original]) }),
    });
    const result = run('rewrite-import-aliases.mjs', cwd);
    assert.equal(result.status, 0, result.output);
    const expected = "const load = () => [import('./tab.js'), import('./utils/log.js')];";
    assert.equal(readFileSync(join(cwd, 'lib/a.js'), 'utf8'), expected);
    const map = JSON.parse(readFileSync(join(cwd, 'lib/a.js.map'), 'utf8'));
    assert.deepEqual(decode(map.mappings), [columns(expected).map((column, index) => [column, ...original[index].slice(1)])]);
  });

  test('fails and changes no file when an alias names a file the build did not write', () => {
    const source = "import { log } from '@/utils/log';\nimport { gone } from '@/utils/gone';\nexport const a = [log, gone];\n";
    const cwd = built({ 'lib/a.js': source });
    const result = run('rewrite-import-aliases.mjs', cwd);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /lib\/a\.js:2: @\/utils\/gone names src\/utils\/gone\.ts, which the build does not write to lib\//);
    assert.equal(readFileSync(join(cwd, 'lib/a.js'), 'utf8'), source);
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

  test('checks nested packages but not scratch copies or separate checkouts', () => {
    const unpinned = JSON.stringify({ dependencies: { example: '^1.0.0' } });
    const result = run('check-pinned-deps.mjs', project({
      'packages/example/package.json': unpinned,
      'tmp/copy/package.json': unpinned,
      'external/checkout/.git': 'gitdir: ../git',
      'external/checkout/package.json': unpinned,
    }));
    assert.equal(result.status, 1);
    assert.match(result.output, /packages.*example.*package\.json/);
    assert.doesNotMatch(result.output, /copy|checkout/);
  });

  test('leaves folders git does not track to the user, until they are staged', () => {
    const cwd = repository({});
    mkdirSync(join(cwd, 'demo-site'));
    const manifestPath = 'demo-site/package.json';
    const unpinned = JSON.stringify({ dependencies: { example: '^1.0.0' } });
    writeFileSync(join(cwd, manifestPath), unpinned);
    assert.equal(run('check-pinned-deps.mjs', cwd).status, 0);
    stage(cwd, manifestPath, unpinned);
    assert.equal(run('check-pinned-deps.mjs', cwd).status, 1);
  });
});

describe('check-lockfile-commit', () => {
  // Bun ends every entry with a comma, the last one too.
  const lock = packages => '{\n  "lockfileVersion": 2,\n  "packages": {\n' + Object.entries(packages).map(([path, entry]) => `    ${JSON.stringify(path)}: ${JSON.stringify(entry)},\n`).join('\n') + '  },\n}\n';
  const locked = (id, metadata = {}, integrity = 'sha512-' + id) => [id, '', metadata, integrity];
  const native = { 'binding-linux-x64-gnu': locked('binding-linux-x64-gnu@1.0.0', { os: 'linux', cpu: 'x64', libc: 'glibc' }) };

  test('ignores commits that do not stage bun.lock', () => {
    const cwd = repository({ 'bun.lock': lock(native) });
    stage(cwd, 'README.md', 'docs\n');
    assert.equal(run('check-lockfile-commit.mjs', cwd).status, 0);
  });

  test('blocks a staged lockfile change unless ALLOW_LOCKFILE_CHANGE is set', () => {
    const cwd = repository({ 'bun.lock': lock({ ...native, 'eslint/espree': locked('espree@11.2.0'), 'ws': locked('ws@8.23.0') }) });
    stage(cwd, 'bun.lock', lock({
      'binding-linux-x64-gnu': locked('binding-linux-x64-gnu@1.0.0', { os: 'linux', cpu: 'x64', libc: 'glibc' }, 'sha512-other'),
      'eslint/espree': locked('espree@11.3.0'),
      'zod': locked('zod@4.6.7'),
    }));
    const blocked = run('check-lockfile-commit.mjs', cwd);
    assert.equal(blocked.status, 1);
    assert.deepEqual(blocked.output.match(/^ {2}- (added|removed|changed) .*/gm), [
      '  - changed binding-linux-x64-gnu@1.0.0 metadata',
      '  - changed espree@11.2.0 -> espree@11.3.0',
      '  - removed ws@8.23.0',
      '  - added zod@4.6.7',
    ]);
    assert.equal(run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 0);
  });

  test('accepts a platform-specific package update exactly when none of its platform fields are dropped', () => {
    const fields = { os: 'linux', cpu: 'x64', libc: 'musl' };
    const packagePath = '@fixture/native';
    const cwd = repository({ 'bun.lock': lock({ [packagePath]: locked('@fixture/native@1.0.0', fields) }) });
    // There are only eight possible field subsets; run every one.
    for (let mask = 0; mask < 8; mask++) {
      const retained = Object.keys(fields).filter((_, index) => (mask & (1 << index)) !== 0);
      const entry = Object.fromEntries(retained.map(field => [field, fields[field]]));
      stage(cwd, 'bun.lock', lock({ [packagePath]: locked('@fixture/native@1.1.0', entry) }));
      const result = run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' });
      assert.equal(result.status, retained.length === 3 ? 0 : 1, result.output);
      for (const field of Object.keys(fields))
        assert.equal(result.output.includes(`${packagePath} lost "${field}"`), !retained.includes(field), result.output);
    }
  });

  test('rejects a platform field that becomes "none", which Bun never installs, unless it already was', () => {
    const riscv = { os: 'linux', cpu: 'none', libc: 'glibc' };
    const cwd = repository({ 'bun.lock': lock({ ...native, 'binding-linux-riscv64-gnu': locked('binding-linux-riscv64-gnu@1.0.0', riscv) }) });
    const update = metadata => lock({ 'binding-linux-x64-gnu': locked('binding-linux-x64-gnu@1.1.0', metadata), 'binding-linux-riscv64-gnu': locked('binding-linux-riscv64-gnu@1.1.0', riscv) });
    stage(cwd, 'bun.lock', update({ os: 'linux', cpu: 'x64', libc: 'glibc' }));
    assert.equal(run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 0);
    for (const field of ['os', 'cpu', 'libc']) {
      stage(cwd, 'bun.lock', update({ os: 'linux', cpu: 'x64', libc: 'glibc', [field]: 'none' }));
      const result = run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' });
      assert.equal(result.status, 1, result.output);
      assert.deepEqual(result.output.match(/^ {2}- .*/gm), [`  - binding-linux-x64-gnu changed "${field}" to "none"`]);
    }
  });

  test('distinguishes absent, malformed and unreadable committed locks from a valid base before allowing a staged replacement', () => {
    for (const state of ['no HEAD', 'no committed lock', 'malformed', 'missing blob', 'valid']) {
      const cwd = ['no HEAD', 'no committed lock'].includes(state) ? project({}) : repository({ 'bun.lock': state === 'malformed' ? '{"bad":' : lock(native) });
      if (state === 'no HEAD' || state === 'no committed lock') {
        execFileSync('git', ['init', '-q'], { cwd });
        if (state === 'no committed lock')
          execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-verify', '--no-gpg-sign', '-qm', 'base'], { cwd });
      } else if (state === 'missing blob') {
        const blob = execFileSync('git', ['rev-parse', 'HEAD:bun.lock'], { cwd, encoding: 'utf8' }).trim();
        rmSync(join(cwd, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
      }
      for (const malformed of [true, false]) {
        const staged = malformed ? '{' : lock({ ...native, 'new': locked('new@2.0.0') });
        stage(cwd, 'bun.lock', staged);
        // The working copy is not the candidate being committed.
        writeFileSync(join(cwd, 'bun.lock'), malformed ? lock(native) : '{');
        const result = run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: 'yes' });
        const badHead = state === 'malformed' || state === 'missing blob';
        assert.equal(result.status, badHead || malformed ? 1 : 0, state + ': ' + result.output);
        if (badHead || malformed)
          assert.match(result.output, badHead ? /at HEAD cannot be read/ : /staged bun\.lock cannot be read/);
      }
    }
  });

  test('requires an override to delete or rename the lockfile', () => {
    const removed = repository({ 'bun.lock': lock(native) });
    execFileSync('git', ['rm', '-q', 'bun.lock'], { cwd: removed });
    assert.equal(run('check-lockfile-commit.mjs', removed).status, 1);
    assert.equal(run('check-lockfile-commit.mjs', removed, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 0);

    // A rename removes the lockfile too, though git would list only the new name.
    const moved = repository({ 'bun.lock': lock(native) });
    execFileSync('git', ['mv', 'bun.lock', 'old.lock'], { cwd: moved });
    assert.match(run('check-lockfile-commit.mjs', moved).output, /removed binding-linux-x64-gnu@1\.0\.0/);
  });

  test('rejects a staged package-lock.json whatever the override, and allows removing one', () => {
    const npmLock = JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} });
    for (const files of [{ 'bun.lock': lock(native) }, { 'bun.lock': lock(native), 'package-lock.json': npmLock }]) {
      const cwd = repository(files);
      stage(cwd, 'package-lock.json', npmLock + '\n');
      const result = run('check-lockfile-commit.mjs', cwd, { ALLOW_LOCKFILE_CHANGE: '1' });
      assert.equal(result.status, 1);
      assert.match(result.output, /package-lock\.json is staged, but bun\.lock is the only lockfile/);
    }

    const renamed = repository({ 'bun.lock': lock(native) });
    execFileSync('git', ['mv', 'bun.lock', 'package-lock.json'], { cwd: renamed });
    assert.match(run('check-lockfile-commit.mjs', renamed, { ALLOW_LOCKFILE_CHANGE: '1' }).output, /package-lock\.json is staged/);

    const migration = repository({ 'package-lock.json': npmLock });
    execFileSync('git', ['rm', '-q', 'package-lock.json'], { cwd: migration });
    assert.equal(run('check-lockfile-commit.mjs', migration).status, 0);
    stage(migration, 'bun.lock', lock(native));
    assert.match(run('check-lockfile-commit.mjs', migration).output, /added binding-linux-x64-gnu@1\.0\.0/);
    assert.equal(run('check-lockfile-commit.mjs', migration, { ALLOW_LOCKFILE_CHANGE: '1' }).status, 0);
  });
});

describe('bun.lock', () => {
  test('reads trailing commas as Bun writes them without touching commas inside strings', () => {
    const text = '{\n  "trustedDependencies": ["a", ],\n  "packages": {\n    "a/b": ["b@1.0.0", "", { "bin": { "b": "x,}" }, "os": "linux", }, "sha512-,]\\",]"],\n  },\n}\n';
    assert.deepEqual(parseBunLock(text), {
      packages: { 'a/b': { id: 'b@1.0.0', metadata: { bin: { b: 'x,}' }, os: 'linux' }, source: ['', { bin: { b: 'x,}' }, os: 'linux' }, 'sha512-,]",]'] } },
    });
    assert.throws(() => parseBunLock('{ "packages": { "a": ["a@1.0.0"], }'));
    assert.throws(() => parseBunLock('{ "packages": { "a": "a@1.0.0" } }'), /entry a is not a package/);
  });

  test('distinguishes an empty packages map from missing or malformed containers', () => {
    assert.deepEqual(parseBunLock('{"packages": {},}'), { packages: {} });
    for (const text of ['{}', '{"packages": []}', '{"packages": null}', '{"packages": false}', '{"packages": { , }}', '{"packages": {}, "other": [,]}'])
      assert.throws(() => parseBunLock(text), text);
  });
});

describe('dependency install scripts', () => {
  test('reports each installed script that Bun skips, and a missing trustedDependencies list', () => {
    const files = {
      'node_modules/.bin/hooked': '',
      'node_modules/plain/package.json': '{"scripts":{"prepare":"tsc","test":"vitest"}}',
      'node_modules/hooked/package.json': '{"scripts":{"postinstall":"node fetch.js"}}',
      'node_modules/hooked/node_modules/nested/package.json': '{"scripts":{"preinstall":"a","install":"b"}}',
      'node_modules/@scope/gyp/package.json': '{}',
      'node_modules/@scope/gyp/binding.gyp': '{}',
      'node_modules/@scope/own-build/package.json': '{"scripts":{"install":"make"}}',
      'node_modules/@scope/own-build/binding.gyp': '{}',
    };
    const trusting = trustedDependencies => project(files, { ...manifest, trustedDependencies });
    assert.deepEqual(installScriptProblems(trusting([])).map(problem => problem.split(' that ')[0]).sort(), [
      '@scope/gyp has an install script (node-gyp rebuild)',
      '@scope/own-build has an install script (install)',
      'hooked has an install script (postinstall)',
      'nested has an install script (preinstall, install)',
    ]);
    assert.deepEqual(installScriptProblems(trusting(['hooked', 'nested', '@scope/gyp', '@scope/own-build'])), []);
    // Without the field Bun trusts its built-in list, which no review here has seen.
    assert.match(installScriptProblems(project(files))[0], /package\.json has no trustedDependencies list/);
  });

  test('a trusted package needs a recorded review for every version the lockfile holds', () => {
    const packages = { 'hooked': ['hooked@1.0.0', '', {}, 'sha512-a'], 'app/hooked': ['hooked@2.0.0', '', {}, 'sha512-b'], '@scope/gyp': ['@scope/gyp@3.0.0', '', {}, 'sha512-c'], 'plain': ['plain@1.0.0', '', {}, 'sha512-d'] };
    const trusting = trustedDependencies => project({ 'bun.lock': JSON.stringify({ packages }) }, { ...manifest, trustedDependencies });
    const unreviewed = (directory, reviewed) => trustedDependencyProblems(directory, reviewed).map(problem => problem.split(' ')[0]).sort();
    assert.deepEqual(unreviewed(trusting(['hooked', '@scope/gyp']), ['hooked@1.0.0']), ['@scope/gyp@3.0.0', 'hooked@2.0.0']);
    assert.deepEqual(unreviewed(trusting(['hooked', '@scope/gyp']), ['hooked@1.0.0', 'hooked@2.0.0', '@scope/gyp@3.0.0']), []);
    assert.deepEqual(unreviewed(trusting([]), []), []);
    assert.match(trustedDependencyProblems(project({ 'bun.lock': JSON.stringify({ packages }) }))[0], /package\.json has no trustedDependencies list/);
    assert.equal(run('check-trusted-dependencies.mjs', trusting(['hooked'])).status, 1);
    assert.equal(run('check-trusted-dependencies.mjs', trusting([])).status, 0);
  });

  test('Bun runs no dependency install script that this repository has not approved', () => {
    const repositoryRoot = join(scripts, '..');
    assert.deepEqual(trustedDependencyProblems(repositoryRoot), []);
    assert.deepEqual(installScriptProblems(repositoryRoot), []);
  });
});

describe('agent instructions', () => {
  const root = join(scripts, '..');
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');

  test('CLAUDE.md imports AGENTS.md, because Claude Code does not follow a link', () => {
    assert.equal(readFileSync(join(root, 'CLAUDE.md'), 'utf8').trim(), '@AGENTS.md');
  });

  test('every path AGENTS.md names exists', () => {
    const missing = [];
    for (const line of agents.split('\n')) {
      // `- `src/tools/`: … `page/` …` names folders below src/tools/, at most two levels down.
      const base = line.match(/^- `((?:src|tests)\/(?:[\w-]+\/)*)`/)?.[1];
      const bases = base ? [base, ...readdirSync(join(root, base), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(base, entry.name))] : [];
      for (const [, path] of line.matchAll(/`([\w.-]+(?:\/[\w.-]+)*\/?)`/g)) {
        const isRooted = /^(?:src|tests|scripts|bench|evals|tools|\.codex|node_modules)\//.test(path);
        const isBelowBase = base && /\/$|\.ts$/.test(path);
        if ((isRooted || isBelowBase) && !['', ...bases].some(parent => existsSync(join(root, parent, path))))
          missing.push(path);
      }
    }
    assert.deepEqual(missing, []);
  });

  test('lint covers every tracked code file', { skip: !existsSync(join(root, '.git')) }, () => {
    const linted = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.lint.split(' ');
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(file => /\.[cm]?[jt]sx?$/.test(file));
    const needed = files.map(file => file.includes('/') ? file.split('/')[0] : `*${extname(file)}`);
    assert.deepEqual([...new Set(needed)].filter(argument => !linted.includes(argument)), []);
  });
});

test('history replay rejects invalid options before creating a workspace', () => {
  const missing = join(project({}), 'missing');
  for (const args of [['--jobs', '0'], ['--jobs', '1.5'], ['--jobs', 'nope'], ['--jobs', '9007199254740992'], ['--jobs'], ['--range', '--out'], ['--out', '  ']]) {
    const result = spawnSync(process.execPath, [join(scripts, '../bench/checks-history.mjs'), ...args], {
      encoding: 'utf8', env: { ...process.env, TMPDIR: missing, TEMP: missing, TMP: missing },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /needs a value|--jobs must be a positive safe integer/);
  }
});

test('history replay checks nested manifests and imported files outside src in a literal workspace path', () => {
  const cwd = repository({
    'bench/checks-history.mjs': readFileSync(join(scripts, '../bench/checks-history.mjs')),
    'src/index.ts': "import '../shared.js';",
    'shared.ts': 'export const shared = true;',
    'packages/widget/package.json': JSON.stringify({ dependencies: { widget: '^1.0.0' } }),
  });
  mkdirSync(join(cwd, 'scripts'));
  for (const name of ['check-pinned-deps.mjs', 'check-runtime-deps.mjs', 'check-deps-list.mjs'])
    writeFileSync(join(cwd, 'scripts', name), `import ${JSON.stringify(new URL(name, import.meta.url).href)};`);
  const temp = join(cwd, '$HOME replay');
  mkdirSync(temp);
  const output = execFileSync(process.execPath, ['bench/checks-history.mjs', '--range', 'HEAD', '--jobs', '9007199254740991'], {
    cwd, encoding: 'utf8', env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
  });
  const { checks } = JSON.parse(output);
  assert.deepEqual(checks['pinned-deps'].introduced, [`${join('packages', 'widget', 'package.json')}: dependencies.widget must be pinned`]);
  assert.deepEqual(checks['runtime-deps'].introduced, ["shared.ts is outside tsconfig.json's include but imported by the build"]);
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
    'tests/covered.test.ts': "import { covered } from '../src/covered.ts';\nit('passes', () => expect(covered()).toBe(true));",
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

function repository(files) {
  const cwd = project(files);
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
