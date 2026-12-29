// An import alias is a tsconfig.json `paths` entry such as "@/*": ["./src/*.ts"]. TypeScript uses it to find the
// module but emits the specifier as written, and Node.js cannot resolve it. The build rewrite and the import checks
// all resolve aliases here. This uses TypeScript's async API because it also runs on Bun, where `bun run test:bun`
// builds with it; the sync API needs Node.js.
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { SyntaxKind } from 'typescript/ast';
import { isCallExpression, isExportDeclaration, isImportDeclaration, isNoSubstitutionTemplateLiteral, isStringLiteral } from 'typescript/ast/is';
import { API } from 'typescript/async';

// Returns the aliases of a tsconfig file with the directories the build reads from and writes to.
export async function readImportAliases(configPath) {
  const api = new API({ cwd: dirname(configPath) });
  try {
    const { options } = await api.parseConfigFile(configPath);
    // `paths` are relative to the config file that sets them, which `extends` can make a different file.
    const base = options.pathsBasePath ?? dirname(configPath);
    const aliases = Object.entries(options.paths ?? {}).map(([pattern, targets]) => {
      if (targets.length !== 1 || pattern.split('*').length !== 2 || targets[0].split('*').length !== 2)
        throw new Error(`${configPath}: paths entry "${pattern}" must have one "*" and one target with one "*"`);
      const [prefix, suffix] = pattern.split('*');
      return { prefix, suffix, target: resolve(base, targets[0]) };
    });
    // TypeScript picks the pattern with the longest prefix.
    aliases.sort((a, b) => b.prefix.length - a.prefix.length);
    return { aliases, rootDir: options.rootDir && resolve(options.rootDir), outDir: options.outDir && resolve(options.outDir) };
  } finally {
    await api.close();
  }
}

// Returns the absolute path of the source file an aliased specifier names, or undefined for any other specifier.
export function resolveImportAlias(aliases, specifier) {
  for (const { prefix, suffix, target } of aliases) {
    if (specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix))
      return resolve(target.replace('*', () => specifier.slice(prefix.length, specifier.length - suffix.length)));
  }
  return undefined;
}

// Lists the aliased module specifiers of JavaScript files: static imports, re-exports and dynamic `import()` calls.
// A string, comment or template that only looks like one is not listed. `start` and `end` enclose the specifier,
// without its quotes, in `text`, the content of the file.
export async function findAliasedImports(aliases, files) {
  const api = new API();
  try {
    const found = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const retained = await api.createSourceFile(file, text);
      const source = retained.sourceFile;
      const add = node => {
        if (!node || !(isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)))
          return;
        const target = resolveImportAlias(aliases, node.text);
        if (!target)
          return;
        const start = node.getStart(source) + 1;
        const end = node.end - 1;
        const { line, character } = source.getLineAndCharacterOfPosition(start);
        if (text.slice(start, end) !== node.text)
          throw new Error(`${file}:${line + 1}: cannot read the import specifier ${text.slice(start - 1, end + 1)}. Write it without escapes.`);
        found.push({ file, text, line: line + 1, column: character, specifier: node.text, target, start, end });
      };
      const visit = node => {
        if (isImportDeclaration(node) || isExportDeclaration(node))
          add(node.moduleSpecifier);
        else if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword)
          add(node.arguments[0]);
        node.forEachChild(visit);
      };
      visit(source);
      await retained.dispose();
    }
    return found;
  } finally {
    await api.close();
  }
}

export function show(path) {
  return relative('.', path).split(sep).join('/');
}
