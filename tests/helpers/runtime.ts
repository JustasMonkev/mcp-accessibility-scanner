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

const isBun = 'bun' in process.versions;

/** Environment that applies startup flags to a child of this runtime. Bun ignores NODE_OPTIONS. */
export const startupFlags = (flags: string): Record<string, string> => ({ [isBun ? 'BUN_OPTIONS' : 'NODE_OPTIONS']: flags });

/** A startup flag that fails the process as soon as it resolves a module matching `blocked`. */
export const importGuard = (blocked: RegExp) => `--import=data:text/javascript,${encodeURIComponent(isBun ? `
  import { plugin } from 'bun';
  plugin({
    name: 'import-guard',
    setup(build) {
      build.onResolve({ filter: ${blocked} }, args => { throw new Error('Unexpected dependency: ' + args.path); });
    },
  });
` : `
  import { registerHooks } from 'node:module';
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (${blocked}.test(specifier))
        throw new Error('Unexpected dependency: ' + specifier);
      return nextResolve(specifier, context);
    },
  });
`)}`;
