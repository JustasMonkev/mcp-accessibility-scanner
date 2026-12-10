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
import { expect, it, vi } from 'vitest';
import { extractSitemapPages } from '../../../src/utils/crawl/sitemap.js';

it('charges redirects and child manifests to the same request budget and names the failing manifest', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 12, max: 32 }), fc.integer({ min: 0, max: 3 }), async (count, redirects) => {
    const root = 'https://example.test/root.xml';
    const children = Array.from({ length: count }, (_, i) => `map-${i}`);
    const requested: string[] = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      requested.push(url.href);
      if (url.href === root)
        return new Response('<sitemapindex>' + children.map(child => `<sitemap><loc>/${child}/0</loc></sitemap>`).join('') + '</sitemapindex>');
      const [, child, hop] = url.pathname.split('/');
      if (Number(hop) < redirects)
        return new Response(null, { status: 301, headers: { location: `/${child}/${Number(hop) + 1}` } });
      return new Response(`<urlset><url><loc>/${child}/page</loc></url></urlset>`);
    });
    try {
      const expansion = extractSitemapPages(root, (url, base) => new URL(url, base).href);
      const order = [root, ...children.flatMap(child => Array.from({ length: redirects + 1 }, (_, i) => new URL(`/${child}/${i}`, root).href))];
      if (order.length > 64) {
        const error = await expansion.catch((cause: Error) => cause);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(`Cannot read sitemap ${order[64]}: Sitemap expansion exceeds the 64-request limit`);
      } else {
        expect(await expansion).toEqual(children.map(child => ({ url: `/${child}/page`, discoveredFrom: new URL(`/${child}/${redirects}`, root).href })));
      }
      expect(requested).toEqual(order.slice(0, 64));
    } finally {
      fetch.mockRestore();
    }
  }), { examples: [[21, 2], [32, 1]], numRuns: 18 });
});

it('reads the same listings, in discovery order with their final manifest, at any XML byte boundary', async () => {
  const path = fc.array(fc.constantFrom('é', '💡', '/', 'a', '&amp;', '&', '<'), { minLength: 1, maxLength: 8 })
      .map(parts => '/page/' + parts.join(''));
  const manifests = fc.array(fc.array(path, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 4 });
  await fc.assert(fc.asyncProperty(manifests, fc.integer({ min: 1, max: 37 }), fc.boolean(), async (children, width, cdata) => {
    const root = 'https://example.test/index.xml';
    const xmlByUrl = new Map<string, string>();
    const links = children.map((_, i) => `<sitemap><loc>map-${i}.xml</loc></sitemap>`);
    xmlByUrl.set(root, `<sitemapindex>${[...links, ...links].join('')}<sitemap><loc>index.xml</loc></sitemap></sitemapindex>`);
    const expected = children.flatMap((urls, i) => {
      const manifest = new URL(`final-${i}.xml`, root).href;
      const entries = urls.map(url => {
        const content = cdata ? `<![CDATA[${url}]]>` : url.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
        return `<url><image:loc>/not-a-page</image:loc><loc>${content}</loc></url>`;
      });
      xmlByUrl.set(manifest, `<urlset xmlns="urn:sitemap" xmlns:image="urn:image">${entries.join('')}</urlset>`);
      return urls.map(url => ({ url, discoveredFrom: manifest }));
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      expect(options).toMatchObject({ redirect: 'manual', credentials: 'omit' });
      const url = String(input);
      if (url.includes('/map-'))
        return new Response(null, { status: 302, headers: { location: url.replace('/map-', '/final-') } });
      const xml = xmlByUrl.get(url);
      if (!xml)
        throw new Error('Unexpected manifest: ' + url);
      const bytes = new TextEncoder().encode(xml);
      return new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += width)
            controller.enqueue(bytes.subarray(i, i + width));
          controller.close();
        },
      }));
    });
    try {
      expect(await extractSitemapPages(root, (url, base) => new URL(url, base).href)).toEqual(expected);
      expect(fetch).toHaveBeenCalledTimes(1 + 2 * children.length);
    } finally {
      fetch.mockRestore();
    }
  }), { examples: [[[['/é/&amp;/']], 1, false]], numRuns: 32 });
});
