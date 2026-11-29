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
import { expect, it } from 'vitest';

import { compressAriaSnapshot } from '../src/utils/ariaCompression.js';
import { truncateDataUrls } from '../src/utils/dataUrl.js';
import { truncateToUtf8Bytes } from '../src/utils/fileUtils.js';
import { createUrlRedactor } from '../src/utils/urlRedaction.js';

it('abbreviates only the data payload, preserving adjacent source locations, query fields and snapshot refs', () => {
  const payload = fc.uint8Array({ minLength: 1, maxLength: 96 }).map(bytes => Buffer.from(bytes).toString('base64'));
  const wrapper = fc.constantFrom(['İ source "Ø ', ':18'], ['?image=', '&next=kept'], ['- link "url(', ')" [ref=e7]'], ['%22', '%22'], ['[', ']']);
  const prefix = fc.constantFrom('data:;base64,', 'DATA:text/plain;BASE64%2C', 'DaTa%3Aimage%2Fpng%3Bbase64%2c');
  fc.assert(fc.property(fc.array(fc.tuple(wrapper, prefix, payload), { minLength: 1 }), entries => {
    const render = (compact: boolean) => entries.map(([[left, right], header, bytes]) =>
      left + header + (compact ? '...' : encodeURIComponent(bytes)) + right).join('\n');
    expect(truncateDataUrls(render(false))).toBe(render(true));
  }));
});

it('does not treat embedded token names or malformed metadata as data URLs', () => {
  const before = fc.constantFrom('metadata:', 'my-data:', 'some_data:', 'x%61data:', 'data:bad ', 'data:%fg/');
  fc.assert(fc.property(before, fc.uint8Array(), (prefix, bytes) => {
    const input = prefix + 'text/plain,' + Buffer.from(bytes).toString('hex');
    expect(truncateDataUrls(input)).toBe(input);
  }));
});

it('keeps wrapped raw SVG data out of the compact text without consuming the next field', () => {
  const punctuation = fc.string({ unit: fc.constantFrom('a', '1:42', '&amp;', ' ', '\t', 'é') });
  const wrapper = fc.constantFrom(['url(', ')'], ['?src=', '&keep=visible'], ['"', '" [ref=e19]'], ['', ':19']);
  fc.assert(fc.property(punctuation, wrapper, fc.boolean(), (value, [before, after], encoded) => {
    const svg = '<svg><text>content' + value + 'end</text></svg>';
    const prefix = before + 'data:image/svg+xml,';
    expect(truncateDataUrls(prefix + (encoded ? encodeURIComponent(svg) : svg) + after)).toBe(prefix + '...' + after);
  }));
});

it('redacts nonempty values of selected URL parameters without changing repeated keys, delimiters or the fragment', () => {
  const parameter = fc.tuple(fc.constantFrom('a.b', 'A.B', 'axb', 'keep', 'token', 'TOKEN', 'tokens'),
      fc.string({ unit: fc.constantFrom('a', 'b', '%20', '%26', '%2F') }));
  const redact = createUrlRedactor(['a.b', 'token'])!;
  fc.assert(fc.property(fc.array(parameter, { minLength: 1, maxLength: 20 }), pairs => {
    const render = (redacted: boolean) => '#/path?' + pairs.map(([key, value]) =>
      key + '=' + (redacted && value && ['a.b', 'token'].includes(key.toLowerCase()) ? 'REDACTED' : value)).join('&');
    expect(redact(render(false))).toBe(render(true));
    expect(redact(render(true))).toBe(render(true));
  }));
});

it('returns the longest prefix of whole code points within the filename byte budget', () => {
  const name = fc.string({ unit: fc.constantFrom('a', 'é', '€', '𐀀', '\ud800', '\udfff') });
  fc.assert(fc.property(name, fc.integer({ min: 0, max: 40 }), (input, budget) => {
    const chars = Array.from(input);
    while (Buffer.byteLength(chars.join('')) > budget)
      chars.pop();
    expect(truncateToUtf8Bytes(input, budget)).toBe(chars.join(''));
  }));
});

it('collapses entire repeated sibling subtrees while retaining distinct nested shapes and actionable refs', () => {
  const role = fc.constantFrom('button', 'link', 'scrollbar', 'gridcell', 'separator', 'generic [cursor=pointer]');
  fc.assert(fc.property(fc.array(role, { minLength: 1 }), fc.integer({ min: 98, max: 140 }), fc.nat(90), (roles, repeats, insertAt) => {
    const article = (name: string, child: string) => `  - article "${name}":\n    - group:\n      - ${child}`;
    const repeated = Array.from({ length: repeats }, (_, i) => article(String(i), 'text "body"'));
    const rare = [article('rare', 'status "body"'), ...roles.map((role, i) => article('action ' + i, role + ' [ref=e' + i + ']'))];
    const tree = (items: string[]) => '- main:\n' + items.join('\n');
    const original = tree([...repeated.slice(0, insertAt), ...rare, ...repeated.slice(insertAt)]);
    const { output, removed } = compressAriaSnapshot(original);
    if (repeats <= 100) {
      expect(output).toBe(original);
      expect(removed).toBe(0);
    } else {
      const expected = tree([...repeated.slice(0, Math.min(10, insertAt)), ...rare, ...repeated.slice(insertAt, 10)]);
      expect(output.split('\n# playwright-compress:')[0]).toBe(expected);
      expect(removed).toBe((repeats - 10) * 3);
    }
  }));
});

it('keeps inter-element whitespace inside a literal SVG, including nested, self-closing and quoted elements', () => {
  const space = fc.string({ unit: fc.constantFrom(' ', '\t'), minLength: 1, maxLength: 8 });
  const children = fc.array(fc.constantFrom('<text>label</text>', '<g/>', '<svg><svg/></svg>', '<!-- example: </svg> -->', '<text><![CDATA[</svg>]]></text>'), { minLength: 1, maxLength: 8 });
  fc.assert(fc.property(space, children, fc.boolean(), (gap, elements, quoted) => {
    const intro = quoted ? '- img "data:image/svg+xml,' : '[LOG] data:image/svg+xml,';
    const suffix = quoted ? '" [ref=e1]' : ' done @ app.js:7';
    const svg = '<svg width="20">' + gap + elements.join(gap) + gap + '</svg>';
    expect(truncateDataUrls(intro + svg + suffix)).toBe(intro + '...' + suffix);
  }), { examples: [[' ', ['<g/>'], false], ['\t', ['<text>Test</text>'], true]] });
});

it('preserves the next wrapper and source location even after a row of partial SVG roots', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 120 }), fc.nat(300), fc.constantFrom(' ', '\n'), (count, line, separator) => {
    const partial = '"data:image/svg+xml,<svg>" [ref=e2]';
    const end = 'data:image/svg+xml,<svg/>:' + line;
    expect(truncateDataUrls((partial + separator).repeat(count) + end))
        .toBe(('"data:image/svg+xml,..." [ref=e2]' + separator).repeat(count) + 'data:image/svg+xml,...:' + line);
  }));
});

it('keeps the surrounding fields when an unrelated value closes a partial SVG', () => {
  const partial = fc.constantFrom('<svg>', '<svg width="20"><g/>', '<svg> <text>unfinished');
  const ref = fc.integer({ min: 1, max: 1000 });
  fc.assert(fc.property(partial, ref, fc.constantFrom('"', "'"), (svg, id, quote) => {
    const prefix = 'data:image/svg+xml,';
    const suffix = quote + ' [ref=e' + id + '] - text "literal </svg>" [ref=e' + (id + 1) + ']';
    expect(truncateDataUrls('- img ' + quote + prefix + svg + suffix)).toBe('- img ' + quote + prefix + '...' + suffix);
    const json = (payload: string) => JSON.stringify({ url: prefix + payload, label: '</svg>' });
    expect(truncateDataUrls(json(svg))).toBe(json('...'));
    const list = (payload: string) => JSON.stringify([prefix + payload, id, 'literal </svg>']);
    expect(truncateDataUrls(list(svg))).toBe(list('...'));
  }), { examples: [['<svg>', 1, '"'], ['<svg> <text>unfinished', 2, "'"]] });
});

it('keeps quotes that belong to SVG text and attributes inside the payload', () => {
  const svg = `<svg data-label='", "example":' width="20"><text>"Hello", said the label &quot;, "next"</text><![CDATA[" [ref=e2]]]></svg>`;
  const prefix = '- img "data:image/svg+xml,';
  expect(truncateDataUrls(prefix + svg + '" [ref=e7]')).toBe(prefix + '..." [ref=e7]');
  const serialized = JSON.stringify({ url: 'data:image/svg+xml,<svg><text>literal " [ref=e2]</text></svg>', label: 'kept' });
  expect(truncateDataUrls(serialized)).toBe(JSON.stringify({ url: 'data:image/svg+xml,...', label: 'kept' }));
});

it('keeps field-like quotes inside a complete SVG root as payload', () => {
  const ref = fc.integer({ min: 1, max: 1000 });
  fc.assert(fc.property(ref, fc.constantFrom('"', "'"), (id, quote) => {
    const svg = '<svg><text>literal ' + quote + ' [ref=e' + id + '] private data</text></svg>';
    const prefix = '- img ' + quote + 'data:image/svg+xml,';
    const suffix = quote + ' [ref=e' + (id + 1) + ']';
    expect(truncateDataUrls(prefix + svg + suffix)).toBe(prefix + '...' + suffix);
  }), { examples: [[2, '"']] });
});

it('stops SVG lookahead at an unquoted wrapper close', () => {
  const pairs = fc.constantFrom(['(', ')'], ['[', ']'], ['{', '}']);
  const partial = fc.constantFrom('<svg>', '<svg width="20"><g/>');
  fc.assert(fc.property(pairs, partial, ([open, close], svg) => {
    const suffix = close + ' visible </svg> trailing';
    expect(truncateDataUrls('url' + open + 'data:image/svg+xml,' + svg + suffix)).toBe('url' + open + 'data:image/svg+xml,...' + suffix);
  }), { examples: [[['(', ')'], '<svg>']] });
  const text = 'url(data:image/svg+xml,<svg><text>a) b</text></svg>) done';
  expect(truncateDataUrls(text)).toBe('url(data:image/svg+xml,...) done');
});

it('keeps paired field-like quotes inside a nested SVG element as payload', () => {
  const ref = fc.integer({ min: 1, max: 1000 });
  fc.assert(fc.property(ref, fc.constantFrom('"', "'"), (id, quote) => {
    const svg = '<svg><text>literal ' + quote + ' [ref=e' + id + '] secret ' + quote + ' text</text></svg>';
    const prefix = '- img ' + quote + 'data:image/svg+xml,';
    const suffix = quote + ' [ref=e' + (id + 1) + ']';
    expect(truncateDataUrls(prefix + svg + suffix)).toBe(prefix + '...' + suffix);
  }), { examples: [[1, '"']] });
});

it('stops SVG lookahead at a source location suffix', () => {
  const line = fc.integer({ min: 1, max: 100_000 });
  fc.assert(fc.property(line, fc.constantFrom('<svg>', '<svg width="20"><g/>'), (at, svg) => {
    const suffix = ':' + at + ' visible </svg> trailing';
    expect(truncateDataUrls('[LOG] data:image/svg+xml,' + svg + suffix)).toBe('[LOG] data:image/svg+xml,...' + suffix);
  }), { examples: [[19, '<svg>']] });
  expect(truncateDataUrls('[LOG] data:image/svg+xml,<svg><text>at:19 ok</text></svg> done'))
      .toBe('[LOG] data:image/svg+xml,... done');
});

it('truncates many complete SVG URLs with field-like quotes in linear time', () => {
  const entry = '"data:image/svg+xml,<svg><text>" [ref=e1]</text></svg>" ';
  const text = entry.repeat(8000);
  const start = performance.now();
  const result = truncateDataUrls(text);
  const elapsed = performance.now() - start;
  expect(result).toBe('"data:image/svg+xml,..." '.repeat(8000));
  expect(elapsed).toBeLessThan(1500);
});
