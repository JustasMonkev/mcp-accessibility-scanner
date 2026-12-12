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
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { toolByName } from '../../helpers/tool.js';
import networkTools from '../../../src/tools/page/network.js';
import { Response } from '../../../src/response.js';
import type { Context } from '../../../src/browser/context.js';
import type { Tab } from '../../../src/browser/tab.js';

function makeEntry(
  requestOverrides: Record<string, unknown> = {},
  responseOverrides: Record<string, unknown> | null = {},
) {
  const res = responseOverrides === null ? null : {
    status: () => 200,
    statusText: () => 'OK',
    allHeaders: async () => ({ 'content-type': 'application/json; charset=utf-8' }),
    body: async () => Buffer.from('{"ok":true}'),
    ...responseOverrides,
  };
  return {
    url: () => 'https://api.example.com/data',
    method: () => 'GET',
    allHeaders: async () => ({ 'accept': 'application/json', 'x-trace': 'abc' }),
    postDataBuffer: () => null,
    failure: () => null,
    ...requestOverrides,
    existingResponse: () => res,
  };
}

describe('Network Tools', () => {
  const networkTool = toolByName(networkTools, 'browser_network_requests');
  const detailTool = toolByName(networkTools, 'browser_network_request');
  let mockContext: Context;
  let mockTab: Tab;
  let response: Response;

  beforeEach(() => {
    const defaults = new Map([
      [1, makeEntry({ url: () => 'https://api.example.com/data', method: () => 'GET' }, { status: () => 200, statusText: () => 'OK' })],
      [2, makeEntry({ url: () => 'https://api.example.com/user', method: () => 'POST' }, { status: () => 201, statusText: () => 'Created' })],
      [3, makeEntry({ url: () => 'https://api.example.com/missing', method: () => 'GET' }, null)],
    ]);
    mockTab = {
      requests: vi.fn().mockReturnValue(defaults),
      omittedRequests: vi.fn().mockReturnValue(0),
      request(id: number) { return this.requests(true).get(id); },
      modalStates: vi.fn().mockReturnValue([]),
      withPageStateTimeout: async (promise: Promise<unknown>) => promise,
    } as any;
    mockContext = { currentTabOrDie: () => mockTab, config: {} } as any;
    response = new Response(mockContext, 'test_tool', {});
  });

  describe('browser_network_requests tool', () => {
    it('validates schema options and core capability', () => {
      expect(networkTool.schema.title).toBe('List network requests');
      expect(networkTool.schema.type).toBe('readOnly');
      expect(networkTools.every(t => t.capability === 'core')).toBe(true);
      expect(networkTool.schema.inputSchema.safeParse({ all: true }).success).toBe(true);
      expect(networkTool.schema.inputSchema.parse({ afterId: 0, limit: 1 })).toEqual({ afterId: 0, limit: 1 });
      for (const invalid of [{ all: 'true' }, { afterId: -1 }, { afterId: 1.5 }, { limit: 0 }, { limit: 1.5 }])
        expect(networkTool.schema.inputSchema.safeParse(invalid).success).toBe(false);
    });

    it('numbers requests, points to the detail tool, and reports omitted counts', async () => {
      await networkTool.handle(mockContext, {}, response);
      expect(mockTab.requests).toHaveBeenCalled();
      expect(response.result()).toContain('[1] [GET] https://api.example.com/data => [200] OK');
      expect(response.result()).toContain('[2] [POST] https://api.example.com/user => [201] Created');
      expect(response.result()).toContain('[3] [GET] https://api.example.com/missing');
      expect(response.result()).toContain('browser_network_request');

      mockTab.omittedRequests = vi.fn((all?: boolean) => all ? 70 : 60);
      for (const [params, expected] of [[{}, 60], [{ all: true }, 70]] as const) {
        const res = new Response(mockContext, 'test_tool', {});
        await networkTool.handle(mockContext, params, res);
        expect(res.result().split('\n')[0]).toBe(`${expected} earlier requests were omitted to keep this tab's history bounded.`);
        expect(res.result()).toContain('[1] [GET] https://api.example.com/data => [200] OK');
      }
    });

    it('paginates with afterId/limit without reading lookahead, truncates data URLs, and scopes omission notices', async () => {
      const lookahead = makeEntry({ url: () => { throw new Error('Read past the limit'); } }, null);
      mockTab.requests = vi.fn().mockReturnValue(new Map([
        [9, makeEntry({ url: () => 'data:text/plain,private' }, null)],
        [12, makeEntry({ url: () => 'https://example.com/render?src=data:text/plain;base64,SGVsbG8=&id=123' }, null)],
        [17, lookahead],
      ]));
      await networkTool.handle(mockContext, { all: true, afterId: 4, limit: 2 }, response);
      expect(response.result()).toContain('[9] [GET] data:text/plain,...');
      expect(response.result()).not.toContain('private');
      expect(response.result()).toContain('[12] [GET] https://example.com/render?src=data:text/plain;base64,...&id=123');
      expect(response.result()).not.toContain('SGVsbG8=');
      expect(response.result()).toContain('More requests available. Continue with afterId: 12.');
      expect(response.result()).not.toContain('[17]');

      const omittedRequests = vi.fn().mockReturnValue(300);
      mockTab.omittedRequests = omittedRequests;
      mockTab.requests = vi.fn().mockReturnValue(new Map([
        [4, makeEntry({ url: () => 'https://api.example.com/a' }, null)],
        [305, makeEntry({ url: () => 'https://api.example.com/b' }, null)],
        [306, makeEntry({ url: () => 'https://api.example.com/c' }, null)],
      ]));
      const paged = new Response(mockContext, 'test_tool', {});
      await networkTool.handle(mockContext, { all: true, afterId: 3, limit: 2 }, paged);
      expect(omittedRequests).toHaveBeenCalledWith(true, 3, 305);
      expect(paged.result().split('\n')[0]).toBe('300 earlier requests were omitted to keep this tab\'s history bounded.');
      expect(paged.result()).toContain('[4] [GET] https://api.example.com/a');
      expect(paged.result()).toContain('[305] [GET] https://api.example.com/b');
      expect(paged.result()).toContain('More requests available. Continue with afterId: 305.');
      expect(paged.result()).not.toContain('[306]');

      const caughtUp = new Response(mockContext, 'test_tool', {});
      mockTab.requests = vi.fn().mockReturnValue(new Map());
      omittedRequests.mockReturnValue(0);
      await networkTool.handle(mockContext, { all: true, afterId: 306 }, caughtUp);
      expect(caughtUp.result()).toBe('');
    });
  });

  describe('browser_network_request tool', () => {
    async function detail(
      requestOverrides: Record<string, unknown> = {},
      responseOverrides: Record<string, unknown> | null = {},
      index = 1,
    ) {
      mockTab.requests = vi.fn().mockReturnValue(new Map([[1, makeEntry(requestOverrides, responseOverrides)]]));
      const result = new Response(mockContext, 'browser_network_request', {});
      await detailTool.handle(mockContext, { index }, result);
      return result;
    }

    it('validates index schema and selects the matching request index', async () => {
      const schema = detailTool.schema.inputSchema;
      expect(schema.safeParse({ index: 1 }).success).toBe(true);
      for (const index of [0, -1, 1.5])
        expect(schema.safeParse({ index }).success).toBe(false);

      mockTab.requests = vi.fn().mockReturnValue(new Map(
          ['first', 'second', 'third'].map((name, i) => [i + 1, makeEntry({ url: () => `https://api.example.com/${name}`, allHeaders: async () => ({}) }, null)]),
      ));
      await detailTool.handle(mockContext, { index: 2 }, response);
      expect(response.result()).toContain('### [2] [GET] https://api.example.com/second');
      expect(response.result()).not.toContain('/first');
      expect(response.result()).not.toContain('/third');
    });

    it('summarizes request and response bytes without publishing bodies or credential header values', async () => {
      const name = fc.constantFrom('authorization', 'cookie', 'proxy-authorization', 'set-cookie', 'x-api-key', 'x-auth-token');
      await fc.assert(fc.asyncProperty(fc.uniqueArray(name, { minLength: 1, maxLength: 3 }), fc.array(fc.boolean(), { minLength: 1 }), fc.uint8Array(), fc.string(), async (headerNames, upper, bytes, text) => {
        const entries = headerNames.map((header, idx) => {
          const key = Array.from(header, (letter, i) => upper[(i + idx) % upper.length] ? letter.toUpperCase() : letter).join('');
          return [key, `private-header-${idx}-${text}`] as const;
        });
        const headers = async () => ({ ...Object.fromEntries(entries), 'content-type': 'application/octet-stream' });
        const body = Buffer.concat([Buffer.from('private-body-'), bytes]);
        const result = await detail({ allHeaders: headers, postDataBuffer: () => body }, { allHeaders: headers, body: async () => body });
        const rendered = result.result();
        expect(rendered).not.toContain('private-header-');
        expect(rendered).not.toContain('private-body-');
        const lines = rendered.split('\n');
        for (const [key, credential] of entries)
          expect(lines.filter(line => line === key + ': <redacted, ' + credential.length + ' characters>')).toHaveLength(2);
        expect(rendered.split('<redacted, ' + body.byteLength + ' bytes, application/octet-stream>')).toHaveLength(3);
      }), { examples: [[['authorization', 'cookie', 'x-api-key'], [true, false], new Uint8Array([1, 2]), 'secret']] });
    });

    it.each([
      {
        name: 'reports headers and redacted response body',
        req: {}, res: {},
        contains: ['### [1] [GET] https://api.example.com/data', '#### Request headers', 'accept: application/json', 'x-trace: abc', '#### Response\n[200] OK', '#### Response headers', 'content-type: application/json; charset=utf-8', '#### Response body\n<redacted, 11 bytes, application/json>'],
        notContains: ['{"ok":true}'],
      },
      {
        name: 'redacts POST request and response bodies',
        req: { method: () => 'POST', allHeaders: async () => ({ 'content-type': 'application/x-www-form-urlencoded' }), postDataBuffer: () => Buffer.from('password=hunter2') },
        res: { allHeaders: async () => ({ 'content-type': 'application/json; charset=utf-8' }), body: async () => Buffer.from('{"apiKey":"private-value"}') },
        contains: ['#### Request body\n<redacted, 16 bytes, application/x-www-form-urlencoded>', '#### Response body\n<redacted, 26 bytes, application/json>'],
        notContains: ['password=hunter2', '{"apiKey":"private-value"}'],
      },
      { name: 'escapes newlines in repeated headers', req: { allHeaders: async () => ({ 'x-repeated': 'first\nsecond' }) }, res: {}, contains: ['x-repeated: first\\nsecond'] },
      { name: 'keeps report when response headers throw', req: {}, res: { allHeaders: async () => { throw new Error('Target page closed'); } }, contains: ['### [1] [GET] https://api.example.com/data', '[200] OK', '<headers unavailable: Target page closed>'] },
      { name: 'reports transfer failure after response', req: { failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }) }, res: {}, contains: ['[200] OK', 'The transfer then failed: net::ERR_CONNECTION_RESET'] },
      { name: 'reports empty response body', req: {}, res: { body: async () => Buffer.alloc(0) }, contains: ['#### Response body\n<empty>'] },
      { name: 'reports failed request without response', req: { failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }) }, res: null, contains: ['The request failed: net::ERR_CONNECTION_REFUSED'] },
      { name: 'reports in-flight request', req: {}, res: null, contains: ['The request has not completed yet.'] },
    ])('$name', async ({ req, res, contains, notContains = [] }) => {
      const result = await detail(req, res);
      expect(result.isError()).toBeFalsy();
      for (const expected of contains)
        expect(result.result()).toContain(expected);
      for (const forbidden of notContains)
        expect(result.result()).not.toContain(forbidden);
    });

    it('sorts headers by name and times out on a hanging response body', async () => {
      const sorted = (await detail({ allHeaders: async () => ({ zulu: '1', alpha: '2' }) })).result();
      expect(sorted.indexOf('alpha: 2')).toBeLessThan(sorted.indexOf('zulu: 1'));

      (mockTab as any).withPageStateTimeout = async (promise: Promise<unknown>, description: string) => {
        if (description.includes('body'))
          throw new Error('Timed out after 5000ms while reading the response body.');
        return promise;
      };
      expect((await detail({}, { body: () => new Promise(() => {}) })).result())
          .toContain('<body unavailable: Timed out after 5000ms while reading the response body.>');
    });

    const missingContent = 'response.body: Protocol error (Network.getResponseBody): Missing content of resource for given requestId';

    it('marks a missing WebKit body empty only when framing, completion and transferred bytes all prove it', async () => {
      const state = fc.record({
        method: fc.constantFrom('GET', 'HEAD'), status: fc.constantFrom(200, 204, 205, 302, 404),
        framing: fc.constantFrom('zero', 'positive', 'chunked', 'compressed', 'absent'),
        finished: fc.boolean(), failed: fc.boolean(), size: fc.constantFrom(-1, 0, 1),
      });
      await fc.assert(fc.asyncProperty(state, async ({ method, status, framing, finished, failed, size }) => {
        const headers: Record<string, string> = framing === 'absent' ? {} : { 'content-length': framing === 'positive' ? '50' : '0' };
        if (framing === 'chunked')
          headers['transfer-encoding'] = 'chunked';
        if (framing === 'compressed')
          headers['content-encoding'] = 'gzip';
        const result = await detail(
            { method: () => method, failure: () => failed ? { errorText: 'failed' } : null, sizes: async () => ({ responseBodySize: size }) },
            { status: () => status, allHeaders: async () => headers, finished: async () => finished ? null : new Error('failed'), body: async () => { throw new Error(missingContent); } },
        );
        const canBeEmpty = method === 'HEAD' || [204, 205].includes(status) || framing === 'zero';
        const empty = canBeEmpty && status !== 302 && finished && !failed && size === 0;
        expect(result.result()).toContain('#### Response body\n' + (empty ? '<empty>' : '<body unavailable: ' + missingContent + '>'));
      }), { examples: [[{ method: 'GET', status: 200, framing: 'zero', finished: true, failed: false, size: 0 }]] });
    });

    it.each([
      { name: 'HEAD 200', method: 'HEAD', status: 200, headers: { 'content-length': '100' }, empty: true },
      { name: 'GET 204', method: 'GET', status: 204, headers: {}, empty: true },
      { name: 'unknown body error', error: 'Unknown body error' },
      { name: 'redirect', status: 302 },
      { name: 'unknown framing', headers: {} },
      { name: 'nonzero content length', headers: { 'content-length': '4' } },
      { name: 'transfer encoding overrides length', headers: { 'content-length': '0', 'transfer-encoding': 'chunked' } },
      { name: 'content encoding', headers: { 'content-length': '0', 'content-encoding': 'gzip' } },
      { name: 'failed transfer', failure: { errorText: 'transfer aborted' } },
      { name: 'completion error', finished: new Error('transfer aborted') },
      { name: 'completion throws', finishedError: new Error('Target page closed') },
      { name: 'completion timeout', timeoutCompletion: true },
      { name: 'nonzero received bytes', size: 4 },
      { name: 'unknown received size', size: -1 },
    ])('handles missing WebKit body case: $name', async ({
      method = 'GET', error = missingContent, status = 200, headers = { 'content-length': '0' },
      failure = null, finished = null, finishedError, timeoutCompletion = false, size = 0, empty = false,
    }) => {
      if (timeoutCompletion) {
        mockTab.withPageStateTimeout = async (promise, description) => {
          if (description === 'confirming an empty response body')
            throw new Error('Timed out confirming completion');
          return promise;
        };
      }
      const result = await detail(
          { method: () => method, failure: () => failure, sizes: async () => ({ responseBodySize: size }) },
          {
            status: () => status,
            allHeaders: async () => headers,
            finished: timeoutCompletion ? () => new Promise(() => {}) : async () => {
              if (finishedError)
                throw finishedError;
              return finished;
            },
            body: async () => { throw new Error(error); },
          },
      );
      if (empty) {
        expect(result.result()).toContain('#### Response body\n<empty>');
      } else {
        expect(result.result()).toContain(`<body unavailable: ${error}>`);
        expect(result.result()).not.toContain('#### Response body\n<empty>');
      }
    });

    it.each([
      { name: 'out of range index', map: new Map([[1, makeEntry()]]), index: 4, expected: 'No retained network request with index 4' },
      { name: 'empty recording', map: new Map(), index: 1, expected: 'No network requests have been recorded' },
    ])('errors on $name', async ({ map, index, expected }) => {
      mockTab.requests = vi.fn().mockReturnValue(map);
      await detailTool.handle(mockContext, { index }, response);
      expect(response.isError()).toBe(true);
      expect(response.result()).toContain(expected);
    });
  });
});
