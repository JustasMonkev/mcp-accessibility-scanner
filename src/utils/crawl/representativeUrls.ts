type Row = Float64Array | bigint[];
type Costs = { scale: number; values: Row };
type Part =
  | { kind: 'terminal'; size: number; urls: number[] }
  | { kind: 'singles'; size: number; children: TreeNode[] }
  | { kind: 'child'; size: number; child: TreeNode };
type TreeNode = { depth: number; children: Map<string, TreeNode>; terminal: number[]; size: number; best: Costs; parts?: Part[]; free?: Uint16Array[]; covered?: Uint16Array[] };

const idSegment = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[a-f]*\d)[0-9a-f]{12,})$/i;
const unsolved: Costs = { scale: 0, values: new Float64Array(0) };

class WorkBudgetExceeded extends Error {}
type SpendBudget = (units: number) => void;

const newNode = (depth: number): TreeNode => ({ depth, children: new Map(), terminal: [], size: 0, best: unsolved });
const branchCount = (node: TreeNode) => Number(node.terminal.length > 0) + node.children.size;

function templateSegments(url: string): string[] {
  const parsed = new URL(url);
  const path = parsed.pathname === '/' ? [] : parsed.pathname.slice(1).split('/').map(segment => idSegment.test(segment) ? '/' : segment);
  if (!parsed.search)
    return [parsed.host, ...path];
  const entries = [...parsed.searchParams].sort(([a], [b]) => a < b ? -1 : Number(a > b));
  return [parsed.host, ...path, ...entries.map(([key, value]) => {
    const name = `?${encodeURIComponent(key)}`;
    return idSegment.test(value) ? name : `${name}=${value}`;
  })];
}

function parts(node: TreeNode): Part[] {
  const result: Part[] = node.terminal.length ? [{ kind: 'terminal', size: node.terminal.length, urls: node.terminal }] : [];
  let singles: Extract<Part, { kind: 'singles' }> | undefined;
  for (const child of node.children.values()) {
    if (child.size > 1) {
      result.push({ kind: 'child', size: child.size, child });
    } else if (singles) {
      singles.children.push(child);
      singles.size++;
    } else {
      result.push(singles = { kind: 'singles', size: 1, children: [child] });
    }
  }
  return result;
}

function partCosts(part: Part, k: number, depth: number, scale: number, wide: boolean): Row {
  const length = Math.min(k, part.size) + 1;
  const best = part.kind === 'child' ? part.child.best : undefined;
  const missed = (count: number) => part.kind === 'singles' || !count ? part.size - count : 0;
  if (!wide) {
    const [unit, lift] = [2 ** (scale - depth), best ? 2 ** (scale - best.scale) : 0];
    return Float64Array.from({ length }, (_, count) => best && count ? Number(best.values[count]) * lift : missed(count) * unit);
  }
  const [unit, lift] = [BigInt(scale - depth), BigInt(best ? scale - best.scale : 0)];
  return Array.from({ length }, (_, count) => best && count ? BigInt(best.values[count]) << lift : BigInt(missed(count)) << unit);
}

function mergeParts(nodeParts: Part[], costs: Row[], k: number, cover: boolean, choices: Uint16Array[]): Row {
  const wide = Array.isArray(costs[0]);
  let previous: Row = wide ? [0n] : new Float64Array(1);
  for (let index = 0; index < nodeParts.length; index++) {
    const part = nodeParts[index];
    const cur = costs[index];
    let min = 0;
    if (cover)
      min = part.kind === 'singles' ? part.size : 1;
    const last = previous.length - 1;
    const limit = Math.min(k, last + cur.length - 1);
    const choice = new Uint16Array(limit + 1);
    choices.push(choice);
    if (wide) {
      const [prev, curB, row] = [previous as bigint[], cur as bigint[], new Array<bigint>(limit + 1)];
      for (let total = 0; total <= limit; total++) {
        let best = -1n;
        let chosen = 0;
        for (let count = Math.max(min, total - last), end = Math.min(total, curB.length - 1); count <= end; count++) {
          const before = prev[total - count];
          if (before >= 0n && (best < 0n || before + curB[count] < best)) {
            best = before + curB[count];
            chosen = count;
          }
        }
        row[total] = best;
        choice[total] = chosen;
      }
      previous = row;
    } else {
      const [prev, curD, row] = [previous as Float64Array, cur as Float64Array, new Float64Array(limit + 1)];
      for (let total = 0; total <= limit; total++) {
        let best = Infinity;
        let chosen = 0;
        for (let count = Math.max(min, total - last), end = Math.min(total, curD.length - 1); count <= end; count++) {
          const cost = prev[total - count] + curD[count];
          if (cost < best) {
            best = cost;
            chosen = count;
          }
        }
        row[total] = best;
        choice[total] = chosen;
      }
      previous = row;
    }
  }
  return previous;
}

function solveNode(node: TreeNode, k: number, spend: SpendBudget) {
  if (!node.children.size) {
    node.best = { scale: node.depth, values: new Float64Array(Math.min(k, node.size) + 1) };
    return;
  }
  if (!node.terminal.length && node.children.size === 1 && node.size > 1) {
    const [child] = node.children.values();
    node.best = child.best;
    return;
  }
  const nodeParts = parts(node);
  const scale = nodeParts.reduce((deepest, part) => part.kind === 'child' ? Math.max(deepest, part.child.best.scale) : deepest, node.depth);
  const bits = scale - node.depth + Math.log2(node.size) + 1;
  const wide = bits > 53;
  const words = wide ? Math.ceil(bits / 64) : 1;
  spend(nodeParts.reduce((units, part) => units + Math.min(k, part.size) + 1, 0) * words);
  const costs = nodeParts.map(part => partCosts(part, k, node.depth, scale, wide));
  let mergeWork = 0;
  for (let total = 0, i = 0; i < costs.length; i++) {
    total += costs[i].length - 1;
    mergeWork += (Math.min(k, total) + 1) * costs[i].length * words;
  }
  spend(mergeWork);
  const free = mergeParts(nodeParts, costs, k, false, node.free = []);
  node.parts = nodeParts;
  const branches = branchCount(node);
  if (branches > k) {
    node.best = { scale, values: free };
    return;
  }
  spend(mergeWork);
  const covered = mergeParts(nodeParts, costs, k, true, node.covered = []);
  node.best = {
    scale,
    values: free instanceof Float64Array && covered instanceof Float64Array
      ? free.map((cost, count) => count < branches ? cost : covered[count])
      : Array.from<number | bigint, bigint>(free, (cost, count) => BigInt(count < branches ? cost : covered[count])),
  };
}

/**
 * `complete` is false when the selection would exceed its work budget; the
 * first `k` URLs in listed order are returned instead.
 */
export function selectRepresentativeUrls(urls: readonly string[], k: number, workBudget = 200_000_000): { urls: string[]; complete: boolean } {
  if (urls.length <= k)
    return { urls: [...urls], complete: true };
  const selected: number[] = [];
  let remaining = workBudget;
  const spend: SpendBudget = units => {
    if ((remaining -= units) < 0)
      throw new WorkBudgetExceeded();
  };
  try {
    const root = newNode(0);
    urls.forEach((url, index) => {
      const segments = templateSegments(url);
      spend(segments.length + 1);
      let node = root;
      node.size++;
      for (const segment of segments) {
        let child = node.children.get(segment);
        if (!child)
          node.children.set(segment, child = newNode(node.depth + 1));
        (node = child).size++;
      }
      node.terminal.push(index);
    });
    const preorder: TreeNode[] = [];
    for (const pending = [root]; pending.length;) {
      const node = pending.pop() as TreeNode;
      preorder.push(node);
      for (const child of node.children.values()) {
        if (child.size > 1)
          pending.push(child);
      }
    }
    for (let i = preorder.length - 1; i >= 0; i--)
      solveNode(preorder[i], k, spend);

    const tasks = [{ node: root, count: k }];
    for (let task = tasks.pop(); task; task = tasks.pop()) {
      let { node } = task;
      while (node.children.size === 1 && !node.terminal.length)
        [node] = node.children.values();
      if (!node.children.size) {
        selected.push(...node.terminal.slice(0, task.count));
        continue;
      }
      const { parts: nodeParts } = node;
      const choices = task.count >= branchCount(node) ? node.covered : node.free;
      if (!nodeParts || !choices)
        throw new Error('Representative URL tree was not prepared before collecting.');
      for (let i = nodeParts.length - 1, rem = task.count; i >= 0; i--) {
        const given = choices[i][rem];
        rem -= given;
        if (!given)
          continue;
        const part = nodeParts[i];
        if (part.kind === 'terminal')
          selected.push(...part.urls.slice(0, given));
        else if (part.kind === 'singles')
          tasks.push(...part.children.slice(0, given).map(child => ({ node: child, count: 1 })));
        else
          tasks.push({ node: part.child, count: given });
      }
    }
  } catch (error) {
    if (!(error instanceof WorkBudgetExceeded))
      throw error;
    return { urls: urls.slice(0, k), complete: false };
  }
  return { urls: selected.sort((a, b) => a - b).map(i => urls[i]), complete: true };
}
