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

const FIRE_THRESHOLD = 100;
const KEEP_N = 10;

const KEEP_REF_ALL = /\[ref=[^\]]+\]/g;
const HAS_REF = /\[ref=[^\]]+\]/;
const ROLE_PREFIX_RE = /^\s*-\s*['"]?([a-z][a-z0-9-]*)\b/i;
// Roles whose own line must survive even when their descendants can collapse.
// Subtree-protected roles below already preserve the line itself.
const PROTECTED_LINE_ROLES = new Set([
  'alert', 'banner', 'columnheader', 'dialog', 'form', 'grid', 'gridcell',
  'heading', 'main', 'navigation', 'region', 'rowheader', 'search', 'status', 'treegrid',
]);
const REF_PROTECTED_DESCENDANT_ROLES = new Set([
  'columnheader',
  'gridcell',
  'rowheader',
  'scrollbar',
  'separator',
]);
const PROTECTED_SUBTREE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'input',
  'link',
  'listbox',
  'menu',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'select',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'tree',
  'treeitem',
]);

type CompressionGroup = { total: number, seen: number };

type SnapshotLine = {
  text: string;
  indent: number;
  parentIndex: number;
  role: string | undefined;
  shape: number;
  group: CompressionGroup | undefined;
  protectedLine: boolean;
  protectedSubtree: boolean;
  containsProtectedSubtree: boolean;
  underRowContainer: boolean;
};

export type CompressResult = {
  output: string;
  removed: number;
};

export function compressAriaSnapshot(yaml: string): CompressResult {
  let newline = -1;
  for (let count = 0; count < FIRE_THRESHOLD; count++) {
    newline = yaml.indexOf('\n', newline + 1);
    if (newline === -1)
      return { output: yaml, removed: 0 };
  }
  if (!hasCrowdedParent(yaml))
    return { output: yaml, removed: 0 };
  const lines = parseSnapshotLines(yaml);
  const candidates = new Uint32Array(lines.length + 1);
  let crowded = false;
  for (const line of lines) {
    if (isCandidate(line) && ++candidates[line.parentIndex + 1] > FIRE_THRESHOLD)
      crowded = true;
  }
  if (!crowded)
    return { output: yaml, removed: 0 };

  assignSubtreeShapes(lines);
  const groups = new Map<string, CompressionGroup>();
  let maxCount = 0;
  for (const line of lines) {
    if (!isCandidate(line) || candidates[line.parentIndex + 1] <= FIRE_THRESHOLD)
      continue;
    const key = `${line.parentIndex}:${line.indent}:${line.shape}:${signature(line.text)}`;
    let group = groups.get(key);
    if (!group) {
      group = { total: 0, seen: 0 };
      groups.set(key, group);
    }
    line.group = group;
    maxCount = Math.max(maxCount, ++group.total);
  }

  if (maxCount <= FIRE_THRESHOLD)
    return { output: yaml, removed: 0 };

  const output: string[] = [];
  let totalRemoved = 0;
  let skipBelowIndent: number | undefined;

  for (const line of lines) {
    if (line.indent !== line.text.length && skipBelowIndent !== undefined && line.indent <= skipBelowIndent)
      skipBelowIndent = undefined;

    if (skipBelowIndent === undefined) {
      const group = line.group;
      if (!group || group.total <= FIRE_THRESHOLD || ++group.seen <= KEEP_N) {
        output.push(line.text);
        continue;
      }
      skipBelowIndent = line.indent;
    }
    totalRemoved++;
  }

  if (totalRemoved === 0)
    return { output: yaml, removed: 0 };

  const note = `\n# playwright-compress: ${totalRemoved} repeated ARIA nodes collapsed - use browser_evaluate() to enumerate the full list`;
  return { output: output.join('\n') + note, removed: totalRemoved };
}

function hasCrowdedParent(yaml: string): boolean {
  const root = { indent: -1, children: 0 };
  const stack = [root];
  for (let start = 0; start < yaml.length;) {
    const newline = yaml.indexOf('\n', start);
    const end = newline < 0 ? yaml.length : newline;
    const indent = indentInSlice(yaml, start, end);
    if (indent !== end - start) {
      while (stack[stack.length - 1].indent >= indent)
        stack.pop();
      if (++stack[stack.length - 1].children > FIRE_THRESHOLD)
        return true;
      stack.push({ indent, children: 0 });
    }
    start = end + 1;
  }
  return false;
}

function parseSnapshotLines(yaml: string): SnapshotLine[] {
  const lines: SnapshotLine[] = [];
  const stack: number[] = [];
  for (const text of yaml.split('\n')) {
    const indent = indentOf(text);
    const blank = indent === text.length;
    if (!blank) {
      while (stack.length && lines[stack[stack.length - 1]].indent >= indent)
        stack.pop();
    }
    const parentIndex = stack[stack.length - 1] ?? -1;
    const parent = lines[parentIndex];
    const role = ROLE_PREFIX_RE.exec(text)?.[1]?.toLowerCase();
    const hasRef = text.includes('[ref=') && HAS_REF.test(text);
    const hasCursorPointer = hasRef && text.includes('[cursor=pointer]');
    const protectedRow = role === 'row' && hasRef && !!parent?.underRowContainer;
    const protectedSubtree = !!parent?.protectedSubtree || protectedRow || hasCursorPointer ||
        (role !== undefined && (PROTECTED_SUBTREE_ROLES.has(role) || hasRef && REF_PROTECTED_DESCENDANT_ROLES.has(role)));
    if (!blank)
      stack.push(lines.length);
    lines.push({
      text, indent, parentIndex, role, shape: 0, protectedSubtree, group: undefined,
      protectedLine: role !== undefined && PROTECTED_LINE_ROLES.has(role),
      containsProtectedSubtree: protectedSubtree,
      underRowContainer: !!parent?.underRowContainer || role === 'grid' || role === 'treegrid',
    });
  }

  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line.containsProtectedSubtree && line.parentIndex !== -1)
      lines[line.parentIndex].containsProtectedSubtree = true;
  }
  return lines;
}

function assignSubtreeShapes(lines: SnapshotLine[]): void {
  const ids = new Map<string, number>();
  const children = new Map<number, number[]>();
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line.indent === line.text.length)
      continue;
    const key = `${line.role ?? ''}:${children.get(index)?.join(',') ?? ''}`;
    line.shape = ids.get(key) ?? ids.size + 1;
    ids.set(key, line.shape);
    if (line.parentIndex !== -1) {
      const siblings = children.get(line.parentIndex);
      if (siblings)
        siblings.push(line.shape);
      else
        children.set(line.parentIndex, [line.shape]);
    }
  }
}

function isCandidate(line: SnapshotLine): boolean {
  return line.indent !== line.text.length && !line.protectedLine && !line.containsProtectedSubtree;
}

function signature(line: string): string {
  let result = line.trimEnd();
  if (result.includes('[ref='))
    result = result.replace(KEEP_REF_ALL, '[ref=?]');
  if (result.includes('"'))
    result = result.replace(/"[^"]*"/g, '""');
  if (result.includes("'"))
    result = result.replace(/'[^']*'/g, "''");
  result = result.replace(/\b\d+\b/g, 'N');
  return result.trimStart().slice(0, 80);
}

function indentInSlice(text: string, start: number, end: number): number {
  let index = start;
  while (index < end) {
    const code = text.charCodeAt(index);
    if (code === 32 || code === 9 || code === 13 || code === 11 || code === 12) {
      index++;
      continue;
    }
    if (code < 128)
      return index - start;
    const slice = text.slice(start, end);
    return slice.length - slice.trimStart().length;
  }
  return end - start;
}

function indentOf(line: string): number {
  return indentInSlice(line, 0, line.length);
}
