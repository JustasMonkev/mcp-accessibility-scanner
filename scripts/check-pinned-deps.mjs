import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';

const dependencySections = ['dependencies', 'devDependencies', 'optionalDependencies'];
const exactVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ignoredDirectories = new Set(['.git', 'coverage', 'lib', 'node_modules', 'worktrees']);

const failures = [];
for (const file of projectFiles(collectPackageJsonFiles('.')).sort()) {
  const packageJson = JSON.parse(readFileSync(file, 'utf8'));
  for (const section of dependencySections) {
    for (const [name, specifier] of Object.entries(packageJson[section] ?? {})) {
      if (isNonRegistrySpecifier(specifier) || exactVersionPattern.test(versionOf(specifier)))
        continue;
      failures.push(`${file}: ${section}.${name} must be pinned, found ${specifier}`);
    }
  }
}

if (failures.length > 0) {
  console.error('Registry dependencies must use exact versions:');
  for (const failure of failures)
    console.error(`  ${failure}`);
  console.error('Fix: set the version bun.lock resolved (bun pm ls), then run `bun install --lockfile-only`.');
  process.exit(1);
}
console.log('Registry dependencies are pinned.');

function collectPackageJsonFiles(directory) {
  const files = [];
  const entries = readdirSync(directory, { withFileTypes: true });
  // Nested checkouts have their own manifests and dependency policies.
  if (directory !== '.' && entries.some(entry => entry.name === '.git'))
    return files;
  for (const entry of entries) {
    if (directory === '.' && entry.name === 'tmp')
      continue;
    if (entry.isDirectory() && !ignoredDirectories.has(entry.name))
      files.push(...collectPackageJsonFiles(join(directory, entry.name)));
    else if (entry.isFile() && entry.name === 'package.json')
      files.push(join(directory, entry.name));
  }
  return files;
}

// Untracked folders are the user's own files. An unpacked archive has no tracked files, so all of it counts.
function projectFiles(files) {
  const { stdout } = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const tracked = new Set((stdout ?? '').split('\0').filter(Boolean).map(file => normalize(file)));
  return tracked.size ? files.filter(file => tracked.has(file)) : files;
}

function isNonRegistrySpecifier(specifier) {
  return /^(?:workspace:|file:|link:|portal:|git\+|github:|git:|https?:|ssh:)/.test(specifier);
}

// `npm:name@1.2.3` aliases carry their version after the last `@`.
function versionOf(specifier) {
  if (!specifier.startsWith('npm:'))
    return specifier;
  const target = specifier.slice('npm:'.length);
  const separator = target.lastIndexOf('@');
  return separator <= 0 ? specifier : target.slice(separator + 1);
}
