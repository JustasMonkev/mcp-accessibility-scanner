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

const stateTokenPattern = /^\[(?:active|checked|disabled|expanded|invalid|pressed|selected)\b/;
const elisionMinChars = 8000;
const keptSiblings = 10;
const alwaysShownRoles = new Set([
  'alert', 'alertdialog', 'banner', 'complementary', 'contentinfo', 'dialog', 'form', 'heading',
  'log', 'main', 'marquee', 'navigation', 'region', 'search', 'status', 'timer',
]);

export function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

export function parentIndices(lines: string[], indents: number[]): number[] {
  const parents = new Array<number>(lines.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    while (stack.length && indents[stack[stack.length - 1]] >= indents[i])
      stack.pop();
    parents[i] = stack[stack.length - 1] ?? -1;
    if (lines[i].trim())
      stack.push(i);
  }
  return parents;
}

export function addPath(path: Set<number>, parents: number[], index: number) {
  for (let current = index; current !== -1 && !path.has(current); current = parents[current])
    path.add(current);
}

type RefTree = {
  lines: string[];
  parents: number[];
  ownerKeys: string[];
  heads: Map<string, number>;
  units: Map<string, string>;
  leaves: Map<string, number>;
};

function parseRefTree(yaml: string): RefTree | undefined {
  const lines = yaml.split('\n');
  const parents = parentIndices(lines, lines.map(indentOf));
  const ownerKeys: string[] = [];
  const heads = new Map<string, number>();
  const units = new Map<string, string>();
  const leaves = new Map<string, number>();
  const append = (key: string, part: string) => units.set(key, (units.get(key) ?? '') + '\n' + part);
  for (let i = 0; i < lines.length; i++) {
    if (parents[i] !== -1 && heads.get(ownerKeys[parents[i]]) !== parents[i])
      return undefined;
    const parentKey = parents[i] === -1 ? '' : ownerKeys[parents[i]];
    const ref = refOf(lines[i]);
    if (ref === undefined) {
      ownerKeys.push(parentKey);
      if (lines[i].trim())
        leaves.set(parentKey, (leaves.get(parentKey) ?? 0) + 1);
      append(parentKey, lines[i]);
      continue;
    }
    if (heads.has(ref))
      return undefined;
    ownerKeys.push(ref);
    heads.set(ref, i);
    units.set(ref, `${parentKey}\n${lines[i]}`);
    append(parentKey, `\0${ref}`);
  }
  return { lines, parents, ownerKeys, heads, units, leaves };
}

function parentKeyOf(tree: RefTree, index: number): string {
  return tree.parents[index] === -1 ? '' : tree.ownerKeys[tree.parents[index]];
}

export function diffAriaSnapshots(previous: string, current: string): { changed: string, removed: string[] } | undefined {
  if (previous === current)
    return { changed: '', removed: [] };
  const before = parseRefTree(previous);
  const after = parseRefTree(current);
  if (!before || !after)
    return undefined;
  const kept = (tree: RefTree, other: RefTree) => [...tree.heads.keys()].filter(ref => other.heads.has(ref)).join('\n');
  if (kept(before, after) !== kept(after, before))
    return undefined;
  for (const [ref, index] of before.heads) {
    const current = after.heads.get(ref);
    if (current !== undefined && parentKeyOf(before, index) !== parentKeyOf(after, current))
      return undefined;
  }
  for (const key of before.leaves.keys()) {
    if ((key === '' || after.heads.has(key)) && !after.leaves.has(key))
      return undefined;
  }

  const changedKeys = new Set([...after.units.keys()].filter(key => before.units.get(key) !== after.units.get(key)));
  const shown = new Set<number>();
  const lastChild = new Map<number, number>();
  for (let i = 0; i < after.lines.length; i++) {
    const previousSibling = lastChild.get(after.parents[i]);
    lastChild.set(after.parents[i], i);
    if (!changedKeys.has(after.ownerKeys[i]))
      continue;
    addPath(shown, after.parents, i);
    if (previousSibling !== undefined && !before.heads.has(refOf(after.lines[i]) ?? ''))
      shown.add(previousSibling);
  }
  const removed: string[] = [];
  for (const [ref, index] of before.heads) {
    const parentKey = parentKeyOf(before, index);
    if (!after.heads.has(ref) && (parentKey === '' || after.heads.has(parentKey)))
      removed.push(before.lines[index].trimStart());
  }
  return { changed: after.lines.filter((_, i) => shown.has(i)).join('\n'), removed };
}

export function elideAriaSnapshot(yaml: string): { yaml: string, elided: number } {
  if (yaml.length <= elisionMinChars)
    return { yaml, elided: 0 };
  const lines = yaml.split('\n');
  const indents = lines.map(indentOf);
  const parents = parentIndices(lines, indents);
  const roles = lines.map(roleOf);
  const siblings = new Map<number, number[]>();
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim())
      continue;
    const list = siblings.get(parents[i]);
    if (list)
      list.push(i);
    else
      siblings.set(parents[i], [i]);
  }

  const kinds = new Array<number>(lines.length);
  const states = new Array<Set<string>>(lines.length);
  const alwaysShown = new Array<boolean>(lines.length).fill(false);
  const kindIds = new Map<string, number>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const tokens = bracketTokens(lines[i]);
    const children = siblings.get(i) ?? [];
    const key = `${[roles[i], ...tokens.filter(token => !token.startsWith('[ref=') && !token.startsWith('[box='))].join(' ')}(${children.map(child => kinds[child]).join(',')})`;
    kinds[i] = kindIds.get(key) ?? kindIds.size;
    kindIds.set(key, kinds[i]);
    states[i] = new Set([...tokens.filter(token => stateTokenPattern.test(token)), ...children.flatMap(child => [...states[child]])]);
    alwaysShown[i] = states[i].has('[active]') || alwaysShownRoles.has(roles[i] ?? '') || children.some(child => alwaysShown[child]);
  }

  const gaps = new Map<number, number>();
  const hidden = new Set<number>();
  for (const list of siblings.values()) {
    for (let start = 0; start < list.length;) {
      let end = start + 1;
      while (end < list.length && roles[list[end]] === roles[list[start]])
        end++;
      for (const gap of elisionGaps(list.slice(start, end), kinds, states, alwaysShown)) {
        gaps.set(gap[0], gap.length);
        for (const index of gap)
          hidden.add(index);
      }
      start = end;
    }
  }
  if (!hidden.size)
    return { yaml, elided: 0 };

  const output: string[] = [];
  let elided = 0;
  let skipBelow: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (skipBelow !== undefined && (!lines[i].trim() || indents[i] > skipBelow))
      continue;
    skipBelow = undefined;
    if (!hidden.has(i)) {
      output.push(lines[i]);
      continue;
    }
    const count = gaps.get(i);
    if (count) {
      output.push(`${' '.repeat(indents[i])}# ${count} more ${roles[i]} elided (same structure as above); see the full snapshot file`);
      elided += count;
    }
    skipBelow = indents[i];
  }
  return { yaml: output.join('\n'), elided };
}

function elisionGaps(run: number[], kinds: number[], states: Set<string>[], alwaysShown: boolean[]): number[][] {
  if (run.length <= keptSiblings + 1)
    return [];
  const sharedStates = [...states[run[0]]].filter(token => run.every(index => states[index].has(token))).length;
  const seen = new Map<number, number>();
  const gaps: number[][] = [[]];
  for (const index of run) {
    const count = (seen.get(kinds[index]) ?? 0) + 1;
    seen.set(kinds[index], count);
    if (count > keptSiblings && states[index].size === sharedStates && !alwaysShown[index])
      gaps[gaps.length - 1].push(index);
    else if (gaps[gaps.length - 1].length)
      gaps.push([]);
  }
  return gaps.filter(gap => gap.length > 1);
}

function roleOf(line: string): string | undefined {
  return /^\s*-\s+['"]?([^\s'":[]+)/.exec(line)?.[1];
}

function refOf(line: string): string | undefined {
  return bracketTokens(line).find(token => token.startsWith('[ref='))?.slice(5, -1);
}

function bracketTokens(line: string): string[] {
  return line.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/:(?: .*)?$/, '').match(/\[[^\]]*\]/g) ?? [];
}
