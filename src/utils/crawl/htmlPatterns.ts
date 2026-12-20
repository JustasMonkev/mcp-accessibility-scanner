const maxTokens = 48;
const distanceRatio = 0.3;
const tokenPattern = /<\/?[a-z][\w:-]*|"[^"]*"|'[^']*'|[^\s"'<>/=]+/gi;
const tagNamePattern = /^\s*<([a-z][^\s/>]*)/i;
const attrPattern = /[\s/]*(?:(>)|([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]*)))?)/gy;

/** @public */
export function htmlTokens(html: string): string[] {
  const tokens: string[] = [];
  tokenPattern.lastIndex = 0;
  for (let match = tokenPattern.exec(html); match && tokens.length < maxTokens; match = tokenPattern.exec(html)) {
    const token = match[0];
    tokens.push(token.charCodeAt(0) === 60 ? token.toLowerCase() : token);
  }
  return tokens;
}

/** @public */
export function withinEditDistance(a: readonly string[], b: readonly string[], limit: number): boolean {
  if (Math.abs(a.length - b.length) > limit)
    return false;
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (start < aEnd && start < bEnd && a[start] === b[start])
    start++;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const rows = aEnd - start;
  const cols = bEnd - start;
  if (Math.max(rows, cols) <= limit)
    return true;
  const over = limit + 1;
  // A path through (i, j) needs at least |i-j| edits before it and
  // |(rows-i)-(cols-j)| after it. Only visit cells that can still fit.
  const below = Math.floor((limit + rows - cols) / 2);
  const above = Math.floor((limit + cols - rows) / 2);
  let prev = new Array<number>(cols + 1);
  for (let j = 0; j <= cols; j++)
    prev[j] = j <= above ? j : over;
  let curr = new Array<number>(cols + 1);
  for (let i = 1; i <= rows; i++) {
    const from = Math.max(1, i - below);
    const to = Math.min(cols, i + above);
    curr[from - 1] = over;
    if (to < cols)
      curr[to + 1] = over;
    curr[0] = i <= below ? i : over;
    let rowMin = curr[0];
    for (let j = from; j <= to; j++) {
      const value = Math.min(prev[j - 1] + Number(a[start + i - 1] !== b[start + j - 1]), prev[j] + 1, curr[j - 1] + 1, over);
      curr[j] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit)
      return false;
    [prev, curr] = [curr, prev];
  }
  return prev[cols] <= limit;
}

/** @public */
export function semanticSignature(html: string): string {
  const match = tagNamePattern.exec(html);
  if (!match)
    return '';
  const tag = match[1].toLowerCase();
  const attrs: { type?: string, role?: string } = {};
  attrPattern.lastIndex = match[0].length;
  for (let attr = attrPattern.exec(html); attr && !attr[1]; attr = attrPattern.exec(html)) {
    const name = attr[2]?.toLowerCase();
    if ((name === 'type' || name === 'role') && attrs[name] === undefined) {
      attrs[name] = (attr[3] ?? attr[4] ?? attr[5] ?? '').trim().toLowerCase();
      if (attrs.type !== undefined && attrs.role !== undefined)
        break;
    }
  }
  return JSON.stringify([tag, attrs.type || (tag === 'input' ? 'text' : ''), attrs.role ?? '']);
}

type Entry<T> = { key: string, signature: string, tokens: string[], item: T };

const byKey = <T>(first: Entry<T>, second: Entry<T>): number => first.key < second.key ? -1 : Number(first.key > second.key);

export class HtmlPatternGroups<T> {
  private readonly _entries = new Map<string, Entry<T>>();
  private _truncated = false;

  constructor(private readonly _maxPatterns: number, private readonly _maxNodes: number) {}

  add(html: string, item: T) {
    const tokens = htmlTokens(html);
    const signature = semanticSignature(html);
    const key = JSON.stringify([signature, tokens]);
    if (this._entries.has(key))
      return;
    this._entries.set(key, { key, signature, tokens, item });
    if (this._entries.size > 2 * this._maxNodes)
      this._prune();
  }

  private _prune() {
    const kept = [...this._entries.values()].sort(byKey).slice(0, this._maxNodes);
    this._truncated = true;
    this._entries.clear();
    for (const entry of kept)
      this._entries.set(entry.key, entry);
  }

  summarize(maxSamples: number): { count: number, capped: boolean, samples: T[] } {
    if (this._entries.size > this._maxNodes)
      this._prune();
    const leaders = new Map<string, Entry<T>[]>();
    const firsts: Entry<T>[] = [];
    const rest: Entry<T>[] = [];
    let capped = this._truncated;
    for (const entry of [...this._entries.values()].sort(byKey)) {
      // Once overflow is known, further entries can only append to the sample tail.
      if (capped && firsts.length === this._maxPatterns && firsts.length + rest.length >= maxSamples)
        break;
      const sameSignature = leaders.get(entry.signature) ?? [];
      const similar = sameSignature.some(leader => withinEditDistance(leader.tokens, entry.tokens, Math.max(1, Math.floor(distanceRatio * Math.max(leader.tokens.length, entry.tokens.length)))));
      if (similar) {
        rest.push(entry);
      } else if (firsts.length < this._maxPatterns) {
        sameSignature.push(entry);
        leaders.set(entry.signature, sameSignature);
        firsts.push(entry);
      } else {
        capped = true;
        rest.push(entry);
      }
    }
    return {
      count: firsts.length,
      capped,
      samples: [...firsts, ...rest].slice(0, maxSamples).map(entry => entry.item),
    };
  }
}
