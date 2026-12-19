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

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([
  { setting: 'pw:browser,pw:mcp:errors', enabled: true },
  { setting: 'pw:browser \tpw:mcp:errors', enabled: true },
  { setting: 'pw:*', enabled: true },
  { setting: 'pw:*:errors', enabled: true },
  { setting: '*,-pw:mcp:*', enabled: false },
  { setting: '-pw:mcp:errors,pw:*', enabled: false },
  { setting: 'pw:mcp:server', enabled: false },
  { setting: 'pw.mcp.errors', enabled: false },
  { setting: undefined, enabled: false },
])('matches DEBUG=$setting', async ({ setting, enabled }) => {
  vi.stubEnv('DEBUG', setting);
  const { debug } = await import('../../src/utils/log.js');
  vi.stubEnv('DEBUG', enabled ? '' : '*');
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  debug('pw:mcp:errors')('request %O', { id: 3 });

  expect(stdout).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenCalledTimes(enabled ? 1 : 0);
  if (enabled)
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z pw:mcp:errors request \{ id: 3 \}\n$/));
});
