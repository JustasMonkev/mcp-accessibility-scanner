/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(__dirname, '../..');

/** Builds src/ into `outDir` the way `bun run build` builds lib/: tsc, then the import alias rewrite. */
export function buildInto(outDir: string): void {
  for (const script of ['node_modules/typescript/bin/tsc', 'scripts/rewrite-import-aliases.mjs'])
    execFileSync(process.execPath, [path.join(rootDir, script), '--outDir', outDir], { cwd: rootDir });
}

/**
 * Brings lib/ up to date. Other test files run the CLI from lib/ at the same time, so this builds in a scratch
 * directory and atomically replaces only the JavaScript files that changed. A running CLI then never loads a module that is
 * half written or not yet rewritten. Source maps stay as the last `bun run build` left them.
 */
export function buildLib(): void {
  const cacheDir = path.join(rootDir, 'node_modules', '.cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(cacheDir, 'lib-'));
  try {
    buildInto(scratchDir);
    for (const name of fs.readdirSync(scratchDir, { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.js'))
        continue;
      const built = fs.readFileSync(path.join(scratchDir, name));
      const target = path.join(rootDir, 'lib', name);
      if (fs.existsSync(target) && built.equals(fs.readFileSync(target)))
        continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(path.join(scratchDir, name), target);
    }
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}
