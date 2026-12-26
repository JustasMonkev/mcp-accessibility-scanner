import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// bun.lock is JSON with trailing commas. The key of a `packages` entry is its install path, such as `eslint/espree`
// for a copy nested under eslint. A registry package's value is [`name@version`, registry, metadata, integrity];
// other sources leave some of these out. The metadata object holds os, cpu and libc.
export function parseBunLock(text) {
  const { packages } = JSON.parse(withoutTrailingCommas(text));
  if (!packages || typeof packages !== 'object' || Array.isArray(packages))
    throw new Error('bun.lock packages must be an object');
  const entries = {};
  for (const [path, entry] of Object.entries(packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string')
      throw new Error(`bun.lock entry ${path} is not a package`);
    const [id, ...source] = entry;
    entries[path] = { id, metadata: source.find(item => item && typeof item === 'object') ?? {}, source };
  }
  return { packages: entries };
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
    if (character === ',' && closingBracket.test(text)) {
      // A comma in an otherwise empty container is not a trailing comma.
      let previous = index - 1;
      while (previous >= 0 && /\s/.test(text[previous]))
        previous--;
      if (text[previous] !== '{' && text[previous] !== '[')
        continue;
    }
    json += character;
    inString = character === '"';
  }
  return json;
}

// `trustedDependencies` approves a package name for every version. Each `name@version` here records the version
// whose install script was reviewed, so an update needs a new review before Bun runs the new script.
export const reviewedInstallScripts = [];

// Without the field Bun trusts a built-in list of popular packages instead.
const missingTrustList = 'package.json has no trustedDependencies list, so Bun runs the install scripts of its built-in list. Add "trustedDependencies": [].';

// Needs only package.json and bun.lock, so it can run before `bun install` runs any install script.
export function trustedDependencyProblems(projectDirectory, reviewed = reviewedInstallScripts) {
  const { trustedDependencies } = JSON.parse(readFileSync(join(projectDirectory, 'package.json'), 'utf8'));
  if (!Array.isArray(trustedDependencies))
    return [missingTrustList];
  const { packages } = parseBunLock(readFileSync(join(projectDirectory, 'bun.lock'), 'utf8'));
  const problems = [];
  for (const id of new Set(Object.values(packages).map(entry => entry.id))) {
    // The name ends at the first `@` after a possible scope prefix.
    if (trustedDependencies.includes(id.slice(0, id.indexOf('@', 1))) && !reviewed.includes(id))
      problems.push(`${id} is trusted to run its install script, but that version has no recorded review. Review the script, then add '${id}' to reviewedInstallScripts in scripts/bunLock.mjs.`);
  }
  return problems;
}

// Bun runs a dependency's install script only when `trustedDependencies` in package.json names the package, and
// skips the others without failing the install, so a skipped native build would go unnoticed.
export function installScriptProblems(projectDirectory) {
  const { trustedDependencies } = JSON.parse(readFileSync(join(projectDirectory, 'package.json'), 'utf8'));
  if (!Array.isArray(trustedDependencies))
    return [missingTrustList];
  const problems = [];
  for (const [name, directory] of installedPackages(join(projectDirectory, 'node_modules'))) {
    const { scripts = {} } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    const events = ['preinstall', 'install', 'postinstall'].filter(event => scripts[event]);
    // A binding.gyp with no install script of its own is built with `node-gyp rebuild`.
    if (!scripts.preinstall && !scripts.install && existsSync(join(directory, 'binding.gyp')))
      events.push('node-gyp rebuild');
    if (events.length > 0 && !trustedDependencies.includes(name))
      problems.push(`${name} has an install script (${events.join(', ')}) that Bun skips. Review it, then add ${name} to trustedDependencies in package.json and its locked version to reviewedInstallScripts in scripts/bunLock.mjs.`);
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
