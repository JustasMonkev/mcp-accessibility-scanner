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
import networkTools from '../src/tools/network.js';
import { Response } from '../src/response.js';
import type { Context } from '../src/context.js';
import type { Tab } from '../src/tab.js';

function indexedRequests<T extends object>(entries: Map<T, unknown>) {
  return new Map([...entries].map(([request, response], index) => [index + 1, { ...request, existingResponse: () => response }]));
}

describe('Network Tools', () => {
  let mockContext: Context;
  let mockTab: Tab;
  let response: Response;

  beforeEach(() => {
    const mockRequests = new Map();
    const req1 = { url: () => 'https://api.example.com/data', method: () => 'GET' };
    const res1 = { status: () => 200, statusText: () => 'OK' };
    mockRequests.set(req1, res1);

    const req2 = { url: () => 'https://api.example.com/user', method: () => 'POST' };
    const res2 = { status: () => 201, statusText: () => 'Created' };
    mockRequests.set(req2, res2);

    const req3 = { url: () => 'https://api.example.com/missing', method: () => 'GET' };
    mockRequests.set(req3, null);

    mockTab = {
      requests: vi.fn().mockReturnValue(indexedRequests(mockRequests)),
      omittedRequests: vi.fn().mockReturnValue(0),
      request(id: number) {
        return this.requests(true).get(id);
      },
      modalStates: vi.fn().mockReturnValue([]),
      withPageStateTimeout: async (promise: Promise<unknown>) => promise,
    } as any;

    mockContext = {
      currentTabOrDie: () => mockTab,
      config: {},
    } as any;

    response = new Response(mockContext, 'test_tool', {});
  });

  describe('browser_network_requests tool', () => {
    const networkTool = networkTools.find(t => t.schema.name === 'browser_network_requests')!;

    it('should have correct schema', () => {
      expect(networkTool.schema.title).toBe('List network requests');
      expect(networkTool.schema.type).toBe('readOnly');
      expect(networkTool.schema.inputSchema.safeParse({ all: true }).success).toBe(true);
      expect(networkTool.schema.inputSchema.safeParse({ all: 'true' }).success).toBe(false);
      expect(networkTool.schema.inputSchema.parse({ afterId: 0, limit: 1 })).toEqual({ afterId: 0, limit: 1 });
      for (const invalid of [{ afterId: -1 }, { afterId: 1.5 }, { limit: 0 }, { limit: 1.5 }])
        expect(networkTool.schema.inputSchema.safeParse(invalid).success).toBe(false);
    });

    it('continues from the last emitted ID without formatting the lookahead request', async () => {
      const listed = { url: () => 'data:text/plain,private', method: () => 'GET', existingResponse: () => null };
      mockTab.requests = vi.fn().mockReturnValue(new Map([[9, listed], [17, {}]]));
      await networkTool.handle(mockContext, { all: true, afterId: 4, limit: 1 }, response);

      expect(response.result()).toContain('[9] [GET] data:text/plain,...');
      expect(response.result()).not.toContain('private');
      expect(response.result()).toContain('More requests available. Continue with afterId: 9.');
      expect(response.result()).not.toContain('[17]');
    });

    it('should truncate data URL payloads', async () => {
      const payload = Buffer.from('<p>hello</p>').toString('base64');
      const mockRequests = new Map();
      mockRequests.set({ url: () => `data:text/html;base64,${payload}`, method: () => 'GET' }, null);
      mockTab.requests = vi.fn().mockReturnValue(indexedRequests(mockRequests));

      await networkTool.handle(mockContext, {}, response);

      expect(response.result()).toContain('data:text/html;base64,...');
      expect(response.result()).not.toContain(payload);
    });

    it('should truncate embedded data URL payloads in request URLs', async () => {
      const payload = Buffer.from('<p>hello</p>').toString('base64');
      const mockRequests = new Map();
      mockRequests.set({ url: () => `https://api.example/upload?src=data:text/html;base64,${payload}&id=123`, method: () => 'POST' }, null);
      mockTab.requests = vi.fn().mockReturnValue(indexedRequests(mockRequests));

      await networkTool.handle(mockContext, {}, response);

      expect(response.result()).toContain('https://api.example/upload?src=data:text/html;base64,...&id=123');
      expect(response.result()).not.toContain(payload);
    });

    it('should truncate data URLs with literal prefixes and encoded commas in request URLs', async () => {
      const payload = encodeURIComponent(Buffer.from('<p>hello</p>').toString('base64'));
      const mockRequests = new Map();
      mockRequests.set({ url: () => `https://api.example/upload?src=data:text/html;base64%2C${payload}&id=123`, method: () => 'POST' }, null);
      mockTab.requests = vi.fn().mockReturnValue(indexedRequests(mockRequests));

      await networkTool.handle(mockContext, {}, response);

      expect(response.result()).toContain('https://api.example/upload?src=data:text/html;base64%2C...&id=123');
      expect(response.result()).not.toContain(payload);
    });

    it('should preserve query params after raw embedded data URL payloads', async () => {
      const payload = '<svg><text>Hello</text></svg>';
      const mockRequests = new Map();
      mockRequests.set({ url: () => `https://api.example/upload?src=data:image/svg+xml,${payload}&id=123`, method: () => 'POST' }, null);
      mockTab.requests = vi.fn().mockReturnValue(indexedRequests(mockRequests));

      await networkTool.handle(mockContext, {}, response);

      expect(response.result()).toContain('https://api.example/upload?src=data:image/svg+xml,...&id=123');
      expect(response.result()).not.toContain(payload);
    });

    it('should truncate percent-encoded data URL payloads in request URLs', async () => {
      const payload = encodeURIComponent(Buffer.from('<p>hello</p>').toString('base64'));
      const mockRequests = new Map();
      mockRequests.set({ url: () => `https://api.example/upload?src=data%3Atext%2Fhtml%3Bbase64%2C${payload}&id=123`, method: () => 'POST' }, null);
      mockTab.requests = vi.fn().mockReturnValue(indexedRequests(mockRequests));

      await networkTool.handle(mockContext, {}, response);

      expect(response.result()).toContain('https://api.example/upload?src=data%3Atext%2Fhtml%3Bbase64%2C...&id=123');
      expect(response.result()).not.toContain(payload);
    });

    it('should number the requests and point at the detail tool', async () => {
      await networkTool.handle(mockContext, {}, response);

      const result = response.result();
      expect(mockTab.requests).toHaveBeenCalled();
      expect(result).toContain('[1] [GET] https://api.example.com/data => [200] OK');
      expect(result).toContain('[2] [POST] https://api.example.com/user => [201] Created');
      expect(result).toContain('[3] [GET] https://api.example.com/missing');
      expect(result).toContain('browser_network_request');
    });

    it('reports how many earlier requests the bounded history omitted', async () => {
      mockTab.omittedRequests = vi.fn((all?: boolean) => all ? 70 : 60);

      await networkTool.handle(mockContext, {}, response);
      expect(response.result().split('\n')[0]).toBe('60 earlier requests were omitted to keep this tab\'s history bounded.');
      expect(response.result()).toContain('[1] [GET] https://api.example.com/data => [200] OK');

      const all = new Response(mockContext, 'test_tool', {});
      await networkTool.handle(mockContext, { all: true }, all);
      expect(all.result().split('\n')[0]).toBe('70 earlier requests were omitted to keep this tab\'s history bounded.');
    });

    it('scopes the omission notice to the paged cursor range and returns empty when caught up', async () => {
      const req4 = { url: () => 'https://api.example.com/a', method: () => 'GET', existingResponse: () => null };
      const req305 = { url: () => 'https://api.example.com/b', method: () => 'GET', existingResponse: () => null };
      const req306 = { url: () => 'https://api.example.com/c', method: () => 'GET', existingResponse: () => null };
      mockTab.requests = vi.fn().mockReturnValue(new Map([[4, req4], [305, req305], [306, req306]]));
      const omittedRequests = vi.fn().mockReturnValue(300);
      mockTab.omittedRequests = omittedRequests;

      await networkTool.handle(mockContext, { all: true, afterId: 3, limit: 2 }, response);

      expect(omittedRequests).toHaveBeenCalledWith(true, 3, 305);
      expect(response.result().split('\n')[0]).toBe('300 earlier requests were omitted to keep this tab\'s history bounded.');
      expect(response.result()).toContain('[4] [GET] https://api.example.com/a');
      expect(response.result()).toContain('[305] [GET] https://api.example.com/b');
      expect(response.result()).toContain('More requests available. Continue with afterId: 305.');
      expect(response.result()).not.toContain('[306]');

      const caughtUp = new Response(mockContext, 'test_tool', {});
      mockTab.requests = vi.fn().mockReturnValue(new Map());
      omittedRequests.mockReturnValue(0);
      await networkTool.handle(mockContext, { all: true, afterId: 306 }, caughtUp);
      expect(caughtUp.result()).toBe('');
    });

    it('should not advertise the detail tool when there are no requests', async () => {
      mockTab.requests = vi.fn().mockReturnValue(new Map());

      await networkTool.handle(mockContext, {}, response);

      expect(response.result()).toBe('');
    });
  });

  describe('browser_network_request tool', () => {
    const detailTool = networkTools.find(t => t.schema.name === 'browser_network_request')!;

    function detailedRequests(overrides: {
      request?: Record<string, unknown>,
      response?: Record<string, unknown> | null,
    } = {}) {
      const request = {
        url: () => 'https://api.example.com/data',
        method: () => 'GET',
        allHeaders: async () => ({ 'accept': 'application/json', 'x-trace': 'abc' }),
        postDataBuffer: () => null,
        failure: () => null,
        ...overrides.request,
      };
      const res = overrides.response === null ? null : {
        status: () => 200,
        statusText: () => 'OK',
        allHeaders: async () => ({ 'content-type': 'application/json; charset=utf-8' }),
        body: async () => Buffer.from('{"ok":true}'),
        ...overrides.response,
      };
      return indexedRequests(new Map([[request, res]]));
    }

    // Setup, call and read-back in one step: every detail test needs all three,
    // and keeping them together removes the chance of asserting on a stale
    // Response after re-pointing the fixture.
    async function detail(overrides: Parameters<typeof detailedRequests>[0] = {}, index = 1) {
      mockTab.requests = vi.fn().mockReturnValue(detailedRequests(overrides));
      const result = new Response(mockContext, 'browser_network_request', {});
      await detailTool.handle(mockContext, { index }, result);
      return result;
    }

    it('should exist with the expected schema', () => {
      expect(detailTool.schema.title).toBe('Get network request details');
      expect(detailTool.schema.type).toBe('readOnly');
    });

    it('summarizes request and response bytes without publishing bodies or credential header values', async () => {
      const name = fc.constantFrom('authorization', 'cookie', 'proxy-authorization', 'set-cookie', 'x-api-key', 'x-auth-token');
      await fc.assert(fc.asyncProperty(name, fc.array(fc.boolean(), { minLength: 1 }), fc.uint8Array(), fc.string(), async (header, upper, bytes, text) => {
        const key = Array.from(header, (letter, i) => upper[i % upper.length] ? letter.toUpperCase() : letter).join('');
        const credential = 'private-header-' + text;
        const headers = async () => ({ [key]: credential, 'content-type': 'application/octet-stream' });
        const body = Buffer.concat([Buffer.from('private-body-'), bytes]);
        const result = await detail({
          request: { allHeaders: headers, postDataBuffer: () => body },
          response: { allHeaders: headers, body: async () => body },
        });
        const rendered = result.result();
        expect(rendered).not.toContain('private-header-');
        expect(rendered).not.toContain('private-body-');
        expect(rendered.split(key + ': <redacted, ' + credential.length + ' characters>')).toHaveLength(3);
        expect(rendered.split('<redacted, ' + body.byteLength + ' bytes, application/octet-stream>')).toHaveLength(3);
      }));
    });

    it('should report request headers, response headers and the response body', async () => {
      response = await detail();

      const result = response.result();
      expect(result).toContain('### [1] [GET] https://api.example.com/data');
      expect(result).toContain('#### Request headers');
      expect(result).toContain('accept: application/json');
      expect(result).toContain('x-trace: abc');
      expect(result).toContain('#### Response\n[200] OK');
      expect(result).toContain('#### Response headers');
      expect(result).toContain('content-type: application/json; charset=utf-8');
      expect(result).toContain('#### Response body\n<redacted, 11 bytes, application/json>');
      expect(result).not.toContain('{"ok":true}');
      expect(response.isError()).toBeFalsy();
    });

    it('should redact credential-bearing headers', async () => {
      const secrets = {
        'authorization': 'Bearer sk-secret-token-value',
        'cookie': 'session=abc123; theme=dark',
        'proxy-authorization': 'Basic dXNlcjpwYXNz',
        'x-api-key': 'key-12345',
        'x-auth-token': 'token-67890',
      };
      const setCookie = 'session=xyz789; HttpOnly';
      response = await detail({
        request: { allHeaders: async () => ({ ...secrets, 'accept': 'application/json' }) },
        response: { allHeaders: async () => ({ 'content-type': 'application/json', 'set-cookie': setCookie }) },
      });

      const result = response.result();
      for (const [name, value] of Object.entries(secrets)) {
        expect(result).not.toContain(value);
        expect(result).toContain(`${name}: <redacted, ${value.length} characters>`);
      }
      expect(result).not.toContain(setCookie);
      expect(result).toContain(`set-cookie: <redacted, ${setCookie.length} characters>`);
      // Non-sensitive headers are still reported in full.
      expect(result).toContain('accept: application/json');
    });

    it('should redact sensitive headers regardless of name casing', async () => {
      response = await detail({
        request: { allHeaders: async () => ({ 'Authorization': 'Bearer leaky', 'Cookie': 'session=leaky' }) },
      });

      expect(response.result()).not.toContain('leaky');
    });

    it('should keep repeated headers on one line each', async () => {
      response = await detail({
        request: { allHeaders: async () => ({ 'x-repeated': 'first\nsecond' }) },
      });

      expect(response.result()).toContain('x-repeated: first\\nsecond');
    });

    it('should keep the report when the headers cannot be read', async () => {
      response = await detail({
        response: { allHeaders: async () => { throw new Error('Target page closed'); } },
      });

      const result = response.result();
      expect(result).toContain('### [1] [GET] https://api.example.com/data');
      expect(result).toContain('[200] OK');
      expect(result).toContain('<headers unavailable: Target page closed>');
      expect(response.isError()).toBeFalsy();
    });

    it('should report a transfer that failed after the response arrived', async () => {
      response = await detail({
        request: { failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }) },
      });

      const result = response.result();
      expect(result).toContain('[200] OK');
      expect(result).toContain('The transfer then failed: net::ERR_CONNECTION_RESET');
    });

    it('should time out instead of hanging on a body that never settles', async () => {
      (mockTab as any).withPageStateTimeout = async (promise: Promise<unknown>, description: string) => {
        if (description.includes('body'))
          throw new Error('Timed out after 5000ms while reading the response body.');
        return promise;
      };
      response = await detail({
        response: { body: () => new Promise(() => {}) },
      });

      expect(response.result()).toContain('<body unavailable: Timed out after 5000ms while reading the response body.>');
    });

    it('should select the request matching the requested index', async () => {
      const entries = new Map();
      for (const name of ['first', 'second', 'third']) {
        entries.set({
          url: () => `https://api.example.com/${name}`,
          method: () => 'GET',
          allHeaders: async () => ({}),
          postDataBuffer: () => null,
          failure: () => null,
        }, null);
      }
      mockTab.requests = vi.fn().mockReturnValue(indexedRequests(entries));

      await detailTool.handle(mockContext, { index: 2 }, response);

      expect(response.result()).toContain('### [2] [GET] https://api.example.com/second');
      expect(response.result()).not.toContain('/first');
      expect(response.result()).not.toContain('/third');
    });

    it('should sort headers by name', async () => {
      response = await detail({
        request: { allHeaders: async () => ({ 'zulu': '1', 'alpha': '2' }) },
      });

      const result = response.result();
      expect(result.indexOf('alpha: 2')).toBeLessThan(result.indexOf('zulu: 1'));
    });

    it('should reject a non-positive or fractional index at the schema', () => {
      const schema = detailTool.schema.inputSchema;

      expect(schema.safeParse({ index: 1 }).success).toBe(true);
      expect(schema.safeParse({ index: 0 }).success).toBe(false);
      expect(schema.safeParse({ index: -1 }).success).toBe(false);
      expect(schema.safeParse({ index: 1.5 }).success).toBe(false);
    });

    it('should redact request and response body contents', async () => {
      const requestSecret = 'password=hunter2';
      const responseSecret = '{"apiKey":"private-value"}';
      response = await detail({
        request: {
          method: () => 'POST',
          allHeaders: async () => ({ 'content-type': 'application/x-www-form-urlencoded' }),
          postDataBuffer: () => Buffer.from(requestSecret),
        },
        response: {
          allHeaders: async () => ({ 'content-type': 'application/json; charset=utf-8' }),
          body: async () => Buffer.from(responseSecret),
        },
      });

      const result = response.result();
      expect(result).toContain(`#### Request body\n<redacted, ${Buffer.byteLength(requestSecret)} bytes, application/x-www-form-urlencoded>`);
      expect(result).toContain(`#### Response body\n<redacted, ${Buffer.byteLength(responseSecret)} bytes, application/json>`);
      expect(result).not.toContain(requestSecret);
      expect(result).not.toContain(responseSecret);
    });

    it('should report an empty response body', async () => {
      response = await detail({
        response: { body: async () => Buffer.alloc(0) },
      });

      expect(response.result()).toContain('#### Response body\n<empty>');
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
        const result = await detail({
          request: { method: () => method, failure: () => failed ? { errorText: 'failed' } : null, sizes: async () => ({ responseBodySize: size }) },
          response: { status: () => status, allHeaders: async () => headers, finished: async () => finished ? null : new Error('failed'), body: async () => { throw new Error(missingContent); } },
        });
        const canBeEmpty = method === 'HEAD' || [204, 205].includes(status) || framing === 'zero';
        const empty = canBeEmpty && status !== 302 && finished && !failed && size === 0;
        expect(result.result()).toContain('#### Response body\n' + (empty ? '<empty>' : '<body unavailable: ' + missingContent + '>'));
      }), { examples: [[{ method: 'GET', status: 200, framing: 'zero', finished: true, failed: false, size: 0 }]] });
    });

    it.each([
      { method: 'GET', status: 200, headers: { 'content-length': '0' } },
      { method: 'HEAD', status: 200, headers: { 'content-length': '100' } },
      { method: 'GET', status: 204, headers: {} },
      { method: 'GET', status: 205, headers: {} },
    ])('should report confirmed empty WebKit bodies ($method $status)', async ({ method, status, headers }) => {
      response = await detail({
        request: { method: () => method, sizes: async () => ({ responseBodySize: 0 }) },
        response: {
          status: () => status,
          allHeaders: async () => headers,
          finished: async () => null,
          body: async () => { throw new Error(missingContent); },
        },
      });
      expect(response.result()).toContain('#### Response body\n<empty>');
    });

    it.each([
      { name: 'unknown body error', error: 'Unknown body error' },
      { name: 'eviction', error: 'Response body was evicted!' },
      { name: 'redirect', status: 302 },
      { name: 'unknown framing', headers: {} },
      { name: 'nonzero content length', headers: { 'content-length': '4' } },
      { name: 'transfer encoding overrides length', headers: { 'content-length': '0', 'transfer-encoding': 'chunked' } },
      { name: 'content encoding', headers: { 'content-length': '0', 'content-encoding': 'gzip' } },
      { name: 'failed transfer', failure: { errorText: 'transfer aborted' } },
      { name: 'completion error', finished: new Error('transfer aborted') },
      { name: 'nonzero received bytes', size: 4 },
      { name: 'unknown received size', size: -1 },
    ])('should preserve unavailable bodies for $name', async ({ error = missingContent, status = 200, headers = { 'content-length': '0' }, failure = null, finished = null, size = 0 }) => {
      response = await detail({
        request: { failure: () => failure, sizes: async () => ({ responseBodySize: size }) },
        response: {
          status: () => status,
          allHeaders: async () => headers,
          finished: async () => finished,
          body: async () => { throw new Error(error); },
        },
      });
      expect(response.result()).toContain(`<body unavailable: ${error}>`);
      expect(response.result()).not.toContain('#### Response body\n<empty>');
    });

    it('should retain the body error when completion metadata cannot be read', async () => {
      response = await detail({
        response: {
          allHeaders: async () => ({ 'content-length': '0' }),
          finished: async () => { throw new Error('Target page closed'); },
          body: async () => { throw new Error(missingContent); },
        },
      });
      expect(response.result()).toContain(`<body unavailable: ${missingContent}>`);
    });

    it('should retain the body error when completion confirmation times out', async () => {
      mockTab.withPageStateTimeout = async (promise, description) => {
        if (description === 'confirming an empty response body')
          throw new Error('Timed out confirming completion');
        return promise;
      };
      response = await detail({
        response: {
          allHeaders: async () => ({ 'content-length': '0' }),
          finished: () => new Promise(() => {}),
          body: async () => { throw new Error(missingContent); },
        },
      });
      expect(response.result()).toContain(`<body unavailable: ${missingContent}>`);
    });

    it('should keep the report when the body cannot be read', async () => {
      response = await detail({
        response: { body: async () => { throw new Error('Response body is unavailable for redirect responses'); } },
      });

      const result = response.result();
      expect(result).toContain('#### Response headers');
      expect(result).toContain('<body unavailable: Response body is unavailable for redirect responses>');
      expect(response.isError()).toBeFalsy();
    });

    it('should report a request that failed', async () => {
      response = await detail({
        request: { failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }) },
        response: null,
      });

      expect(response.result()).toContain('The request failed: net::ERR_CONNECTION_REFUSED');
    });

    it('should report a request that is still in flight', async () => {
      response = await detail({ response: null });

      expect(response.result()).toContain('The request has not completed yet.');
    });

    it('should error on an out of range index', async () => {
      response = await detail({}, 4);

      expect(response.isError()).toBe(true);
      expect(response.result()).toContain('No retained network request with index 4');
    });

    it('should error when nothing has been recorded', async () => {
      mockTab.requests = vi.fn().mockReturnValue(new Map());

      await detailTool.handle(mockContext, { index: 1 }, response);

      expect(response.isError()).toBe(true);
      expect(response.result()).toContain('No network requests have been recorded');
    });
  });

  describe('Tool capabilities', () => {
    it('should all have core capability', () => {
      networkTools.forEach(tool => {
        expect(tool.capability).toBe('core');
      });
    });
  });
});
