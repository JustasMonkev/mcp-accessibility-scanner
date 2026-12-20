import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { HtmlPatternGroups, htmlTokens, semanticSignature, withinEditDistance } from '@/utils/crawl/htmlPatterns';

function editDistance(a: string[], b: string[]): number {
  const table = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++)
      table[i][j] = Math.min(table[i - 1][j] + 1, table[i][j - 1] + 1, table[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return table[a.length][b.length];
}

describe('htmlTokens', () => {
  it('splits markup into tags, attribute names, values and words', () => {
    expect(htmlTokens('<BUTTON class="btn primary" data-id=\'7\' disabled>Save draft</button>')).toEqual([
      '<button', 'class', '"btn primary"', 'data-id', '\'7\'', 'disabled', 'Save', 'draft', '</button',
    ]);
  });

  it('caps the token count for long markup', () => {
    expect(htmlTokens('<p>' + 'word '.repeat(200) + '</p>')).toHaveLength(48);
  });
});

describe('withinEditDistance', () => {
  it.each([
    ['abcde', 'bcdea', 2],
    ['abcde', 'bcdexyz', 4],
  ] as const)('keeps paths on the edge of the edit band: %s to %s', (left, right, distance) => {
    for (const [source, target] of [[left, right], [right, left]]) {
      expect(withinEditDistance([...source], [...target], distance)).toBe(true);
      expect(withinEditDistance([...source], [...target], distance - 1)).toBe(false);
    }
  });

  it('agrees with the full dynamic program', () => {
    const word = fc.array(fc.constantFrom('a', 'b', 'c'), { maxLength: 12 });
    fc.assert(fc.property(word, word, fc.nat(7), (a, b, limit) => {
      expect(withinEditDistance(a, b, limit), `${a.join('')} vs ${b.join('')} within ${limit}`).toBe(editDistance(a, b) <= limit);
    }), { numRuns: 500 });
  });
});

function group(htmls: string[], maxPatterns = 50, maxNodes = 500) {
  const groups = new HtmlPatternGroups<string>(maxPatterns, maxNodes);
  for (const html of htmls)
    groups.add(html, html);
  return groups.summarize(3);
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1)
    return [items];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
}

describe('semanticSignature', () => {
  it('reads the root element, its type and its role', () => {
    expect(semanticSignature('<INPUT Type="Checkbox" class="x">')).toBe('["input","checkbox",""]');
    expect(semanticSignature('<input name="q">')).toBe('["input","text",""]');
    expect(semanticSignature('<div role=\'button\'><span role="img"></span></div>')).toBe('["div","","button"]');
    expect(semanticSignature('<div data-type="x" aria-role="y">')).toBe('["div","",""]');
  });

  it.each([
    ['a > inside an earlier quoted value', '<input title="a > b" type="checkbox" class="x">', '["input","checkbox",""]'],
    ['type= text inside an earlier quoted value', '<input title="choose type=checkbox carefully" type="text">', '["input","text",""]'],
    ['role= text inside an earlier quoted value', '<div title="use role=button here" role="link">', '["div","","link"]'],
    ['a > inside a single-quoted value', '<input aria-label=\'a > b\' type="checkbox">', '["input","checkbox",""]'],
    ['a quote of the other kind inside a value', '<input title="it\'s type=\'radio\'" type="email">', '["input","email",""]'],
    ['unquoted values', '<input class=x type=checkbox>', '["input","checkbox",""]'],
    ['spaces around =', '<input type = "radio" >', '["input","radio",""]'],
    ['a value-less attribute before type', '<input disabled type="checkbox">', '["input","checkbox",""]'],
    ['an attribute name starting with =', '<input =x="" type="checkbox">', '["input","checkbox",""]'],
    ['duplicate attributes, where the first wins', '<input type="radio" type="text">', '["input","radio",""]'],
    ['an empty input type', '<input type="">', '["input","text",""]'],
    ['attributes of descendants', '<label class="x"><input type="checkbox"></label>', '["label","",""]'],
  ])('reads %s', (_, html, signature) => {
    expect(semanticSignature(html)).toBe(signature);
  });
});

describe('HtmlPatternGroups', () => {
  it('keeps root type and role distinct even when their values resemble adjacent attributes', () => {
    const token = fc.string({ unit: fc.constantFrom('a', 'b', '=', '>', '|', ':', '\u001f'), minLength: 1, maxLength: 8 });
    fc.assert(fc.property(token, token, token, fc.boolean(), (type, role, middle, typeFirst) => {
      const render = (t: string, r: string) => {
        const attrs = [`type="${t}"`, `role="${r}"`];
        if (!typeFirst)
          attrs.reverse();
        return `<input title="ignored > type=radio role=link" ${attrs.join(' ')}>`;
      };
      const first = render(`${type} role=${middle}`, role);
      const second = render(type, `${middle} role=${role}`);
      expect(group([first, second])).toMatchObject({ count: 2, capped: false });
      expect(group([second, first])).toEqual(group([first, second]));
    }), { examples: [['text', 'link', 'button', true]] });
  });

  it('groups nodes that differ in an id, a source or a label', () => {
    const result = group([
      '<img src="/a.png" class="card-image">',
      '<img src="/b.png" class="card-image">',
      '<input type="text" id="email" name="email">',
      '<input type="text" id="phone" name="phone">',
      '<button>Save</button>',
      '<button>Cancel</button>',
    ]);
    expect(result).toMatchObject({ count: 3, capped: false });
  });

  it('keeps structurally different markup apart', () => {
    expect(group(['<p>Hi</p>', '<div>Hi</div>', '<a href="/x">Read more</a>', '<a href="/y">Click here</a>']).count).toBe(4);
  });

  it.each([
    ['input types', '<input type="text" class="form-control" name="email">', '<input type="checkbox" class="form-control" name="terms">'],
    ['an explicit type against the input default', '<input type="email" class="form-control" name="email">', '<input class="form-control" name="email">'],
    ['roles', '<div role="button" class="chip" tabindex="0">Save draft now</div>', '<div role="link" class="chip" tabindex="0">Save draft now</div>'],
    ['elements', '<a class="action primary large" href="#">Continue to payment page</a>', '<button class="action primary large" type="button">Continue to payment page</button>'],
  ])('never groups across %s', (_, first, second) => {
    expect(group([first, second]).count).toBe(2);
  });

  it('does not deduplicate different token arrays containing a separator', () => {
    expect(group(['<p>a\u0000b</p>', '<p>a b</p>']).count).toBe(2);
  });

  it('gives the same count and samples for every arrival order', () => {
    const nodes = ['<p>aa bb cc</p>', '<p>aa bb dd</p>', '<p>aa ee dd</p>'];
    const [first, ...rest] = permutations(nodes).map(order => group(order));
    expect(first.count).toBe(2);
    for (const result of rest)
      expect(result).toEqual(first);
  });

  it('samples one node per pattern before repeating a pattern', () => {
    const result = group(['<img src="/a.png">', '<img src="/b.png">', '<img src="/c.png">', '<p>Some text here</p>']);
    expect(result.count).toBe(2);
    expect(result.samples).toEqual(['<img src="/a.png">', '<p>Some text here</p>', '<img src="/b.png">']);
  });

  it('marks the count partial past the pattern cap', () => {
    const result = group(['<p>one</p>', '<span class="x" role="note">two words</span>', '<p>uno</p>', '<table><tr><td>cell</td></tr></table>'], 2);
    expect(result).toMatchObject({ count: 2, capped: true });
  });

  it('distinguishes reaching the pattern cap from exceeding it and fills remaining samples', () => {
    const similar = ['<a>one</a>', '<a>two</a>', '<a>zoo</a>'];
    expect(group(similar, 1)).toEqual({ count: 1, capped: false, samples: similar });
    expect(group([...similar, '<b>late</b>'], 1)).toEqual({ count: 1, capped: true, samples: similar });
    const distinct = ['<a>one</a>', '<b>two</b>', '<c>three</c>', '<d>four</d>'];
    expect(group(distinct, 1)).toEqual({ count: 1, capped: true, samples: distinct.slice(0, 3) });
  });

  it('keeps the canonically first nodes past the node cap, whatever the order', () => {
    const nodes = Array.from({ length: 30 }, (_, index) => `<x-widget-${String(index).padStart(2, '0')} role="w${index}">`);
    const forward = group(nodes, 50, 5);
    const backward = group([...nodes].reverse(), 50, 5);
    expect(forward).toEqual(backward);
    expect(forward).toMatchObject({ count: 5, capped: true });
    expect(forward.samples).toEqual(nodes.slice(0, 3));
  });
});
