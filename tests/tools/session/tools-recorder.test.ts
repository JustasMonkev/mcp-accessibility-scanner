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

import fc from 'fast-check';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InputRecorder } from '../../../src/browser/inputRecorder.js';
import { toMcpTool } from '../../../src/mcp/tool.js';
import { Response } from '../../../src/response.js';
import { SessionLog } from '../../../src/browser/sessionLog.js';
import { toolByName } from '../../helpers/tool.js';
import recorderTools from '../../../src/tools/session/common.js';

describe('Recorder tools', () => {
  const startTool = toolByName(recorderTools, 'browser_start_recording');
  const stopTool = toolByName(recorderTools, 'browser_stop_recording');
  let context: any;

  beforeEach(() => {
    context = { config: {}, startRecordingOnCurrentTab: vi.fn().mockResolvedValue(undefined), stopRecording: vi.fn().mockResolvedValue([]) };
  });

  it('starts/stops recording, handles empty/unstarted states, and exposes devtools capability annotations', async () => {
    expect([startTool, stopTool].every(tool => tool.capability === 'devtools')).toBe(true);
    expect(startTool.schema.type).toBe('stateChanging');
    expect(stopTool.schema.type).toBe('destructive');
    expect(toMcpTool(startTool.schema).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(toMcpTool(stopTool.schema).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

    const startResp = new Response(context, startTool.schema.name, {});
    await startTool.handle(context, {}, startResp);
    expect(context.startRecordingOnCurrentTab).toHaveBeenCalledTimes(1);
    expect(startResp.result()).toContain('Recording started');

    const emptyResp = new Response(context, stopTool.schema.name, {});
    await stopTool.handle(context, {}, emptyResp);
    expect(emptyResp.result()).toContain('No actions were recorded');

    context.stopRecording.mockResolvedValue(["await page.getByRole('button').click();"]);
    const stopResp = new Response(context, stopTool.schema.name, {});
    const includeSnapshot = vi.spyOn(stopResp, 'setIncludeSnapshot');
    await stopTool.handle(context, {}, stopResp);
    expect(stopResp.result()).toContain("~~~js\nawait page.getByRole('button').click();\n~~~");
    expect(stopResp.code()).toBe('');
    expect(includeSnapshot).toHaveBeenCalledTimes(1);

    context.stopRecording.mockResolvedValue(undefined);
    await expect(stopTool.handle(context, {}, new Response(context, stopTool.schema.name, {}))).rejects.toThrow('No recording in progress');
  });

  it('does not close the session-log result fence around recorded JavaScript', async () => {
    vi.useFakeTimers();
    try {
      context.stopRecording.mockResolvedValue(["await page.getByRole('button').click();"]);
      const response = new Response(context, stopTool.schema.name, {});
      await stopTool.handle(context, {}, response);
      const storage = { readFile: vi.fn(), writeFile: vi.fn().mockResolvedValue(undefined), appendFile: vi.fn().mockResolvedValue(undefined) };
      new SessionLog('/unused', storage).logResponse(response);
      await vi.advanceTimersByTimeAsync(1000);
      const entry = storage.appendFile.mock.calls[0][1];
      expect(entry).toContain("- Result\n```\nRecording stopped. Recorded actions:\n\n~~~js\nawait page.getByRole('button').click();\n~~~\n```");
      expect(entry.match(/```/g)).toHaveLength(4);
      expect(entry).not.toContain('\n```js\n');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('InputRecorder navigation logging', () => {
  it('logs navigation signals as executable goto calls with the original URL', async () => {
    const path = fc.string({ unit: fc.constantFrom("'", '\n', '\\', '"', '/', 'å', ' ') });
    await fc.assert(fc.asyncProperty(path, async value => {
      const url = 'https://example.com/' + value;
      const logUserAction = vi.fn();
      const recorder = { _context: { tabForPage: () => ({}), sessionLog: { logUserAction } }, _lastActions: new WeakMap() };
      InputRecorder.prototype.logSignalAdded.call(recorder as unknown as InputRecorder, {} as any, { name: 'navigation', url }, '');
      const goto = vi.fn();
      await vm.runInNewContext('(async () => { ' + (logUserAction.mock.calls[0][2] as string) + ' })()', { page: { goto } });
      expect(goto).toHaveBeenCalledExactlyOnceWith(url);
    }), { numRuns: 24 });
  });
});
