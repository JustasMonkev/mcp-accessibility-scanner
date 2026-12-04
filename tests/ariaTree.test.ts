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

import { describe, expect, it } from 'vitest';

import { diffAriaSnapshots, elideAriaSnapshot } from '../src/utils/ariaTree.js';

const before = [
  '- generic [ref=e1]:',
  '  - banner [ref=e2]:',
  '    - link "Home" [ref=e3] [cursor=pointer]:',
  '      - /url: /home',
  '  - main [ref=e4]:',
  '    - button "Menu" [ref=e5]',
  '    - list [ref=e6]:',
  '      - listitem [ref=e7]: One',
  '      - listitem [ref=e8]: Two',
  '      - listitem [ref=e9]:',
  '        - link "Three" [ref=e10] [cursor=pointer]:',
  '          - /url: /three',
].join('\n');

describe('diffAriaSnapshots', () => {
  it('returns changed and added nodes under their ancestors, and only the roots of removed subtrees', () => {
    const after = [
      '- generic [ref=e1]:',
      '  - banner [ref=e2]:',
      '    - link "Home" [ref=e3] [cursor=pointer]:',
      '      - /url: /home',
      '  - main [ref=e4]:',
      '    - button "Menu" [expanded] [ref=e5]',
      '    - list [ref=e6]:',
      '      - listitem [ref=e7]: One',
      '      - listitem [ref=e8]: Two!',
      '    - dialog "Menu" [ref=e11]:',
      '      - button "Close" [ref=e12]',
    ].join('\n');

    expect(diffAriaSnapshots(before, after)).toEqual({
      changed: [
        '- generic [ref=e1]:',
        '  - main [ref=e4]:',
        '    - button "Menu" [expanded] [ref=e5]',
        '    - list [ref=e6]:',
        '      - listitem [ref=e8]: Two!',
        '    - dialog "Menu" [ref=e11]:',
        '      - button "Close" [ref=e12]',
      ].join('\n'),
      removed: ['- listitem [ref=e9]:'],
    });
  });

  it('reports a text change inside an element through that element', () => {
    const after = before.replace('- /url: /three', '- /url: /four');
    expect(diffAriaSnapshots(before, after)).toEqual({
      changed: [
        '- generic [ref=e1]:',
        '  - main [ref=e4]:',
        '    - list [ref=e6]:',
        '      - listitem [ref=e9]:',
        '        - link "Three" [ref=e10] [cursor=pointer]:',
        '          - /url: /four',
      ].join('\n'),
      removed: [],
    });
  });

  it('reports no changes for an identical tree', () => {
    expect(diffAriaSnapshots(before, before)).toEqual({ changed: '', removed: [] });
  });

  it('declines to diff when surviving elements were reordered', () => {
    const lines = before.split('\n');
    const reordered = [...lines.slice(0, 7), lines[8], lines[7], ...lines.slice(9)].join('\n');
    expect(diffAriaSnapshots(before, reordered)).toBeUndefined();
  });
});

describe('elideAriaSnapshot', () => {
  const item = (index: number, link = `link "Item ${index}" [ref=l${index}] [cursor=pointer]`) => [
    `    - listitem [ref=i${index}]:`,
    `      - ${link}:`,
    `        - /url: /item-${index}`,
  ];
  const tree = (items: string[][]) => [
    '- main [ref=e1]:',
    '  - heading "Catalog" [level=1] [ref=e2]',
    '  - list [ref=e3]:',
    ...items.flat(),
  ].join('\n');
  const elisionLine = (count: number) => `    # ${count} more listitem elided (same structure as above); see the full snapshot file`;

  it('keeps small trees byte-identical', () => {
    const small = tree(Array.from({ length: 30 }, (_, index) => item(index)));
    expect(small.length).toBeLessThan(8000);
    expect(elideAriaSnapshot(small)).toEqual({ yaml: small, elided: 0 });
  });

  it('elides long homogeneous sibling runs after the first ten but keeps nodes that differ or must stay visible', () => {
    const special = new Map<number, string[]>([
      [14, item(14, 'link "Item 14" [active] [ref=l14] [cursor=pointer]')],
      [20, item(20, 'link "Item 20" [disabled] [ref=l20] [cursor=pointer]')],
      [26, ['    - listitem [ref=i26]:', '      - checkbox "Item 26" [checked] [ref=l26]']],
      [32, ['    - listitem [ref=i32]:', '      - heading "Item 32" [level=2] [ref=l32]']],
      [38, ['    - listitem [ref=i38]:', '      - status [ref=l38]: Saved']],
      [44, ['    - listitem [ref=i44]:', '      - dialog "Item 44" [ref=l44]']],
      [50, ['    - listitem [ref=i50]:', '      - navigation "Item 50" [ref=l50]']],
    ]);
    const items = Array.from({ length: 120 }, (_, index) => special.get(index) ?? item(index));
    const input = tree(items);
    const kept = (from: number, to: number) => items.slice(from, to).flat();

    const result = elideAriaSnapshot(input);

    expect(result.yaml).toBe([
      '- main [ref=e1]:',
      '  - heading "Catalog" [level=1] [ref=e2]',
      '  - list [ref=e3]:',
      ...kept(0, 10),
      elisionLine(4),
      ...kept(14, 15),
      elisionLine(5),
      ...kept(20, 21),
      elisionLine(5),
      ...kept(26, 27),
      elisionLine(5),
      ...kept(32, 33),
      elisionLine(5),
      ...kept(38, 39),
      elisionLine(5),
      ...kept(44, 45),
      elisionLine(5),
      ...kept(50, 51),
      elisionLine(69),
    ].join('\n'));
    expect(result.elided).toBe(4 + 5 * 6 + 69);
  });

  it('keeps the first ten siblings of each structure in a mixed run and every sibling whose state the run does not share', () => {
    const plain = (index: number) => [`    - listitem [ref=i${index}]: Item ${index}`];
    const items = Array.from({ length: 200 }, (_, index) => {
      if (index === 25)
        return [`    - listitem [selected] [ref=i25]: Item 25`];
      if (index === 40)
        return item(40, 'link "Item 40" [selected] [ref=l40] [cursor=pointer]');
      return index % 2 ? plain(index) : item(index);
    });
    const result = elideAriaSnapshot(tree(items));

    expect(result.yaml).toBe([
      '- main [ref=e1]:',
      '  - heading "Catalog" [level=1] [ref=e2]',
      '  - list [ref=e3]:',
      ...items.slice(0, 20).flat(),
      elisionLine(5),
      ...items[25],
      elisionLine(14),
      ...items[40],
      elisionLine(159),
    ].join('\n'));
  });

  it('elides a run whose shared state every sibling has, and never leaves a single sibling behind an elision line', () => {
    const pressed = (index: number) => item(index, `link "Item ${index}" [pressed] [ref=l${index}] [cursor=pointer]`);
    const items = Array.from({ length: 120 }, (_, index) => index === 11 ? item(11, `button "Item 11" [pressed] [ref=l11]`) : pressed(index));
    const result = elideAriaSnapshot(tree(items));

    expect(result.yaml).toBe([
      '- main [ref=e1]:',
      '  - heading "Catalog" [level=1] [ref=e2]',
      '  - list [ref=e3]:',
      ...items.slice(0, 12).flat(),
      elisionLine(108),
    ].join('\n'));
    expect(result.elided).toBe(108);
  });
});
