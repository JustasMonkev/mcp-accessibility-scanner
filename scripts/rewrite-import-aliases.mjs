// Usage: node scripts/rewrite-import-aliases.mjs [--outDir <directory>] [--watch]
// Runs after `tsc`. Rewrites each aliased import in the build output to the relative `.js` path Node.js can load:
// in lib/tools/a.js, `@/utils/log` becomes `../utils/log.js`.
// --outDir follows a custom tsc output directory. With --watch, rewrite after each emit.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import { findAliasedImports, readImportAliases } from './importAliases.mjs';

const { values: flags } = parseArgs({ options: { outDir: { type: 'string' }, watch: { type: 'boolean' } } });
const configPath = resolve('tsconfig.json');
const config = await readImportAliases(configPath);
const outDir = flags.outDir ? resolve(flags.outDir) : config.outDir;
if (!config.rootDir || !outDir)
  throw new Error(`${configPath} must set rootDir and outDir`);

if (flags.watch) {
  mkdirSync(outDir, { recursive: true });
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  const compiler = spawn(process.execPath, [tsc, '--watch', '--preserveWatchOutput', '--project', configPath, '--outDir', outDir], { stdio: 'inherit' })
      .on('exit', code => process.exit(code ?? 1));
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => compiler.kill(signal));
  let timer;
  let pending = Promise.resolve();
  // The rewrite changes files in outDir too. The run it triggers finds nothing left to rewrite, so it stops there.
  watch(outDir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pending = pending.then(rewrite).catch(error => console.error(error));
    }, 100);
  });
} else if (!await rewrite()) {
  process.exit(1);
}

async function rewrite() {
  // A watch rebuild can follow an edit to paths in tsconfig.json.
  const { aliases, rootDir } = flags.watch ? await readImportAliases(configPath) : config;
  const files = readdirSync(outDir, { recursive: true }).flatMap(name => name.endsWith('.js') ? [join(outDir, name)] : []);
  const edits = new Map();
  const failures = [];
  for (const { file, text, line, column, specifier, target, start, end } of await findAliasedImports(aliases, files)) {
    // src/utils/log.ts is built to lib/utils/log.js.
    const output = join(outDir, relative(rootDir, target)).replace(/\.ts$/, '.js');
    if (!output.startsWith(outDir + sep) || !existsSync(output)) {
      failures.push(`${show(file)}:${line}: ${specifier} names ${show(target)}, which the build does not write to ${show(outDir)}/`);
      continue;
    }
    const path = relative(dirname(file), output).split(sep).join('/');
    const fileEdits = edits.get(file) ?? { text, replacements: [] };
    fileEdits.replacements.push({ start, end, line, column, path: path.startsWith('../') ? path : `./${path}` });
    edits.set(file, fileEdits);
  }
  if (failures.length > 0) {
    console.error('Import aliases that cannot be rewritten:');
    for (const failure of failures)
      console.error(`  ${failure}`);
    return false;
  }
  const count = { imports: 0, files: 0 };
  for (const [file, { text, replacements }] of edits) {
    // `tsc --watch` wrote the file again since it was read: the next run rewrites it.
    if (readFileSync(file, 'utf8') !== text)
      continue;
    const mapFile = file + '.map';
    const map = existsSync(mapFile) ? JSON.parse(readFileSync(mapFile, 'utf8')) : undefined;
    const mappings = map && decode(map.mappings);
    let rewritten = text;
    // Right to left: earlier offsets stay valid in both the text and the generated source map columns.
    for (const { start, end, line, column, path } of replacements.sort((a, b) => b.start - a.start)) {
      rewritten = rewritten.slice(0, start) + path + rewritten.slice(end);
      const width = end - start;
      for (const segment of mappings?.[line - 1] ?? []) {
        if (segment[0] >= column + width)
          segment[0] += path.length - width;
      }
    }
    if (map)
      writeFileSync(mapFile, JSON.stringify({ ...map, mappings: encode(mappings) }));
    writeFileSync(file, rewritten);
    count.imports += replacements.length;
    count.files++;
  }
  if (count.files > 0)
    console.log(`Rewrote ${count.imports} aliased imports in ${count.files} files under ${show(outDir)}/.`);
  return true;
}

function show(path) {
  return relative('.', path).split(sep).join('/');
}
