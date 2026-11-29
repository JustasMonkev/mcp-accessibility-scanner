import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('every npm registry entry identifies the current scanner release', () => {
  const registry = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  assert.equal(registry.name, manifest.mcpName);
  assert.equal(registry.version, manifest.version);
  const npmPackages = registry.packages.filter(pkg => pkg.registry_type === 'npm');
  assert.ok(npmPackages.length);
  for (const pkg of npmPackages) {
    assert.equal(pkg.identifier, manifest.name);
    assert.equal(pkg.version, manifest.version);
  }
});

test('every public root entrypoint and CLI alias ships in the npm package', () => {
  const args = ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json'];
  const options = { cwd: new URL('../', import.meta.url), encoding: 'utf8' };
  const output = process.env.npm_execpath
    ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], options)
    : execFileSync('npm', args, { ...options, shell: process.platform === 'win32' });
  // npm 12 keys records by package name; earlier npm versions return an array.
  const [pack] = Object.values(JSON.parse(output));
  const files = new Set(pack.files.map(file => file.path));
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

test('a typed package consumer gets the same connection API as the implementation', () => {
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)),
    '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck', '--resolveJsonModule', '--module', 'NodeNext', '--target', 'ESNext',
    'src/external-modules.d.ts', 'scripts/fixtures/public-connection.mts',
  ], { cwd: new URL('../', import.meta.url), stdio: 'inherit' });
});
