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

import { describe, expect, it, vi } from 'vitest';
import type { ServerBackend } from '@/mcp/server';
import { connectInProcessClient } from '@tests/helpers/fixtures';

describe('mcp server progress plumbing', () => {
  it('passes request context into backend tool calls and delivers progress notifications', async () => {
    const callTool = vi.fn<ServerBackend['callTool']>(async (_name, _args, requestContext) => {
      if (requestContext?._meta?.progressToken === undefined)
        throw new Error('Expected a progress token');
      await requestContext.sendNotification({
        method: 'notifications/progress',
        params: { progressToken: requestContext._meta.progressToken, progress: 1, total: 1, message: 'Complete' },
      });
      return { content: [{ type: 'text' as const, text: '### Result\nok' }] };
    });
    const { client } = await connectInProcessClient({ listTools: async () => [], callTool });

    const onprogress = vi.fn();
    const result = await client.callTool({
      name: 'audit_site',
      arguments: {},
    }, { onprogress });

    expect(result.isError).not.toBe(true);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool.mock.calls[0][2]).toMatchObject({
      _meta: expect.objectContaining({
        progressToken: expect.any(Number),
      }),
    });
    expect(onprogress).toHaveBeenCalledWith(expect.objectContaining({
      progress: 1,
      total: 1,
      message: 'Complete',
    }));
  });
});
