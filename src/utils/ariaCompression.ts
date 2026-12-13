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

const PROTECTED_LINE_ROLES = new Set([
  'alert', 'banner', 'columnheader', 'dialog', 'form', 'grid', 'gridcell',
  'heading', 'main', 'navigation', 'region', 'rowheader', 'search', 'status', 'treegrid',
]);
const REF_PROTECTED_DESCENDANT_ROLES = new Set(['columnheader', 'gridcell', 'rowheader', 'scrollbar', 'separator']);
const PROTECTED_SUBTREE_ROLES = new Set([
  'button', 'checkbox', 'combobox', 'input', 'link', 'listbox', 'menu', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'radio', 'searchbox', 'select', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'tree', 'treeitem',
]);

type CompressionGroup = { total: number, seen: number };
type SnapshotLine = {
  text: string; indent: number; parentIndex: number; role: string | undefined; shape: number;
  group: CompressionGroup | undefined; protectedLine: boolean; protectedSubtree: boolean;
  containsProtectedSubtree: boolean; underRowContainer: boolean;
};

export type CompressResult = { output: string; removed: number };

const indentOf = (line: string) => line.length - line.trimStart().length;
const isCandidate = (line: SnapshotLine) => line.indent !== line.text.length && !line.protectedLine && !line.containsProtectedSubtree;

export function compressAriaSnapshot(yaml: string): CompressResult {
  const unchanged = { output: yaml, removed: 0 };
  let newline = -1;
  for (let count = 0; count < FIRE_THRESHOLD; count++) {
    if ((newline = yaml.indexOf('\n', newline + 1)) === -1)
      return unchanged;
  }
  const crowStack = [{ indent: -1, children: 0 }];
  let hasCrowded = false;
  for (let start = 0; start < yaml.length;) {
    const nl = yaml.indexOf('\n', start);
    const end = nl < 0 ? yaml.length : nl;
    const text = yaml.slice(start, end);
    const indent = indentOf(text);
    if (indent !== text.length) {
      while (crowStack[crowStack.length - 1].indent >= indent)
        crowStack.pop();
      if (++crowStack[crowStack.length - 1].children > FIRE_THRESHOLD) {
        hasCrowded = true;
        break;
      }
      crowStack.push({ indent, children: 0 });
    }
    start = end + 1;
  }
  if (!hasCrowded)
    return unchanged;

  const lines = parseSnapshotLines(yaml);
  const candidates = new Uint32Array(lines.length + 1);
  let crowded = false;
  for (const line of lines) {
    if (isCandidate(line) && ++candidates[line.parentIndex + 1] > FIRE_THRESHOLD)
      crowded = true;
  }
  if (!crowded)
    return unchanged;

  const ids = new Map<string, number>();
  const children = new Array<number[] | undefined>(lines.length);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.indent === line.text.length)
      continue;
    const childShapes = children[i];
    const key = childShapes ? `${line.role ?? ''}:${childShapes.join(',')}` : (line.role ?? '');
    let shape = ids.get(key);
    if (shape === undefined)
      ids.set(key, shape = ids.size + 1);
    line.shape = shape;
    if (line.parentIndex !== -1)
      (children[line.parentIndex] ??= []).push(shape);
  }

  const groups = new Map<string, CompressionGroup>();
  let maxCount = 0;
  for (const line of lines) {
    if (!isCandidate(line) || candidates[line.parentIndex + 1] <= FIRE_THRESHOLD)
      continue;
    const sig = line.text.trimEnd().replace(KEEP_REF_ALL, '[ref=?]').replace(/"[^"]*"/g, '""').replace(/'[^']*'/g, "''").replace(/\b\d+\b/g, 'N').trimStart().slice(0, 80);
    const key = `${line.parentIndex}:${line.indent}:${line.shape}:${sig}`;
    let group = groups.get(key);
    if (!group)
      groups.set(key, group = { total: 0, seen: 0 });
    line.group = group;
    maxCount = Math.max(maxCount, ++group.total);
  }
  if (maxCount <= FIRE_THRESHOLD)
    return unchanged;

  const output: string[] = [];
  let totalRemoved = 0;
  let skipBelowIndent: number | undefined;
  for (const line of lines) {
    if (line.indent !== line.text.length && skipBelowIndent !== undefined && line.indent <= skipBelowIndent)
      skipBelowIndent = undefined;
    if (skipBelowIndent === undefined) {
      if (!line.group || line.group.total <= FIRE_THRESHOLD || ++line.group.seen <= KEEP_N) {
        output.push(line.text);
        continue;
      }
      skipBelowIndent = line.indent;
    }
    totalRemoved++;
  }
  return totalRemoved ? {
    output: `${output.join('\n')}\n# playwright-compress: ${totalRemoved} repeated ARIA nodes collapsed - use browser_evaluate() to enumerate the full list`,
    removed: totalRemoved,
  } : unchanged;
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
    const protectedSubtree = !!parent?.protectedSubtree
      || (role === 'row' && hasRef && !!parent?.underRowContainer)
      || (hasRef && text.includes('[cursor=pointer]'))
      || (role !== undefined && (PROTECTED_SUBTREE_ROLES.has(role) || (hasRef && REF_PROTECTED_DESCENDANT_ROLES.has(role))));
    if (!blank)
      stack.push(lines.length);
    lines.push({
      text, indent, parentIndex, role, shape: 0, protectedSubtree, group: undefined,
      protectedLine: role !== undefined && PROTECTED_LINE_ROLES.has(role),
      containsProtectedSubtree: protectedSubtree,
      underRowContainer: !!parent?.underRowContainer || role === 'grid' || role === 'treegrid',
    });
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].containsProtectedSubtree && lines[i].parentIndex !== -1)
      lines[lines[i].parentIndex].containsProtectedSubtree = true;
  }
  return lines;
}
