// Usage: node scripts/build-axe.mjs [--check]
// Builds vendor/axe-core/axe.min.cjs from the axe-core source and vendor/axe-core/patches/. With --check, fails when
// the committed files differ from a fresh build. Needs git, npm and network access.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const commit = 'e797173108eadfa4355fe06af331791734e1757f'; // v4.14.0
const pnpm = ['exec', '--yes', '--package=pnpm@11.17.0', '--', 'pnpm'];
const vendor = resolve(import.meta.dirname, '../vendor/axe-core');
const outputs = { 'axe.min.js': 'axe.min.cjs', 'LICENSE': 'LICENSE', 'LICENSE-3RD-PARTY.txt': 'LICENSE-3RD-PARTY.txt' };

const source = mkdtempSync(join(tmpdir(), 'axe-core-'));
const run = (command, ...args) => execFileSync(command, args, { cwd: source, stdio: ['ignore', 'inherit', 'inherit'], shell: process.platform === 'win32' });
try {
  run('git', 'init', '--quiet');
  run('git', 'config', 'core.autocrlf', 'false');
  run('git', 'fetch', '--quiet', '--depth=1', 'https://github.com/dequelabs/axe-core.git', commit);
  run('git', 'checkout', '--quiet', 'FETCH_HEAD');
  for (const patch of readdirSync(join(vendor, 'patches')).sort())
    run('git', 'apply', '--whitespace=nowarn', join(vendor, 'patches', patch));
  // esbuild's install script fetches its binary. No other dependency needs one to build the engine.
  run('npm', ...pnpm, 'install', '--frozen-lockfile', '--ignore-scripts');
  run('node', 'node_modules/esbuild/install.js');
  run('npm', ...pnpm, '--config.verify-deps-before-run=false', 'run', 'build');

  const stale = Object.entries(outputs).filter(([built, file]) => {
    if (!process.argv.includes('--check')) {
      copyFileSync(join(source, built), join(vendor, file));
      return false;
    }
    return !readFileSync(join(source, built)).equals(readFileSync(join(vendor, file)));
  });
  if (stale.length) {
    console.error(`vendor/axe-core: ${stale.map(([, file]) => file).join(', ')} differ from a fresh build. Run \`bun run build:axe\`.`);
    process.exitCode = 1;
  } else {
    console.log('vendor/axe-core matches the axe-core source and patches.');
  }
} finally {
  rmSync(source, { recursive: true, force: true });
}
