import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { findAliasedImports, readImportAliases } from './importAliases.mjs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('every npm registry entry identifies the current scanner release', () => {
  const registry = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  assert.equal(registry.name, manifest.mcpName);
  assert.equal(registry.version, manifest.version);
  const npmPackages = registry.packages.filter(pkg => pkg.registryType === 'npm');
  assert.ok(npmPackages.length);
  for (const pkg of npmPackages) {
    assert.equal(pkg.identifier, manifest.name);
    assert.equal(pkg.version, manifest.version);
  }
});

const files = packedFiles();

test('every public root entrypoint and CLI alias ships in the npm package', () => {
  const entry = manifest.exports['.'];
  for (const alias of ['mcp-accessibility-scanner', 'mcp-server-playwright'])
    assert.equal(manifest.bin[alias], 'cli.js');
  for (const target of [entry.default, entry.types, manifest.exports['./package.json'], './config.d.ts', ...Object.values(manifest.bin)])
    assert.ok(files.has(target.replace(/^\.\//, '')), `Not shipped: ${target}`);
  for (const filename of [...files].filter(file => file.endsWith('.d.ts')))
    assert.ok(!readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8').startsWith('#!'), `Executable header in ${filename}`);
  for (const [name, dependency] of Object.entries(manifest.dependencies)) {
    assert.notEqual(name, manifest.name, 'package must not depend on itself');
    assert.doesNotMatch(dependency, /^(file|link):/);
  }
});

test('no shipped module imports through an alias that only TypeScript resolves', async () => {
  assert.ok(files.has('lib/index.js'), 'Missing compiled package. Run bun run build first.');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const built = [...files].flatMap(file => /^lib\/.*\.js$/.test(file) ? [join(root, file)] : []);
  const { aliases } = await readImportAliases(join(root, 'tsconfig.json'));
  assert.deepEqual((await findAliasedImports(aliases, built)).map(({ file, line, specifier }) => `${relative(root, file)}:${line}: ${specifier}`), []);
});

test('the Docker build stage uses the Bun version that packageManager pins', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const [, version] = /^FROM oven\/bun:([^@\s]+)@sha256:/m.exec(dockerfile) ?? [];
  assert.equal(`bun@${version}`, manifest.packageManager);
});

test('a typed package consumer gets the same connection API as the implementation', () => {
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)),
    '--project', 'scripts/fixtures/tsconfig.json',
  ], { cwd: new URL('../', import.meta.url), stdio: 'inherit' });
});

function packedFiles() {
  const args = ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json'];
  const options = { cwd: new URL('../', import.meta.url), encoding: 'utf8' };
  // npm publishes the package, so npm packs it here. Under `bun run`, npm_execpath is the bun binary instead.
  const npmCli = /npm-cli\.js$/.test(process.env.npm_execpath ?? '') ? process.env.npm_execpath : undefined;
  const output = npmCli
    ? execFileSync(process.execPath, [npmCli, ...args], options)
    : execFileSync('npm', args, { ...options, shell: process.platform === 'win32' });
  // npm 12 keys records by package name; earlier npm versions return an array.
  const [pack] = Object.values(JSON.parse(output));
  return new Set(pack.files.map(file => file.path));
}
