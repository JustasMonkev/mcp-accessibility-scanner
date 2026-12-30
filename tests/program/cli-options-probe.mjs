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


// Parses many command lines with the built CLI in one process: argv[2] is a JSON list of
// { args, env }, stdout is a JSON list of { output, error }. Only for command lines that
// exit by themselves, because a server that starts would keep running.
import { program } from 'commander';

const parse = program.parseAsync.bind(program);
program.parseAsync = async () => program;
await import('../../lib/program.js');

const inherited = { ...process.env };
const print = process.stdout.write.bind(process.stdout);
process.setMaxListeners(0);
let output = '';
process.stdout.write = process.stderr.write = chunk => {
  output += chunk;
  return true;
};

const results = [];
for (const { args, env } of JSON.parse(process.argv[2])) {
  output = '';
  process.env = { ...inherited, ...env };
  const error = await parse(args, { from: 'user' }).then(() => null, String);
  results.push({ output, error });
}
print(JSON.stringify(results), () => process.exit(0));
