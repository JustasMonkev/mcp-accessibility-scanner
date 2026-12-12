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

import { z } from 'zod';
import { defineTabTool } from '../tool.js';
import { formatConsoleMessage, truncateDataUrls } from '../../utils/dataUrl.js';
import { errorMessage } from '../../utils/log.js';

import type { Request, Response } from 'playwright-core';
import type { Tab } from '../../browser/tab.js';

const requests = defineTabTool({
  capability: 'core',

  schema: {
    name: 'browser_network_requests',
    title: 'List network requests',
    description: 'Returns the most recent 200 network requests since the last explicit navigation, optionally including up to 200 requests from earlier navigations in this tab',
    inputSchema: z.object({
      all: z.boolean().optional().describe('Include up to 200 requests from earlier explicit navigations in this tab'),
      afterId: z.number().int().min(0).optional().describe('Only list newly assigned request IDs greater than this ID in the same tab (0 starts at the beginning). Updates to older requests are not replayed.'),
      limit: z.number().int().min(1).optional().describe('Maximum number of matching requests to return in ascending ID order. Continue with the last returned ID as afterId.'),
    }),
    type: 'readOnly',
  },

  handle: async (tab, params, response) => {
    const limit = params.limit ?? Infinity;
    const entries = tab.requests(params.all, params.afterId, limit + 1);
    const hasMore = entries.size > limit;
    const shown = [...entries].slice(0, limit);
    const lastShownId = hasMore ? shown.at(-1)?.[0] : undefined;
    const omitted = tab.omittedRequests(params.all, params.afterId, lastShownId);
    if (omitted)
      response.addResult(`${omitted} earlier ${omitted === 1 ? 'request was' : 'requests were'} omitted to keep this tab's history bounded.`);
    for (const [index, request] of shown)
      response.addResult(renderRequest(index, request, request.existingResponse()));
    if (hasMore && lastShownId !== undefined)
      response.addResult(`\nMore requests available. Continue with afterId: ${lastShownId}.`);
    if (shown.length)
      response.addResult('\nCall browser_network_request with one of the indexes above to see its headers and body metadata.');
  },
});

const requestDetails = defineTabTool({
  capability: 'core',

  schema: {
    name: 'browser_network_request',
    title: 'Get network request details',
    description: 'Returns credential-redacted headers and body metadata for a single network request listed by browser_network_requests',
    inputSchema: z.object({
      index: z.number().int().min(1).describe('Stable request ID from browser_network_requests; IDs are not reused in this tab'),
    }),
    type: 'readOnly',
  },

  handle: async (tab, params, response) => {
    const request = tab.request(params.index);
    if (!request) {
      response.addError(tab.requests(true).size
        ? `Error: No retained network request with index ${params.index}. It may have been evicted; run browser_network_requests with all: true for the retained IDs.`
        : 'Error: No network requests have been recorded since the page was loaded.');
      return;
    }

    for (const line of await requestDetailsLines(tab, params.index, request))
      response.addResult(line);
  },
});

function requestLine(index: number, request: Request): string {
  return `[${index}] [${request.method().toUpperCase()}] ${truncateDataUrls(request.url())}`;
}

function renderRequest(index: number, request: Request, response: Response | null) {
  const line = requestLine(index, request);
  return response ? `${line} => [${response.status()}] ${response.statusText()}` : line;
}

function section(title: string, lines: string[]): string[] {
  return ['', `#### ${title}`, ...lines];
}

type Read<T> = { value: T, error?: never } | { value?: never, error: string };

async function requestDetailsLines(tab: Tab, index: number, request: Request): Promise<string[]> {
  const response = request.existingResponse();
  const readHeaders = (source: Request | Response, kind: string) =>
    readOrDescribeFailure(tab, () => source.allHeaders(), `reading the ${kind} headers`);
  const requestHeaders = await readHeaders(request, 'request');
  const result = [
    `### ${requestLine(index, request)}`,
    ...section('Request headers', renderHeaderSection(requestHeaders)),
  ];

  const postData = request.postDataBuffer();
  if (postData?.length)
    result.push(...section('Request body', summarizeBody(postData, contentTypeOf(requestHeaders.value ?? {}))));

  if (!response) {
    const failure = request.failure();
    return [...result, ...section('Response', [failure ? `The request failed: ${failure.errorText}` : 'The request has not completed yet.'])];
  }

  const responseHeaders = await readHeaders(response, 'response');
  const responseHeaderValues = responseHeaders.value ?? {};
  const body = await readResponseBody(tab, request, response, responseHeaderValues);
  const failure = request.failure();
  result.push(
      ...section('Response', [
        `[${response.status()}] ${response.statusText()}`,
        ...(failure ? [`The transfer then failed: ${failure.errorText}`] : []),
      ]),
      ...section('Response headers', renderHeaderSection(responseHeaders)),
      ...section('Response body', body.error !== undefined ? [`<body unavailable: ${body.error}>`] : summarizeBody(body.value, contentTypeOf(responseHeaderValues))),
  );
  return result;
}

async function readOrDescribeFailure<T>(tab: Tab, fetch: () => Promise<T>, description: string): Promise<Read<T>> {
  try {
    return { value: await tab.withPageStateTimeout(fetch(), description) };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

async function readResponseBody(tab: Tab, request: Request, response: Response, headers: Record<string, string>): Promise<Read<Buffer>> {
  const body = await readOrDescribeFailure(tab, () => response.body(), 'reading the response body');
  if (body.value !== undefined)
    return body;
  const status = response.status();
  const bodyless = request.method() === 'HEAD' || status === 204 || status === 205;
  const zeroLength = headers['content-length'] === '0' && !headers['transfer-encoding'] && !headers['content-encoding'];
  if (!body.error.includes('Protocol error (Network.getResponseBody): Missing content of resource for given requestId')
      || (status >= 300 && status < 400) || (!bodyless && !zeroLength))
    return body;
  const empty = await readOrDescribeFailure(tab, async () =>
    await response.finished() === null && !request.failure() && (await request.sizes()).responseBodySize === 0, 'confirming an empty response body');
  return empty.value ? { value: Buffer.alloc(0) } : body;
}

const newlines = /\r?\n/g;

const sensitiveHeaderNames = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
]);

function renderHeaderSection(read: Read<Record<string, string>>): string[] {
  if (read.error !== undefined)
    return [`<headers unavailable: ${read.error}>`];
  const headers = read.value;
  const names = Object.keys(headers).sort();
  if (!names.length)
    return ['<none>'];
  return names.map(name => {
    const value = headers[name];
    if (sensitiveHeaderNames.has(name.toLowerCase()))
      return `${name}: <redacted, ${value.length} characters>`;
    return `${name}: ${truncateDataUrls(value).replace(newlines, '\\n')}`;
  });
}

function contentTypeOf(headers: Record<string, string>): string {
  const firstOfRepeatedHeaders = (headers['content-type'] ?? '').split(',')[0];
  return firstOfRepeatedHeaders.split(';')[0].trim().toLowerCase();
}

function summarizeBody(body: Buffer, mimeType: string): string[] {
  if (!body.length)
    return ['<empty>'];
  return [`<redacted, ${body.length} bytes${mimeType ? `, ${mimeType}` : ''}>`];
}

const consoleMessages = defineTabTool({
  capability: 'core',
  schema: {
    name: 'browser_console_messages',
    title: 'Get console messages',
    description: 'Returns the most recent 200 console messages since the last explicit navigation, including messages from pages reached by link clicks or back navigation, with a count of any omitted ones',
    inputSchema: z.object({}),
    type: 'readOnly',
  },
  handle: async (tab, params, response) => {
    const omitted = tab.omittedConsoleMessages();
    if (omitted)
      response.addResult(`${omitted} earlier console ${omitted === 1 ? 'message was' : 'messages were'} omitted; only the most recent ${tab.consoleMessages().length} are kept.`);
    for (const message of tab.consoleMessages())
      response.addResult(formatConsoleMessage(message));
  },
});

export default [
  consoleMessages,
  requests,
  requestDetails,
];
