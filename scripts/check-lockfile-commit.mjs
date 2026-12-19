import { execFileSync } from 'node:child_process';
import { parseBunLock } from './bunLock.mjs';

const staged = stagedPaths([]);
const deleted = stagedPaths(['--diff-filter=D']);
// `npm install` writes a package-lock.json. Committing it would give npm and Bun separate trees to resolve.
if (staged.includes('package-lock.json') && !deleted.includes('package-lock.json')) {
  console.error('package-lock.json is staged, but bun.lock is the only lockfile of this repository.');
  console.error('Unstage it with `git rm --cached package-lock.json`, delete it, and install with `bun install`.');
  process.exit(1);
}
if (!staged.includes('bun.lock'))
  process.exit(0);
const committed = inHeadTree('bun.lock');
const before = committed ? readLock('HEAD:bun.lock') : {};
if (!before) {
  console.error('The committed bun.lock at HEAD cannot be read, so the staged one cannot be compared.');
  process.exit(1);
}
const after = deleted.includes('bun.lock') ? {} : readLock(':bun.lock');
if (!after) {
  console.error('The staged bun.lock cannot be read. Regenerate it with `bun install --lockfile-only`.');
  process.exit(1);
}
// Without os/cpu/libc, the install picks the wrong native binary (PR #139), so ALLOW_LOCKFILE_CHANGE cannot override this.
const platformLosses = lostPlatformFields(before, after);
if (platformLosses.length > 0) {
  console.error('bun.lock drops platform fields from native packages:');
  for (const loss of platformLosses.slice(0, 20))
    console.error(`  - ${loss}`);
  console.error('Regenerate it with the Bun version that packageManager in package.json names, so Bun keeps the fields.');
  console.error('ALLOW_LOCKFILE_CHANGE does not override this.');
  process.exit(1);
}
if (['1', 'true', 'yes'].includes(process.env.ALLOW_LOCKFILE_CHANGE ?? '')) {
  console.error('bun.lock is staged; ALLOW_LOCKFILE_CHANGE is set, allowing the commit.');
  process.exit(0);
}

console.error('bun.lock is staged. Review it before committing:');
console.error('  - every added or updated package is intentional');
console.error('  - no new install scripts appear in the dependency tree');
console.error('  - playwright-core stays on an exact version');
const changes = summarizeChanges(before, after);
if (changes.length > 0) {
  console.error('\nPackage changes:');
  for (const change of changes.slice(0, 40))
    console.error(`  - ${change}`);
  if (changes.length > 40)
    console.error(`  ... ${changes.length - 40} more`);
}
console.error('\nIf the change is intentional, commit with: ALLOW_LOCKFILE_CHANGE=1 git commit ...');
process.exit(1);

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Without --no-renames, a lockfile staged under another name is listed under the new name only.
function stagedPaths(filters) {
  return git(['diff', '--cached', '--name-only', '--no-renames', ...filters]).split('\n').map(line => line.trim());
}

function inHeadTree(path) {
  try {
    return git(['ls-tree', '--name-only', 'HEAD', '--', path]).trim() === path;
  } catch {
    return false;
  }
}

function readLock(ref) {
  try {
    return parseBunLock(git(['show', ref])).packages;
  } catch {
    return undefined;
  }
}

// Bun writes "none" for a platform it cannot name. An os or cpu of "none" is never installed;
// a libc of "none" is installed on every libc.
function lostPlatformFields(before, after) {
  const losses = [];
  for (const [path, { metadata }] of Object.entries(before)) {
    const next = after[path]?.metadata;
    for (const field of ['os', 'cpu', 'libc']) {
      if (!next || !(field in metadata))
        continue;
      if (!(field in next))
        losses.push(`${path} lost "${field}"`);
      else if (next[field] === 'none' && metadata[field] !== 'none')
        losses.push(`${path} changed "${field}" to "none"`);
    }
  }
  return losses;
}

function summarizeChanges(before, after) {
  const changes = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const [old, next] = [before[path], after[path]];
    if (JSON.stringify(old) === JSON.stringify(next))
      continue;
    if (!old)
      changes.push(`added ${next.id}`);
    else if (!next)
      changes.push(`removed ${old.id}`);
    else if (old.id !== next.id)
      changes.push(`changed ${old.id} -> ${next.id}`);
    else
      changes.push(`changed ${next.id} metadata`);
  }
  return changes;
}
