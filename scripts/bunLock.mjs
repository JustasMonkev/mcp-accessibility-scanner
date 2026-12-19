import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// bun.lock is JSON with trailing commas. The key of a `packages` entry is its install path, such as `eslint/espree`
// for a copy nested under eslint. A registry package's value is [`name@version`, registry, metadata, integrity];
// other sources leave some of these out. The metadata object holds os, cpu and libc.
export function parseBunLock(text) {
  const { packages = {}, trustedDependencies } = JSON.parse(withoutTrailingCommas(text));
  const entries = {};
  for (const [path, entry] of Object.entries(packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string')
      throw new Error(`bun.lock entry ${path} is not a package`);
    const [id, ...source] = entry;
    entries[path] = { id, metadata: source.find(item => item && typeof item === 'object') ?? {}, source };
  }
  return { packages: entries, trustedDependencies };
}

function withoutTrailingCommas(text) {
  const closingBracket = /\s*[}\]]/y;
  let json = '';
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      json += character === '\\' ? character + text[++index] : character;
      inString = character !== '"';
      continue;
    }
    closingBracket.lastIndex = index + 1;
    if (character === ',' && closingBracket.test(text))
      continue;
    json += character;
    inString = character === '"';
  }
  return json;
}

// Bun runs a dependency's install script only when `trustedDependencies` in package.json names the package, and
// skips the others without failing the install, so a skipped native build would go unnoticed.
export function installScriptProblems(projectDirectory) {
  const { trustedDependencies } = JSON.parse(readFileSync(join(projectDirectory, 'package.json'), 'utf8'));
  // Without the field Bun trusts a built-in list of popular packages instead.
  if (!Array.isArray(trustedDependencies))
    return ['package.json has no trustedDependencies list, so Bun runs the install scripts of its built-in list. Add "trustedDependencies": [].'];
  const problems = [];
  for (const [name, directory] of installedPackages(join(projectDirectory, 'node_modules'))) {
    const { scripts = {} } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    const events = ['preinstall', 'install', 'postinstall'].filter(event => scripts[event]);
    // A binding.gyp with no install script of its own is built with `node-gyp rebuild`.
    if (!scripts.preinstall && !scripts.install && existsSync(join(directory, 'binding.gyp')))
      events.push('node-gyp rebuild');
    if (events.length > 0 && !trustedDependencies.includes(name))
      problems.push(`${name} has an install script (${events.join(', ')}) that Bun skips. Review it, then run \`bun pm trust ${name}\` to add it to trustedDependencies in package.json.`);
  }
  return problems;
}

function* installedPackages(modulesDirectory) {
  if (!existsSync(modulesDirectory))
    return;
  for (const entry of readdirSync(modulesDirectory)) {
    if (entry.startsWith('.'))
      continue;
    const names = entry.startsWith('@') ? readdirSync(join(modulesDirectory, entry)).map(name => `${entry}/${name}`) : [entry];
    for (const name of names) {
      const directory = join(modulesDirectory, name);
      if (existsSync(join(directory, 'package.json')))
        yield [name, directory];
      yield* installedPackages(join(directory, 'node_modules'));
    }
  }
}
