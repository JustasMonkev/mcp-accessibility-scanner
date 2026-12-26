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

import { describe, it, expect } from 'vitest';
import { canLaunchBundledChromium } from '@tests/helpers/chromium';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { createGuid, createHash, createShortGuid } from '@/utils/guid';
import { safeIsoTimestampForFileName, truncateToUtf8Bytes } from '@/utils/fileUtils';
import { compressAriaSnapshot } from '@/utils/ariaCompression';
import { truncateDataUrls } from '@/utils/dataUrl';
import { terminalSafeText } from '@/utils/terminal';

const canRunAriaSnapshotIntegration = await canLaunchBundledChromium();
const repeat = <T>(count: number, fn: (index: number) => T): T[] => Array.from({ length: count }, (_, i) => fn(i));

describe('Utils', () => {
  it('clips at code point boundaries, preserves lone surrogates, and handles budgets above shared buffer', () => {
    for (const text of ['short', 'aé€🚀z', 'x\uD800y\uDC00z', '🚀'.repeat(5)]) {
      for (let budget = 0; budget <= Buffer.byteLength(text) + 1; budget++) {
        let expected = '';
        for (const character of text) {
          if (Buffer.byteLength(expected + character) > budget)
            break;
          expected += character;
        }
        expect(truncateToUtf8Bytes(text, budget)).toBe(expected);
      }
    }
    const large = '€'.repeat(30_000);
    expect(truncateToUtf8Bytes(large, 70_001)).toBe('€'.repeat(23_333));
    expect(truncateToUtf8Bytes(large, 90_000)).toBe(large);
  });

  it('removes terminal escape sequences and control characters but keeps tab, LF and CR', () => {
    for (const [input, expected] of [
      ['a\x1b[2Jb\x1b[31;1mc\x1b[?25ld', 'abcd'],
      ['a\x1b]0;title\x07b\x1b]52;c;cHduZWQ=\x1b\\c', 'abc'],
      ['a\x00\x07\x08\x0b\x0c\x1b\x7f\x80\x9b\x9db', 'ab'],
      ['a\x1b]unterminated\nb', 'a]unterminated\nb'],
      ['col\tumn\r\nline [ref=e1] é🚀', 'col\tumn\r\nline [ref=e1] é🚀'],
    ])
      expect(terminalSafeText(input)).toBe(expected);
  });

  it('generates well-formed GUIDs, hashes, and collision-resistant timestamps', () => {
    const ids = repeat(1000, () => ({ full: createGuid(), short: createShortGuid() }));
    expect(new Set(ids.map(id => id.full)).size).toBe(ids.length);
    // Four-byte random IDs can collide even when the pool advances correctly.
    expect(new Set(ids.map(id => id.short)).size).toBeGreaterThan(990);
    for (const { full, short } of ids) {
      expect(full).toMatch(/^[a-f0-9]{32}$/);
      expect(short).toMatch(/^[a-f0-9]{8}$/);
    }

    const timestamps = repeat(25, () => safeIsoTimestampForFileName());
    for (const value of timestamps)
      expect(value).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9-]+\.[0-9]{3}Z-[a-f0-9]{8}$/);
    expect(new Set(timestamps).size).toBe(timestamps.length);

    expect(createHash('test data')).toBe('916f002');
    expect(createHash('test1')).not.toBe(createHash('test2'));
  });

  describe('data URL truncation', () => {
    const base64Payload = Buffer.from('<p>hello</p>').toString('base64');
    const encodedPayload = encodeURIComponent(base64Payload);
    const largeParameter = 'a'.repeat(1024);
    const spaces = ' \t\u2003'.repeat(100);
    const spacedSvg = `data:image/svg+xml,<svg><text>x${spaces}y</text></svg>`;

    it.each([
      ['direct data URL payloads', 'data:text/html;base64,PHAgLz4=', 'data:text/html;base64,...'],
      ['ordinary prose starting with data:', 'data: total, average', 'data: total, average'],
      ['direct strings without a data URL prefix', '12345image/png,payload', '12345image/png,payload'],
      ['raw SVG data URL payloads without leaking markup', '- /url: data:image/svg+xml,<svg viewBox="0 0 10 10"><text>&Hello</text></svg>\n- button "Next"', '- /url: data:image/svg+xml,...\n- button "Next"'],
      ['uppercase data URL scheme', '- /url: DATA:TEXT/HTML;BASE64,PHAgLz4=', '- /url: DATA:TEXT/HTML;BASE64,...'],
      ['mixed-case percent-encoded scheme', '?src=Data%3Atext/html;base64%2CPHAgLz4=', '?src=Data%3Atext/html;base64%2C...'],
      // "İ".toLowerCase() is two code units, so matching against a lower-cased copy would shift every later offset by one.
      ['offsets when preceding text lower-cases to a different length', 'İ data:text/html;base64,PHAgLz4=', 'İ data:text/html;base64,...'],
      ['data URLs embedded in query strings', `https://api.example/upload?src=data:text/html;base64,${base64Payload}&id=123`, 'https://api.example/upload?src=data:text/html;base64,...&id=123'],
      ['literal prefixes with encoded commas', `https://api.example/upload?src=data:text/html;base64%2C${encodedPayload}&id=123`, 'https://api.example/upload?src=data:text/html;base64%2C...&id=123'],
      ['literal prefixes with encoded metadata', `https://api.example/upload?src=data:text%2Fhtml%3Bbase64%2C${encodedPayload}&id=123`, 'https://api.example/upload?src=data:text%2Fhtml%3Bbase64%2C...&id=123'],
      ['metadata across query boundaries', 'https://api.example/search?type=data:text/html;base64&tags=a,b', 'https://api.example/search?type=data:text/html;base64&tags=a,b'],
      ['query params after plain data URLs', '?src=data:text/plain,ok&next=kept', '?src=data:text/plain,...&next=kept'],
      ['query params after encoded plain data URLs', '?a=1&src=data%3Atext%2Fplain%2Cok&next=kept', '?a=1&src=data%3Atext%2Fplain%2C...&next=kept'],
      ['query-like text in a logged assignment', '[LOG] src=data:text/plain,ok&secret=hidden', '[LOG] src=data:text/plain,...'],
      ['query params after raw embedded data URLs', 'https://api.example/upload?src=data:image/svg+xml,<svg><text>Hello</text></svg>&id=123', 'https://api.example/upload?src=data:image/svg+xml,...&id=123'],
      ['query-like ampersands in raw data URL payloads', 'https://api.example/upload?src=data:text/html,<a href="/?a=1&b=2">link</a>&id=123', 'https://api.example/upload?src=data:text/html,...&id=123'],
      ['percent-encoded data URLs in query strings', `https://api.example/upload?src=data%3Atext%2Fhtml%3Bbase64%2C${encodedPayload}&id=123`, 'https://api.example/upload?src=data%3Atext%2Fhtml%3Bbase64%2C...&id=123'],
      ['data URLs inside encoded wrappers', `https://api.example/upload?src=%22data%3Atext%2Fhtml%3Bbase64%2C${encodedPayload}%22&id=123`, 'https://api.example/upload?src=%22data%3Atext%2Fhtml%3Bbase64%2C...%22&id=123'],
      ['encoded wrappers around non-markup raw data URLs', 'https://api.example/upload?src=%22data%3Atext%2Fplain%2Chello%22&id=123', 'https://api.example/upload?src=%22data%3Atext%2Fplain%2C...%22&id=123'],
      ['suffix text after unquoted raw data URLs', '[LOG] data:image/svg+xml,<svg></svg> done @ app.js:7', '[LOG] data:image/svg+xml,... done @ app.js:7'],
      ['suffix text after unquoted raw text data URLs', '[LOG] data:text/plain,hello done @ app.js:7', '[LOG] data:text/plain,... done @ app.js:7'],
      ['suffix text after quoted raw data URLs', '[LOG] "data:image/svg+xml,<svg></svg>" done @ app.js:7', '[LOG] "data:image/svg+xml,..." done @ app.js:7'],
      ['source locations after unquoted raw data URLs', '[LOG] Test @ data:image/svg+xml,<svg></svg>:1', '[LOG] Test @ data:image/svg+xml,...:1'],
      ['source-like colons inside raw markup payloads', '[LOG] Test @ data:image/svg+xml,<svg><text>1:2</text></svg>:1', '[LOG] Test @ data:image/svg+xml,...:1'],
      ['source-like colons inside raw text payloads', '[LOG] data:text/plain,secret:1<large-tail> done @ app.js:7', '[LOG] data:text/plain,... done @ app.js:7'],
      ['escaped spaces in metadata', `data:text/plain;name=hello%20world;base64,${base64Payload}`, 'data:text/plain;name=hello%20world;base64,...'],
      ['oversized raw data URL metadata', `data:text/html;name=${largeParameter},x`, 'data:text/html,...'],
      ['oversized base64 data URL metadata', `data:text/html;name=${largeParameter};base64,eA==`, 'data:text/html;base64,...'],
      ['snapshot refs after raw data URLs in accessible names', '- button "data:image/svg+xml,<svg></svg>" [ref=e1]', '- button "data:image/svg+xml,..." [ref=e1]'],
      ['query-like ampersands in quoted raw data URL payloads', '- link "data:text/html,<a href="/?a=1&b=2">link</a>" [ref=e1]', '- link "data:text/html,..." [ref=e1]'],
      ['wrappers around raw data URLs', '- img "url(data:image/svg+xml,<svg></svg>)" [ref=e1]', '- img "url(data:image/svg+xml,...)" [ref=e1]'],
      ['refs after encoded raw markup data URLs', '- button "data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E" [ref=e1]', '- button "data:image/svg+xml,..." [ref=e1]'],
      ['wrappers around non-markup raw data URLs', '[LOG] url(data:text/plain,hello) done', '[LOG] url(data:text/plain,...) done'],
      ['raw SVG suffix after internal whitespace runs', `${spacedSvg}${spaces}end`, `data:image/svg+xml,...${spaces}end`],
      ['quoted raw SVG with internal whitespace runs', `"${spacedSvg}" [ref=e1]`, '"data:image/svg+xml,..." [ref=e1]'],
      ['unclosed raw SVG ending at CRLF', `data:image/svg+xml,<svg x${spaces}\r\nnext`, 'data:image/svg+xml,...\r\nnext'],
    ])('handles %s', (_description, input, expected) => {
      expect(truncateDataUrls(input)).toBe(expected);
    });

    it.each([' ', '\t', '\n', '\r', '\v', '\f', '\u00a0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff', '"', "'", '<', '>', '(', ')', '[', ']', '{', '}'])('preserves invalid metadata containing %j and still finds later URLs', character => {
      const malformed = `data:text/plain;name=bad${character}value`;
      expect(truncateDataUrls(`${malformed},payload`)).toBe(`${malformed},payload`);
      expect(truncateDataUrls(`${malformed} data:text/plain;base64,eA==`)).toBe(`${malformed} data:text/plain;base64,...`);
    });

    it.each(['%20', '%09', '%22', '%27', '%3C', '%3E', '%28', '%29', '%5B', '%5D', '%7B', '%7D'])('accepts encoded metadata characters %s', character => {
      const prefix = `data:text/plain;name=before${character}after;base64%2C`;
      expect(truncateDataUrls(`${prefix}eA==`)).toBe(`${prefix}...`);
    });

    it('preserves delimiter-free prose with many malformed data prefixes', () => {
      const prose = 'data: missing delimiter '.repeat(2000);
      expect(truncateDataUrls(prose)).toBe(prose);
      expect(truncateDataUrls(`${prose}data:text/plain,hello`)).toBe(`${prose}data:text/plain,...`);
    });

    it.each(['"', "'", '<', '>', ')', ']', '}', '`', ':', '&', '\u2028', '%22', '%27', '%29', '%5D', '%7d', '%60'])(
      'preserves a base64 payload boundary %j and the following reference', boundary => {
        const prefix = 'data:image/png;base64,';
        const suffix = `${boundary} [ref=e2]`;
        expect(truncateDataUrls(`${prefix}AAAA%2B%2F%3D${suffix}`)).toBe(`${prefix}...${suffix}`);
      },
    );
  });

  describe('ARIA snapshot compression', () => {
    it.each([
      {
        name: 'repeated non-interactive ARIA nodes',
        snapshot: repeat(150, i => `- listitem: Item ${i + 1}`).join('\n'),
        removed: 140,
        contains: ['- listitem: Item 1', 'Item 10', '# playwright-compress: 140 repeated ARIA nodes collapsed', 'browser_evaluate()'],
        notContains: ['Item 11', 'Item 150'],
      },
      {
        name: 'repeated ARIA node subtrees',
        snapshot: repeat(150, i => `- listitem:\n  - text: Item ${i + 1}`).join('\n'),
        removed: 280,
        contains: ['Item 10'],
        notContains: ['Item 11', 'Item 150'],
      },
      {
        name: 'repeated non-interactive nodes with refs',
        snapshot: repeat(150, i => `- listitem [ref=e${i + 1}]: Item ${i + 1}`).join('\n'),
        removed: 140,
        contains: ['Item 10', '# playwright-compress: 140 repeated ARIA nodes collapsed'],
        notContains: ['Item 11', 'Item 150'],
      },
      {
        name: 'unrelated repeated siblings under a shared parent with refs',
        snapshot: ['- document:', '  - button "Save" [ref=save]', ...repeat(150, i => `  - text: Item ${i + 1}`)].join('\n'),
        removed: 140,
        contains: ['button "Save" [ref=save]', 'Item 10', '# playwright-compress: 140 repeated ARIA nodes collapsed'],
        notContains: ['Item 11', 'Item 150'],
      },
      {
        name: 'non-interactive lines whose text mentions interactive roles',
        snapshot: repeat(150, i => `- text: Press the button ${i + 1}`).join('\n'),
        removed: 140,
        contains: ['Press the button 10'],
        notContains: ['Press the button 11', 'Press the button 150'],
      },
      {
        name: 'tab-indented siblings',
        snapshot: ['- heading "Intro"', '\t- text: tab-indented', ...repeat(150, i => `- paragraph "Item ${i}"`)].join('\n'),
        removed: 140,
        contains: [],
        notContains: [],
      },
      {
        name: 'carriage-return indented siblings',
        snapshot: ['- list:', ...repeat(150, i => `  - paragraph "Item ${i}"\r`)].join('\n'),
        removed: 140,
        contains: [],
        notContains: [],
      },
    ])('collapses $name', ({ snapshot, removed, contains, notContains }) => {
      const result = compressAriaSnapshot(snapshot);
      expect(result.removed).toBe(removed);
      for (const expected of contains)
        expect(result.output).toContain(expected);
      for (const forbidden of notContains)
        expect(result.output).not.toContain(forbidden);
    });

    it('keeps rare nested role shapes when collapsing repeated card headers', () => {
      const card = (roles: string[]) => ['- article:', ...roles.map(r => `  - ${r}`)].join('\n');
      const title = '\'heading "Title: headline"\'';
      const detail = '\'paragraph "Description: detail"\'';
      const ordinary = card([title, detail]);
      const alert = card([title, '\'status "Payment: pending"\'']);
      const reversed = card([detail, title]);
      const nested = '- article:\n  - heading "Title":\n    - paragraph: Description';
      const result = compressAriaSnapshot([...Array<string>(120).fill(ordinary), alert, reversed, nested].join('\n'));
      expect(result.output).toContain([alert, reversed, nested].join('\n'));
      expect(result.removed).toBe(110 * 3);
    });

    it.each([
      ['snapshots below the safety threshold', () => repeat(50, i => `- listitem: Item ${i + 1}`).join('\n')],
      ['siblings under different parents', () => {
        const items = repeat(75, i => `  - paragraph "Item ${i}"`);
        return ['- list:', ...items, '- list:', ...items].join('\n');
      }],
      ['repeated interactive buttons', () => repeat(150, i => `- button "Action ${i + 1}" [ref=e${i + 1}]`).join('\n')],
      ['focusable range widget refs', () => [
        ...repeat(150, i => `- scrollbar "List scroll ${i + 1}" [ref=scroll-${i + 1}]`),
        ...repeat(150, i => `- separator "Pane splitter ${i + 1}" [ref=splitter-${i + 1}]`),
      ].join('\n')],
      ['cursor-pointer card refs', () => repeat(150, i => `- listitem "Card ${i + 1}" [ref=card-${i + 1}] [cursor=pointer]:\n  - text: Card ${i + 1}`).join('\n')],
      ['non-interactive subtrees with interactive descendants', () => repeat(150, i => `- listitem:\n  - text: Item ${i + 1}\n  - button "Action ${i + 1}" [ref=action-${i + 1}]`).join('\n')],
      ['rows with protected gridcell descendants', () => ['- grid:', ...repeat(150, i => `  - row:\n    - gridcell "Order ${i + 1}" [ref=cell-${i + 1}]`)].join('\n')],
      ['actionable treegrid rows', () => ['- treegrid:', ...repeat(150, i => `  - row "Order ${i + 1}" [ref=row-${i + 1}]:\n    - gridcell "Order ${i + 1}"`)].join('\n')],
      ['deeply nested actionable grid rows without ancestor walks', () => ['- grid:', ...repeat(1500, i => `${'  '.repeat(i + 1)}- row "Order ${i + 1}" [ref=row-${i + 1}]:`)].join('\n')],
      ['descendants of interactive nodes', () => ['- link "Order" [ref=order-link]:', ...repeat(150, i => `  - text: Detail ${i + 1}`)].join('\n')],
    ])('preserves %s', (_name, build) => {
      const snapshot = build();
      expect(compressAriaSnapshot(snapshot)).toEqual({ output: snapshot, removed: 0 });
    });

    it('keeps repeated descendants within a cursor-pointer target only when it carries a ref', () => {
      const snapshot = ['- listitem "Card" [ref=card] [cursor=pointer]:', ...repeat(150, i => `  - text: Detail ${i + 1}`)].join('\n');
      expect(compressAriaSnapshot(snapshot)).toEqual({ output: snapshot, removed: 0 });
      expect(compressAriaSnapshot(snapshot.replace('[ref=card] ', '')).removed).toBe(140);
    });

    describe.skipIf(!canRunAriaSnapshotIntegration)('real Playwright snapshots', () => {
      const browser = useChromiumBrowser();

      async function compressHtml(html: string) {
        const page = await browser.newPage();
        await page.setContent(html);
        const snapshot = await page.ariaSnapshot({ mode: 'ai' });
        return { snapshot, result: compressAriaSnapshot(snapshot) };
      }

      it.each([
        {
          name: 'list snapshots with non-actionable refs',
          html: `<ul>${repeat(150, i => `<li>Item ${i + 1}</li>`).join('')}</ul>`,
          label: 'Item', snapshotIncludes: '[ref=', outputIncludes: [],
        },
        {
          name: 'lists inside landmarks',
          html: `<main><ul>${repeat(150, i => `<li>Item ${i + 1}</li>`).join('')}</ul></main>`,
          label: 'Item', snapshotIncludes: 'main', outputIncludes: ['main'],
        },
        {
          name: 'repeated cards with headings while keeping rare status cards',
          html: `<main>${repeat(150, i => `<article><h2>Title ${i + 1}</h2><p>Summary ${i + 1}</p></article>`).join('')}<article><h2>Order</h2><p role="status">Payment pending</p></article></main>`,
          label: 'Title', snapshotIncludes: 'Title 150', outputIncludes: ['Payment pending'],
        },
        {
          name: 'plain table rows',
          html: `<table><tbody>${repeat(150, i => `<tr><td>Order ${i + 1}</td><td>Status ${i + 1}</td></tr>`).join('')}</tbody></table>`,
          label: 'Order', snapshotIncludes: 'Order 150', outputIncludes: [],
        },
      ])('compresses $name', async ({ html, label, snapshotIncludes, outputIncludes }) => {
        const { snapshot, result } = await compressHtml(html);
        expect(snapshot).toContain(snapshotIncludes);
        expect(snapshot).toContain(`${label} 150`);
        expect(result.removed).toBeGreaterThan(0);
        expect(result.output).toContain(`${label} 10`);
        expect(result.output).not.toContain(`${label} 11`);
        expect(result.output).not.toContain(`${label} 150`);
        expect(result.output).toContain('playwright-compress:');
        for (const text of outputIncludes)
          expect(result.output).toContain(text);
      });

      it.each([
        { name: 'slider controls', html: `<main>${repeat(150, i => `<input type="range" aria-label="Volume ${i + 1}" min="0" max="100" value="50">`).join('')}</main>`, label: 'Volume' },
        { name: 'combobox controls', html: `<main>${repeat(150, i => `<select aria-label="Choice ${i + 1}"><option>One</option><option>Two</option></select>`).join('')}</main>`, label: 'Choice' },
        { name: 'actionable grid rows', html: `<div role="grid">${repeat(150, i => `<div role="row" tabindex="0" aria-label="Order ${i + 1}"><span role="gridcell">Order ${i + 1}</span><span role="gridcell">Status ${i + 1}</span></div>`).join('')}</div>`, label: 'Order' },
      ])('preserves $name', async ({ html, label }) => {
        const { snapshot, result } = await compressHtml(html);
        expect(snapshot).toContain(`${label} 150`);
        expect(result).toEqual({ output: snapshot, removed: 0 });
        expect(result.output).toContain(`${label} 11`);
      });
    });
  });
});
