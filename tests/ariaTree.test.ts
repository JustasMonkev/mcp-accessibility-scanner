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
    const inert = ['- main:', ...Array.from({ length: 80 }, (_, index) => `  - heading "Heading ${index}" [level=2]`)].join('\n');
    expect(diffAriaSnapshots(inert, inert)).toEqual({ changed: '', removed: [] });
  });

  it('shows the sibling right before an added node so its position can be read off the previous snapshot', () => {
    const list = (items: string[]) => ['- list [ref=e1]:', ...items.map(item => `  - ${item}`)].join('\n');
    const [a, b, c, added] = ['listitem "A" [ref=e2]', 'listitem "B" [ref=e3]', 'listitem "C" [ref=e4]', 'listitem "New" [ref=e9]'];
    const previous = list([a, b, c]);
    const changed = (lines: string[]) => ({ changed: list(lines), removed: [] });

    expect(diffAriaSnapshots(previous, list([added, a, b, c]))).toEqual(changed([added]));
    expect(diffAriaSnapshots(previous, list([a, added, b, c]))).toEqual(changed([a, added]));
    expect(diffAriaSnapshots(previous, list([a, b, c, added]))).toEqual(changed([c, added]));
  });

  it('declines to diff when surviving elements were reordered', () => {
    const lines = before.split('\n');
    const reordered = [...lines.slice(0, 7), lines[8], lines[7], ...lines.slice(9)].join('\n');
    expect(diffAriaSnapshots(before, reordered)).toBeUndefined();
  });
});

type Line = { line: string, children: Line[] };

function refOfLine(line: string): string | undefined {
  return /\[ref=([^\]]+)\]/.exec(line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/:(?: .*)?$/, ''))?.[1];
}

function parseLines(yaml: string): Line {
  const root: Line = { line: '', children: [] };
  const stack: { indent: number, node: Line }[] = [{ indent: -1, node: root }];
  for (const text of yaml ? yaml.split('\n') : []) {
    const indent = text.length - text.trimStart().length;
    while (stack[stack.length - 1].indent >= indent)
      stack.pop();
    const node = { line: text.trimStart(), children: [] };
    stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  return root;
}

function printLines(root: Line): string {
  const out: string[] = [];
  const visit = (node: Line, depth: number) => {
    for (const child of node.children) {
      out.push('  '.repeat(depth) + child.line);
      visit(child, depth + 1);
    }
  };
  visit(root, 0);
  return out.join('\n');
}

function replay(previous: string, delta: { changed: string, removed: string[] }): string {
  const root = parseLines(previous);
  const removed = new Set(delta.removed.map(refOfLine));
  const index = new Map<string, Line>();
  const prune = (node: Line) => {
    node.children = node.children.filter(child => !removed.has(refOfLine(child.line)) || refOfLine(child.line) === undefined);
    for (const child of node.children) {
      const ref = refOfLine(child.line);
      if (ref !== undefined)
        index.set(ref, child);
      prune(child);
    }
  };
  prune(root);
  const merge = (target: Line, patch: Line) => {
    if (patch.children.some(child => refOfLine(child.line) === undefined))
      target.children = target.children.filter(child => refOfLine(child.line) !== undefined);
    let anchor: Line | undefined;
    for (const child of patch.children) {
      const ref = refOfLine(child.line);
      let node = ref === undefined ? undefined : index.get(ref);
      if (node) {
        node.line = child.line;
      } else {
        node = { line: child.line, children: [] };
        if (ref !== undefined)
          index.set(ref, node);
        target.children.splice(anchor ? target.children.indexOf(anchor) + 1 : 0, 0, node);
      }
      merge(node, child);
      anchor = node;
    }
  };
  merge(root, parseLines(delta.changed));
  return printLines(root);
}

type Model = { ref?: string, role: string, name?: string, states: string[], inline?: string, leaf?: string, children: Model[] };

const names = ['Code [ref=shown]', 'a ] b [', 'say "hi" [ref=e1]', 'x: y', 'back\\slash', 'Plain', 'Go'];
const inlines = ['Item', 'see [ref=e5]', 'a "quoted" [x]', 'ok'];
const leaves = ['text: Removal notice', 'text: a [ref=e9]', '/url: /x?[ref=e2]', 'text: "q"', 'text: Plain'];

function printModel(nodes: Model[], depth = 0): string[] {
  return nodes.flatMap(node => {
    const pad = '  '.repeat(depth);
    if (node.leaf !== undefined)
      return [`${pad}- ${node.leaf}`];
    const head = `${node.role}${node.name === undefined ? '' : ' ' + JSON.stringify(node.name)}${node.states.map(state => ` [${state}]`).join('')}${node.ref ? ` [ref=${node.ref}]` : ''}`;
    const tail = node.children.length ? ':' : node.inline !== undefined ? `: ${node.inline}` : '';
    return [`${pad}- ${head}${tail}`, ...printModel(node.children, depth + 1)];
  });
}

function randomPagePair(seed: number): [string, string] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
  let nextRef = 1;
  const element = (depth: number): Model => {
    if (random() < 0.25)
      return { role: '', states: [], leaf: pick(leaves), children: [] };
    const node: Model = { ref: random() < 0.03 ? undefined : `e${nextRef++}`, role: pick(['button', 'listitem', 'generic', 'link']), name: random() < 0.6 ? pick(names) : undefined, states: random() < 0.2 ? ['checked'] : [], children: [] };
    if (depth < 3 && random() < 0.5)
      node.children = Array.from({ length: 1 + Math.floor(random() * 4) }, () => element(depth + 1));
    else if (random() < 0.4)
      node.inline = pick(inlines);
    return node;
  };
  const root: Model = { role: '', states: [], children: Array.from({ length: 1 + Math.floor(random() * 3) }, () => element(0)) };
  const before = printModel(root.children).join('\n');
  const all = (node: Model): Model[] => [node, ...node.children.flatMap(all)];
  const containers = () => all(root).filter(node => node === root || (node.leaf === undefined && node.ref));
  for (let count = Math.floor(random() * 4); count > 0; count--) {
    const nodes = all(root).slice(1);
    const parent = pick(containers());
    const at = Math.floor(random() * (parent.children.length + 1));
    const target = nodes.length ? pick(nodes) : undefined;
    const holder = target && all(root).find(node => node.children.includes(target));
    const mutation = Math.floor(random() * 7);
    if (mutation === 0 && target && target.leaf === undefined) {
      target.states = target.states.length ? [] : ['checked'];
    } else if (mutation === 1 && target) {
      if (target.leaf === undefined)
        target.name = pick(names);
      else
        target.leaf = pick(leaves);
    } else if (mutation === 2 && target && holder) {
      holder.children.splice(holder.children.indexOf(target), 1);
    } else if (mutation === 3 || mutation === 4) {
      parent.children.splice(at, 0, mutation === 3 ? element(2) : { role: '', states: [], leaf: pick(leaves), children: [] });
      parent.inline = undefined;
    } else if (mutation === 5 && target && holder && parent !== target && !all(target).includes(parent)) {
      holder.children.splice(holder.children.indexOf(target), 1);
      parent.children.splice(Math.min(at, parent.children.length), 0, target);
      parent.inline = undefined;
    } else if (mutation === 6 && target?.ref && random() < 0.5) {
      target.ref = `e${nextRef++}`;
    }
  }
  return [before, printModel(root.children).join('\n')];
}

describe('diffAriaSnapshots replay', () => {
  it('reads refs only outside the quoted name', () => {
    const previous = ['- main [ref=e1]:', '  - button "Code [ref=shown]" [ref=e2]', '  - button "Other" [ref=e3]'].join('\n');
    const current = previous.replace('[ref=e2]', '[ref=e102]');
    expect(diffAriaSnapshots(previous, current)).toEqual({
      changed: ['- main [ref=e1]:', '  - button "Code [ref=shown]" [ref=e102]'].join('\n'),
      removed: ['- button "Code [ref=shown]" [ref=e2]'],
    });
  });

  it('declines to diff when a text line disappears and nothing shown could say so', () => {
    const buttons = Array.from({ length: 35 }, (_, index) => `  - button "B${index}" [ref=e${index + 2}]`);
    const previous = ['- generic [ref=e1]:', '  - text: Removal notice', ...buttons].join('\n');
    expect(diffAriaSnapshots(previous, ['- generic [ref=e1]:', ...buttons].join('\n'))).toBeUndefined();
  });

  it('compares each element\'s content once, so interleaved text and elements under one parent diff in linear time', () => {
    const fastestDiffMs = (size: number) => {
      const previous = ['- main [ref=e0]:', ...Array.from({ length: size }, (_, index) => `  - text: Hello ${index}\n  - link "Open" [ref=e${index + 1}]`)].join('\n');
      const current = previous.replace('"Open"', '"Done"');
      let fastest = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        const delta = diffAriaSnapshots(previous, current);
        fastest = Math.min(fastest, performance.now() - start);
        expect(delta).toEqual({ changed: ['- main [ref=e0]:', '  - link "Done" [ref=e1]'].join('\n'), removed: [] });
      }
      return fastest;
    };
    const small = fastestDiffMs(2000);
    const large = fastestDiffMs(32000);
    expect(large / small, `${small} ms for 2,000 pairs, ${large} ms for 32,000`).toBeLessThan(64);
  }, 60_000);

  it('lets a reader holding the previous tree rebuild the current one from every diff it returns', () => {
    let diffs = 0;
    fc.assert(fc.property(fc.integer(), seed => {
      const [previous, current] = randomPagePair(seed);
      expect(printLines(parseLines(current))).toBe(current);
      const delta = diffAriaSnapshots(previous, current);
      if (!delta)
        return;
      diffs++;
      expect(replay(previous, delta)).toBe(current);
    }), { numRuns: 2000 });
    expect(diffs).toBeGreaterThan(600);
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

  it('elides a sibling only when its state sits where it sits in a shown sibling', () => {
    const row = (index: number, yes: boolean) => [
      `    - row [ref=r${index}]:`,
      `      - cell "Statement ${index}: ${'the service met my expectations '.repeat(5)}" [ref=c${index}]`,
      `      - radio "Yes"${yes ? ' [checked]' : ''} [ref=y${index}]`,
      `      - radio "No"${yes ? '' : ' [checked]'} [ref=n${index}]`,
    ];
    const rows = Array.from({ length: 30 }, (_, index) => row(index, index < 12));
    const input = ['- table [ref=t1]:', '  - rowgroup [ref=t2]:', ...rows.flat()].join('\n');
    expect(input.length).toBeGreaterThan(8000);
    const rowElision = (count: number) => `    # ${count} more row elided (same structure as above); see the full snapshot file`;

    expect(elideAriaSnapshot(input)).toEqual({
      yaml: ['- table [ref=t1]:', '  - rowgroup [ref=t2]:', ...rows.slice(0, 10).flat(), rowElision(2), ...rows.slice(12, 22).flat(), rowElision(8)].join('\n'),
      elided: 10,
    });
  });

  it('keeps every sibling with an expanded or invalid state the run does not share, however many there are', () => {
    const single = (index: number, node: string) => [`    - listitem [ref=i${index}]:`, `      - ${node}`];
    const items = Array.from({ length: 120 }, (_, index) => {
      if (index >= 20 && index < 35)
        return single(index, `button "Item ${index}" [expanded] [ref=b${index}]`);
      if (index >= 50 && index < 65)
        return single(index, `textbox "Item ${index}" [invalid] [ref=t${index}]`);
      return item(index);
    });

    expect(elideAriaSnapshot(tree(items)).yaml).toBe([
      '- main [ref=e1]:',
      '  - heading "Catalog" [level=1] [ref=e2]',
      '  - list [ref=e3]:',
      ...items.slice(0, 10).flat(),
      elisionLine(10),
      ...items.slice(20, 35).flat(),
      elisionLine(15),
      ...items.slice(50, 65).flat(),
      elisionLine(55),
    ].join('\n'));
  });

  it('counts each same-role block on its own and ignores element boxes when comparing structure', () => {
    const boxed = (index: number) => [
      `    - listitem [ref=i${index}] [box=0,${index * 40},800,40]:`,
      `      - link "Item ${index} ${'with a long product description '.repeat(8)}" [ref=l${index}] [box=8,${index * 40 + 8},400,20] [cursor=pointer]:`,
      `        - /url: /item-${index}`,
    ];
    const first = Array.from({ length: 15 }, (_, index) => boxed(index));
    const second = Array.from({ length: 15 }, (_, index) => boxed(index + 15));
    const input = tree([...first, ['    - separator [ref=s1]'], ...second]);
    expect(input.length).toBeGreaterThan(8000);

    expect(elideAriaSnapshot(input)).toEqual({
      yaml: [
        '- main [ref=e1]:',
        '  - heading "Catalog" [level=1] [ref=e2]',
        '  - list [ref=e3]:',
        ...first.slice(0, 10).flat(),
        elisionLine(5),
        '    - separator [ref=s1]',
        ...second.slice(0, 10).flat(),
        elisionLine(5),
      ].join('\n'),
      elided: 10,
    });
  });

  it('elides only snapshots over 8000 characters', () => {
    const short = tree(Array.from({ length: 30 }, (_, index) => item(index)));
    const padded = (length: number) => short.replace('"Catalog"', `"Catalog${'.'.repeat(length - short.length)}"`);
    expect(padded(8000).length).toBe(8000);
    expect(elideAriaSnapshot(padded(8000))).toEqual({ yaml: padded(8000), elided: 0 });
    expect(elideAriaSnapshot(padded(8001)).elided).toBe(20);
  });

  it('never elides same-structure siblings that contain a heading or a landmark', () => {
    const titled = (index: number, role: string) => [`    - listitem [ref=i${index}]:`, `      - ${role} "Section ${index} ${'about accessible design '.repeat(9)}" [ref=h${index}]`];
    const input = tree([
      ...Array.from({ length: 15 }, (_, index) => titled(index, 'heading')),
      ...Array.from({ length: 15 }, (_, index) => titled(index + 15, 'navigation')),
    ]);
    expect(input.length).toBeGreaterThan(8000);

    expect(elideAriaSnapshot(input)).toEqual({ yaml: input, elided: 0 });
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
