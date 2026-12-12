import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  analyzeScreenReader,
  parseAriaSnapshot,
  type Rect,
  type ScreenReaderCheck,
  type ScreenReaderNode,
} from '../../../../src/tools/audits/auditScreenReader.js';
import { analyze, node, rect } from './auditScreenReaderHarness.js';

function checks(nodes: ScreenReaderNode[]): ScreenReaderCheck[] {
  return analyze(nodes).findings.map(finding => finding.check);
}

describe('parseAriaSnapshot', () => {
  it('property: Playwright-quoted keys round-trip punctuation and cannot move descendants to another parent', () => {
    const chunk = fc.constantFrom('Save', ' #', ': ', '{menu}', "'", '"', '\\', '/docs/', '[ref=fake]', 'λ');
    const label = fc.string({ unit: chunk, minLength: 1, maxLength: 8 });
    fc.assert(fc.property(fc.array(label, { minLength: 1, maxLength: 7 }), names => {
      const snapshot = names.map((name, i) => {
        const key = ('button ' + JSON.stringify(name) + ' [ref=e' + i + ']').replaceAll("'", "''");
        return '  '.repeat(i) + "- '" + key + "':";
      }).join('\n');
      expect(parseAriaSnapshot(snapshot).map(({ ref, name, parent }) => ({ ref, name, parent }))).toEqual(
          names.map((name, i) => ({ ref: 'e' + i, name, parent: i ? i - 1 : null })));
    }), { examples: [[["It's {here}", '/[ref=fake]/', 'Warning: Delete']]] });
  });

  it('parses roles, names, refs, levels and parent links', () => {
    const nodes = parseAriaSnapshot([
      '- generic [active] [ref=e1]:',
      '  - link "click here" [ref=e2] [cursor=pointer]:',
      '    - /url: /a',
      '  - heading "Title" [level=2] [ref=e3]',
      '  - button "Say \\"hi\\" now" [ref=e4]: Hi',
      '  - text: loose text',
    ].join('\n'));

    expect(nodes.map(entry => entry.role)).toEqual(['generic', 'link', 'heading', 'button', 'text']);
    expect(nodes[1]).toMatchObject({ name: 'click here', ref: 'e2', parent: 0 });
    expect(nodes[2]).toMatchObject({ level: 2, ref: 'e3', parent: 0 });
    expect(nodes[3].name).toBe('Say "hi" now');
    expect(nodes[4].ref).toBeNull();
  });

  it('parses keys Playwright YAML-quotes because of the accessible name', () => {
    // Verified against Playwright 1.61.1: yamlEscapeKeyIfNeeded single-quotes the
    // whole key (role, name, ref) for ": ", " #", braces and backticks.
    const nodes = parseAriaSnapshot([
      '- generic [active] [ref=e1]:',
      '  - \'button "Warning: Delete" [ref=e2]\'',
      '  - \'link "Item #1" [ref=e3] [cursor=pointer]\':',
      '    - /url: /a',
      '  - \'button "It\'\'s {here}" [ref=e4]\': Go',
      '  - \'menu "Files:" [ref=e5]\':',
      '    - menuitem "Open" [ref=e6]',
    ].join('\n'));

    expect(nodes.map(entry => entry.role)).toEqual(['generic', 'button', 'link', 'button', 'menu', 'menuitem']);
    expect(nodes[1]).toMatchObject({ name: 'Warning: Delete', ref: 'e2', parent: 0 });
    expect(nodes[2]).toMatchObject({ name: 'Item #1', ref: 'e3', parent: 0 });
    expect(nodes[3]).toMatchObject({ name: 'It\'s {here}', ref: 'e4', parent: 0 });
    // A dropped container used to re-parent its children onto the grandparent.
    expect(nodes[5]).toMatchObject({ name: 'Open', ref: 'e6', parent: 4 });
  });

  it('preserves literal slash names without consuming metadata or inline text', () => {
    const nodes = parseAriaSnapshot([
      '- generic [ref=e1]:',
      '  - button / [ref=e2]: /',
      '  - link /docs/ [ref=e3]:',
      '    - /url: /docs/',
      '  - heading /[ref=fake] [level=8]/ [level=2] [ref=e4]: /elsewhere/',
      '  - button /\\d+ "quoted"/ [ref=e5]',
      '  - \'button /Warning: it\'\'s {here}/ [ref=e6]\': /text/',
      '  - button "/quoted/" [ref=e7]: /text/',
      '  - button [ref=e8]: /text/',
    ].join('\n'));

    expect(nodes.slice(1).map(entry => [entry.name, entry.ref, entry.level, entry.parent])).toEqual([
      ['/', 'e2', null, 0],
      ['/docs/', 'e3', null, 0],
      ['/[ref=fake] [level=8]/', 'e4', 2, 0],
      ['/\\d+ "quoted"/', 'e5', null, 0],
      ['/Warning: it\'s {here}/', 'e6', null, 0],
      ['/quoted/', 'e7', null, 0],
      [null, 'e8', null, 0],
    ]);
    // Names must survive even when the page refuses axe name measurement.
    expect(analyze(nodes.map(entry => node(entry))).countByCheck['missing-accessible-name']).toBe(1);
  });
});

describe('analyzeScreenReader accessible names', () => {
  it('property: unavailable names are not missing, and hidden subtrees and detail caps never inflate counts', () => {
    const control = fc.record({
      role: fc.constantFrom('button', 'img', 'listbox', 'link'), hidden: fc.boolean(), parentHidden: fc.boolean(),
      source: fc.constantFrom('unmeasured', 'empty', 'measured', 'snapshot'),
    });
    const visible = { role: 'button', hidden: false, parentHidden: false, source: 'empty' };
    fc.assert(fc.property(fc.array(control, { maxLength: 30 }), fc.integer({ min: 1, max: 5 }), (controls, cap) => {
      const nodes = controls.flatMap((c, i) => [
        node({ role: 'group', ariaHidden: c.parentHidden, ref: 'g' + i }),
        node({ role: c.role, ariaHidden: c.hidden, parent: 2 * i, ref: 'e' + i,
          name: c.source === 'snapshot' ? 'Snapshot ' + i : null, nameMeasured: c.source !== 'unmeasured',
          accessibleName: c.source === 'measured' ? 'Measured ' + i : null }),
      ]);
      const refs = (source: string) => controls.flatMap((c, i) =>
        !c.parentHidden && !c.hidden && c.source === source ? ['e' + i] : []);
      const result = analyze(nodes, cap);
      expect(result.countByCheck['missing-accessible-name']).toBe(refs('empty').length);
      expect(result.findings.filter(f => f.check === 'missing-accessible-name').map(f => f.ref)).toEqual(refs('empty').slice(0, cap));
      expect(result.inconclusiveNames.count).toBe(refs('unmeasured').length);
      expect(result.inconclusiveNames.elements.map(e => e.ref)).toEqual(refs('unmeasured').slice(0, cap));
    }), { examples: [[[visible, { ...visible, source: 'unmeasured' }, { ...visible, parentHidden: true }, visible], 1]] });
  });

  it('flags controls and images with no accessible name', () => {
    expect(checks([node({ role: 'textbox', ref: 'e1' })])).toEqual(['missing-accessible-name']);
    expect(checks([node({ role: 'img', ref: 'e1' })])).toEqual(['missing-accessible-name']);
  });

  it('reports an unmeasured nameless control as inconclusive, not missing', () => {
    const result = analyzeScreenReader([
      node({ role: 'button', ref: 'e1', selector: 'button#empty' }),
      node({ role: 'button', ref: 'e2', selector: 'button#unmeasured', nameMeasured: false }),
      node({ role: 'link', ref: 'e3', selector: 'a#unmeasured', nameMeasured: false }),
      node({ role: 'button', ref: 'e4', name: 'Click here', nameMeasured: false }),
    ], { checkNames: true, checkReadingOrder: false, maxFindingsPerCheck: 1 });
    expect(result.findings.map(finding => [finding.check, finding.ref])).toEqual([
      ['missing-accessible-name', 'e1'],
      ['uninformative-accessible-name', 'e4'],
    ]);
    expect(result.countByCheck['missing-accessible-name']).toBe(1);
    expect(result.inconclusiveNames).toEqual({ count: 2, elements: [{ ref: 'e2', role: 'button', selector: 'button#unmeasured' }] });
  });

  it('ignores aria-hidden elements, which the snapshot still lists', () => {
    expect(checks([
      node({ role: 'img', ref: 'e1', ariaHidden: true }),
      node({ role: 'button', ref: 'e2', ariaHidden: true, visibleText: 'Decorative' }),
      node({ role: 'link', ref: 'e3', ariaHidden: true, name: 'Read more', href: '/a' }),
    ])).toEqual([]);
  });

  it('inherits aria-hidden across an iframe, where closest() cannot see it', () => {
    // Playwright inlines the child frame's tree under the iframe node, but inside
    // that document nothing links back to <iframe aria-hidden="true">.
    const frame = (ariaHidden: boolean) => [
      node({ role: 'iframe', ref: 'e1', tagName: 'iframe', ariaHidden }),
      node({ role: 'generic', ref: 'f1e1', parent: 0 }),
      node({ role: 'button', ref: 'f1e2', parent: 1 }),
    ];
    expect(checks(frame(true))).toEqual([]);
    expect(checks(frame(false))).toEqual(['missing-accessible-name']);
  });

  it('takes a name the AI snapshot dropped from the accessible name measured in the page', () => {
    // Playwright 1.62+ distils `<a><strong>Docs</strong></a>` to `- link:` over
    // `- strong: Docs`; the link is named, the snapshot just left it out. The
    // page's accessibility tree still has it, whatever the role and however
    // the name was built.
    expect(checks([
      node({ role: 'link', ref: 'e1', href: '/docs', depth: 0, accessibleName: 'Docs' }),
      node({ role: 'strong', ref: 'e2', parent: 0, depth: 1 }),
      node({ role: 'button', ref: 'e3', depth: 0, accessibleName: 'Save' }),
      node({ role: 'listbox', ref: 'e4', depth: 0, accessibleName: 'Colors' }),
      node({ role: 'heading', ref: 'e5', parent: 3, depth: 1, name: 'Colors', level: 3 }),
    ])).toEqual([]);
  });

  it('judges a restored name like any other and leaves a control the page names nothing unnamed', () => {
    const findings = analyze([
      node({ role: 'link', ref: 'e1', href: '/a', depth: 0, accessibleName: 'Read more' }),
      node({ role: 'strong', ref: 'e2', parent: 0, depth: 1 }),
      node({ role: 'button', ref: 'e3', depth: 0 }),
      node({ role: 'generic', ref: 'e4', parent: 2, depth: 1, ariaHidden: true }),
      node({ role: 'img', ref: 'e5', depth: 0, accessibleName: 'photo.jpg' }),
    ]).findings;

    expect(findings.map(finding => [finding.check, finding.ref, finding.name])).toEqual([
      ['uninformative-accessible-name', 'e1', 'Read more'],
      ['missing-accessible-name', 'e3', null],
      ['filename-as-accessible-name', 'e5', 'photo.jpg'],
    ]);
  });

  it('never replaces a name the snapshot carries with the measured one', () => {
    expect(checks([
      node({ role: 'link', ref: 'e1', href: '/pricing', name: 'Pricing details', accessibleName: 'click here' }),
    ])).toEqual([]);
  });

  it('does not flag containers, text nodes or named controls', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      node({ role: 'paragraph', ref: 'e2', visibleText: 'Some prose' }),
      node({ role: 'button', ref: 'e3', name: 'Save', visibleText: 'Save' }),
      node({ role: 'button', ref: null, name: null }),
    ])).toEqual([]);
  });

  it('flags names that are useless out of context but keeps specific ones', () => {
    expect(checks([node({ role: 'link', ref: 'e1', name: 'Read more', visibleText: 'Read more', href: '/a' })]))
        .toEqual(['uninformative-accessible-name']);
    expect(checks([node({ role: 'link', ref: 'e1', name: 'Read more about pricing', visibleText: 'Read more about pricing', href: '/a' })]))
        .toEqual([]);
    expect(checks([node({ role: 'link', ref: 'e1', name: 'Click here!', visibleText: 'Click here!', href: '/a' })]))
        .toEqual(['uninformative-accessible-name']);
  });

  it('flags an exposed option with no name but not a named one', () => {
    // A closed <select> exposes no refs, so this only fires for a rendered
    // listbox, where a blank row is an unpickable choice.
    expect(checks([node({ role: 'option', ref: 'e1' })])).toEqual(['missing-accessible-name']);
    expect(checks([node({ role: 'option', ref: 'e1', name: 'Apples', visibleText: 'Apples' })])).toEqual([]);
  });

  it('flags file names used as alt text but not descriptions that mention a photo', () => {
    expect(checks([node({ role: 'img', ref: 'e1', name: 'IMG_1234.jpg' })]))
        .toEqual(['filename-as-accessible-name']);
    expect(checks([node({ role: 'img', ref: 'e1', name: 'DSC00123' })]))
        .toEqual(['filename-as-accessible-name']);
    expect(checks([node({ role: 'img', ref: 'e1', name: 'Photo of the 2024 team offsite' })]))
        .toEqual([]);
  });

  it('does not read a link or button named after a file as bad alt text', () => {
    // Only an image is described by its name; a download link named after the
    // file it fetches has nothing to fix.
    expect(checks([node({ role: 'link', ref: 'e1', name: 'logo.png', visibleText: 'logo.png', href: '/logo.png' })]))
        .toEqual([]);
    expect(checks([node({ role: 'button', ref: 'e1', name: 'IMG_1234.jpg', visibleText: 'IMG_1234.jpg' })]))
        .toEqual([]);
  });

  it('flags visible label and accessible name mismatches without punctuation or case noise', () => {
    expect(checks([node({ role: 'button', ref: 'e1', name: 'Submit form', visibleText: 'Send' })]))
        .toEqual(['label-in-name-mismatch']);
    expect(checks([node({ role: 'button', ref: 'e1', name: 'Search products', visibleText: 'Search' })]))
        .toEqual([]);
    expect(checks([node({ role: 'button', ref: 'e1', name: 'save changes', visibleText: 'SAVE CHANGES!' })]))
        .toEqual([]);
  });

  it('does not treat container text or icon-only controls as a label mismatch', () => {
    expect(checks([
      node({ role: 'link', ref: 'e1', name: 'Product card', visibleText: 'Nice hat 19.99 Add to cart', childCount: 3 }),
      node({ role: 'button', ref: 'e2', name: 'Close dialog', visibleText: '×' }),
    ])).toEqual([]);
  });

  it.each([
    ['Café', 'Cafe\u0301'],
    ['Cafe\u0301', 'Café'],
  ])('matches canonically equivalent accessible name %s and visible label %s', (name, visibleText) => {
    expect(checks([node({ role: 'button', name, visibleText })])).toEqual([]);
  });

  it('groups canonically equivalent sibling names when their destinations differ', () => {
    expect(checks([
      node({ ref: 'parent', childCount: 2 }),
      node({ role: 'link', ref: 'e1', parent: 0, name: 'Café', href: '/a' }),
      node({ role: 'link', ref: 'e2', parent: 0, name: 'Cafe\u0301', href: '/b' }),
    ])).toEqual(['duplicate-accessible-name']);
  });

  it('flags sibling controls that share a name but lead elsewhere', () => {
    const siblings = [
      node({ role: 'list', ref: 'e1' }),
      node({ role: 'link', ref: 'e2', parent: 0, name: 'Download', visibleText: 'Download', href: '/a.pdf' }),
      node({ role: 'link', ref: 'e3', parent: 0, name: 'Download', visibleText: 'Download', href: '/b.pdf' }),
    ];
    expect(checks(siblings)).toEqual(['duplicate-accessible-name']);
  });

  it('does not flag repeated names with the same target or in different containers', () => {
    expect(checks([
      node({ role: 'list', ref: 'e1' }),
      node({ role: 'link', ref: 'e2', parent: 0, name: 'Home', visibleText: 'Home', href: '/' }),
      node({ role: 'link', ref: 'e3', parent: 0, name: 'Home', visibleText: 'Home', href: '/' }),
    ])).toEqual([]);

    expect(checks([
      node({ role: 'listitem', ref: 'e1' }),
      node({ role: 'listitem', ref: 'e2' }),
      node({ role: 'button', ref: 'e3', parent: 0, name: 'Edit', visibleText: 'Edit' }),
      node({ role: 'button', ref: 'e4', parent: 1, name: 'Edit', visibleText: 'Edit' }),
    ])).toEqual([]);
  });

  it('does not claim controls differ when their destination is not observable', () => {
    // Two "Save" submit buttons in one form, or an ARIA link with no href: the
    // audit cannot see what either one does, so it cannot call them ambiguous.
    expect(checks([
      node({ role: 'form', ref: 'e1' }),
      node({ role: 'button', ref: 'e2', parent: 0, name: 'Save', visibleText: 'Save' }),
      node({ role: 'button', ref: 'e3', parent: 0, name: 'Save', visibleText: 'Save' }),
    ])).toEqual([]);

    expect(checks([
      node({ role: 'list', ref: 'e1' }),
      node({ role: 'link', ref: 'e2', parent: 0, name: 'Download', visibleText: 'Download', href: '/a.pdf' }),
      node({ role: 'link', ref: 'e3', parent: 0, name: 'Download', visibleText: 'Download' }),
    ])).toEqual([]);
  });
});

describe('analyzeScreenReader reading order', () => {
  // Every reading-order participant needs rendered text; see the icon-only test below.
  function block(ref: string, text: string, x: number, y: number, overrides: Partial<ScreenReaderNode> = {}) {
    return node({ role: 'paragraph', ref, parent: 0, name: null, visibleText: text, rect: rect(x, y), ...overrides });
  }

  it('property: permuting a single row reports exactly a reversal of its screen-reader-reachable text in reading direction', () => {
    const cell = fc.record({ slot: fc.nat(24), hidden: fc.boolean(), fixed: fc.boolean() });
    const active = (slot: number) => ({ slot, hidden: false, fixed: false });
    fc.assert(fc.property(fc.uniqueArray(cell, { selector: c => c.slot, minLength: 1, maxLength: 12 }),
        fc.constantFrom('ltr', 'rtl'), (row, direction) => {
          const nodes = [node({ direction }), ...row.map((c, i) =>
            block('e' + (i + 2), 'Cell ' + c.slot, c.slot * 140, 20, { ariaHidden: c.hidden, positionFixed: c.fixed, direction }))];
          const slots = row.filter(c => !c.hidden && !c.fixed).map(c => c.slot);
          const sorted = slots.toSorted((a, b) => direction === 'ltr' ? a - b : b - a);
          expect(analyze(nodes).countByCheck['reading-order-mismatch']).toBe(slots.some((slot, i) => slot !== sorted[i]) ? 1 : 0);
        }), { examples: [[[active(0), active(1), active(3), active(2)], 'ltr'], [[active(4), active(1)], 'rtl']] });
  });

  it('flags a single row whose visual order is reversed', () => {
    const result = analyze([
      node({ role: 'generic', ref: 'e1', selector: 'div.toolbar', visibleText: 'First in DOM Second in DOM' }),
      block('e2', 'First in DOM', 200, 10, { role: 'button', name: 'First in DOM' }),
      block('e3', 'Second in DOM', 50, 10, { role: 'button', name: 'Second in DOM' }),
    ]);
    expect(result.findings.map(finding => finding.check)).toEqual(['reading-order-mismatch']);
    expect(result.findings[0].problem).toContain('First in DOM');
    expect(result.findings[0].fix).toContain('Verify the intended sequence with assistive technology');
  });

  it('flags a column whose visual order is reversed by absolute positioning', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Lower but first in DOM', 10, 200),
      block('e3', 'Upper but second in DOM', 10, 10),
    ])).toEqual(['reading-order-mismatch']);
  });

  it('accepts a matching row, a matching column and a right-to-left row', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Back', 10, 10, { role: 'button', name: 'Back' }),
      block('e3', 'Next', 200, 10, { role: 'button', name: 'Next' }),
    ])).toEqual([]);

    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Top paragraph', 10, 10),
      block('e3', 'Bottom paragraph', 10, 200),
    ])).toEqual([]);

    expect(checks([
      node({ role: 'generic', ref: 'e1', direction: 'rtl' }),
      block('e2', 'الأول', 300, 10, { role: 'link', name: 'الأول', href: '/1', direction: 'rtl' }),
      block('e3', 'الثاني', 150, 10, { role: 'link', name: 'الثاني', href: '/2', direction: 'rtl' }),
    ])).toEqual([]);
  });

  it('flags a right-to-left row only when it contradicts right-to-left reading', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1', direction: 'rtl' }),
      block('e2', 'الأول', 150, 10, { role: 'link', name: 'الأول', href: '/1', direction: 'rtl' }),
      block('e3', 'الثاني', 300, 10, { role: 'link', name: 'الثاني', href: '/2', direction: 'rtl' }),
    ])).toEqual(['reading-order-mismatch']);
  });

  it('ignores two-dimensional layouts such as CSS multi-column and grids', () => {
    // DOM order goes down column one then column two; row-major comparison would
    // wrongly call this a mismatch.
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Column one top', 10, 100),
      block('e3', 'Column one bottom', 10, 140),
      block('e4', 'Column two top', 200, 100),
      block('e5', 'Column two bottom', 200, 140),
    ])).toEqual([]);
  });

  it('keeps a transitive overlap chain in one band', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'First in DOM', 400, 10),
      block('e3', 'Second in DOM', 200, 20),
      block('e4', 'Third in DOM', 10, 30),
    ])).toEqual(['reading-order-mismatch']);
  });

  it('connects unequal intervals through a later long bridge without changing DOM order', () => {
    const result = analyze([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'First in DOM', 400, 60, { rect: rect(400, 60, 100, 40) }),
      block('e3', 'Second in DOM', 200, 20, { rect: rect(200, 20, 100, 10) }),
      block('e4', 'Last in DOM', 10, 0, { rect: rect(10, 0, 100, 100) }),
    ]);

    expect(result.countByCheck['reading-order-mismatch']).toBe(1);
    expect(result.findings[0].problem).toContain('Playwright ARIA snapshot order is [paragraph showing "First in DOM" (div) -> paragraph showing "Second in DOM" (div) -> paragraph showing "Last in DOM" (div)]');
    expect(result.findings[0].problem).toContain('visual order is [paragraph showing "Last in DOM" (div) -> paragraph showing "Second in DOM" (div) -> paragraph showing "First in DOM" (div)]');
  });

  it.each(['ltr', 'rtl'] as const)('matches reading order on seeded %s rows without mutating geometry', direction => {
    let seed = 42;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    for (let sample = 0; sample < 60; sample++) {
      const length = 2 + random(38);
      const positions = Array.from({ length }, (_, index) => index);
      if (sample % 3 === 1) {
        positions.reverse();
      } else if (sample % 3 === 2) {
        for (let index = positions.length - 1; index > 0; index--) {
          const other = random(index + 1);
          [positions[index], positions[other]] = [positions[other], positions[index]];
        }
      }
      const nodes = [node({ role: 'generic', ref: 'e1', direction }), ...positions.map((position, index) =>
        block(`e${index + 2}`, `Paragraph ${index}`, position * 120 + 10, 10, {
          direction,
          rect: rect(position * 120 + 10, 10, 3 + random(80), 3 + random(40)),
        }))];
      const before = structuredClone(nodes);
      const mismatch = positions.some((position, index) => position !== (direction === 'rtl' ? length - index - 1 : index));

      expect(analyze(nodes).countByCheck['reading-order-mismatch']).toBe(mismatch ? 1 : 0);
      expect(nodes).toEqual(before);
    }
  });

  it('does not count repeated unions as joining a separate band', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'First row left', 10, 10),
      block('e3', 'First row middle', 200, 10),
      block('e4', 'First row right', 400, 10),
      block('e5', 'Second row left', 10, 100),
    ])).toEqual([]);
  });

  it('finds an inversion after all earlier pairs agree with DOM order', () => {
    const result = analyze([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'First', 10, 10),
      block('e3', 'Second', 200, 10),
      block('e4', 'Third', 600, 10),
      block('e5', 'Fourth', 400, 10),
    ]);

    expect(result.countByCheck['reading-order-mismatch']).toBe(1);
    expect(result.findings[0].problem).toContain('visual order is [paragraph showing "First" (div) -> paragraph showing "Second" (div) -> paragraph showing "Fourth" (div) -> paragraph showing "Third" (div)]');
  });

  it.each(['ltr', 'rtl', 'vertical'] as const)('finds non-adjacent inversions among unequal overlapping %s boxes', layout => {
    const boxes = [rect(100, 10, 20), rect(0, 10, 200), rect(50, 10, 20), rect(400, 10, 20)];
    const nodes = [node({ direction: layout === 'rtl' ? 'rtl' : 'ltr' }), ...boxes.map((box, index) =>
      block(`e${index + 2}`, `Paragraph ${index}`, 0, 0, {
        direction: layout === 'rtl' ? 'rtl' : 'ltr',
        rect: layout === 'rtl' ? rect(500 - box.x - box.width, box.y, box.width, box.height)
          : layout === 'vertical' ? rect(box.y, box.x, box.height, box.width) : box,
      }))];

    expect(checks(nodes)).toEqual(['reading-order-mismatch']);
  });

  it.each(['ltr', 'rtl', 'vertical'] as const)('preserves the inclusive one-pixel inversion tolerance for %s boxes', layout => {
    for (const overlap of [0.99, 1, 1.01]) {
      const boxes = [rect(100, 10, 20), rect(90, 10, 10 + overlap)];
      const nodes = [node({ direction: layout === 'rtl' ? 'rtl' : 'ltr' }), ...boxes.map((box, index) =>
        block(`e${index + 2}`, `Paragraph ${index}`, 0, 0, {
          direction: layout === 'rtl' ? 'rtl' : 'ltr',
          rect: layout === 'rtl' ? rect(500 - box.x - box.width, box.y, box.width, box.height)
            : layout === 'vertical' ? rect(box.y, box.x, box.height, box.width) : box,
        }))];

      expect(analyze(nodes).countByCheck['reading-order-mismatch']).toBe(overlap <= 1 ? 1 : 0);
    }
  });

  it.each([49.9, 50, 50.1])('requires at least fifty percent interval overlap, including %s percent', overlapPercent => {
    const nodes = [
      node({}),
      block('e2', 'First', 200, 0, { rect: rect(200, 0, 20, 10) }),
      block('e3', 'Second', 0, 10 - overlapPercent / 10, { rect: rect(0, 10 - overlapPercent / 10, 20, 10) }),
    ];

    expect(analyze(nodes).countByCheck['reading-order-mismatch']).toBe(overlapPercent >= 50 ? 1 : 0);
  });

  it('keeps different-length intervals with the same start when a long interval bridges bands', () => {
    expect(checks([
      node({}),
      block('e2', 'Short', 400, 0, { rect: rect(400, 0, 20, 10) }),
      block('e3', 'Bridge', 200, 0, { rect: rect(200, 0, 20, 100) }),
      block('e4', 'Later', 0, 60, { rect: rect(0, 60, 20, 20) }),
    ])).toEqual(['reading-order-mismatch']);
  });

  it('keeps an exact-duplicate cluster separate from an isolated outlier', () => {
    const nodes = [node({}), ...Array.from({ length: 80 }, (_, index) =>
      block(`e${index + 2}`, `Paragraph ${index}`, 0, 0)), block('outlier', 'Isolated', 300, 300)];
    const before = structuredClone(nodes);

    expect(checks(nodes)).toEqual([]);
    expect(nodes).toEqual(before);
  });

  it('matches a graph-connectivity oracle on seeded fractional geometry without mutating input', () => {
    let seed = 617;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    const connected = (boxes: Rect[], axis: 'x' | 'y') => {
      const reached = new Set([0]);
      const pending = [0];
      while (pending.length) {
        const current = boxes[pending.pop()!];
        for (let index = 0; index < boxes.length; index++) {
          if (reached.has(index))
            continue;
          const next = boxes[index];
          const overlap = axis === 'x'
            ? Math.min(current.x + current.width, next.x + next.width) - Math.max(current.x, next.x)
            : Math.min(current.y + current.height, next.y + next.height) - Math.max(current.y, next.y);
          const smaller = axis === 'x' ? Math.min(current.width, next.width) : Math.min(current.height, next.height);
          if (overlap >= smaller / 2) {
            reached.add(index);
            pending.push(index);
          }
        }
      }
      return reached.size === boxes.length;
    };
    for (let sample = 0; sample < 180; sample++) {
      const direction = sample % 3 === 0 ? 'rtl' : 'ltr';
      const boxes: Rect[] = [];
      for (let index = 0, count = 2 + random(10); index < count; index++) {
        boxes.push(index && random(4) === 0 ? { ...boxes[random(index)] }
          : rect(random(400) / 4, sample % 3 === 2 ? random(400) / 4 : 10, 2 + random(400) / 4, 2 + random(160) / 4));
      }
      const horizontal = connected(boxes, 'y') && !connected(boxes, 'x');
      const vertical = connected(boxes, 'x') && !connected(boxes, 'y');
      const mismatch = boxes.some((first, index) => boxes.slice(index + 1).some(second =>
        horizontal ? direction === 'rtl' ? first.x + first.width <= second.x + 1 : first.x >= second.x + second.width - 1
          : vertical && first.y >= second.y + second.height - 1));
      const nodes = [node({ direction }), ...boxes.map((box, index) =>
        block(`e${index + 2}`, `Paragraph ${index}`, 0, 0, { rect: box, direction }))];
      const before = structuredClone(nodes);

      expect(analyze(nodes).countByCheck['reading-order-mismatch']).toBe(mismatch ? 1 : 0);
      expect(nodes).toEqual(before);
    }
  });

  it('keeps parent finding order and full counts when reading-order findings are capped', () => {
    const nodes: ScreenReaderNode[] = [];
    for (let group = 0; group < 3; group++) {
      const parent = nodes.length;
      nodes.push(node({ ref: `parent${group}` }),
          block(`first${group}`, 'First', 200, 10, { parent }),
          block(`second${group}`, 'Second', 0, 10, { parent }));
    }
    const result = analyze(nodes, 2);

    expect(result.findings.map(finding => finding.ref)).toEqual(['parent0', 'parent1']);
    expect(result.countByCheck['reading-order-mismatch']).toBe(3);
    expect(result.truncatedChecks).toEqual(['reading-order-mismatch']);
  });

  it('ignores diagonal siblings with no overlapping row or column', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Lower right', 400, 400),
      block('e3', 'Upper left', 10, 10),
      block('e4', 'Middle', 200, 200),
    ])).toEqual([]);
  });

  it('ignores an icon-only control rendered before its label', () => {
    // Disclosure arrows and leading icons carry no text, so their position is a
    // rendering detail rather than a change of reading sequence.
    expect(checks([
      node({ role: 'listitem', ref: 'e1' }),
      block('e2', 'Legislation', 60, 200, { role: 'link', name: 'Legislation', href: '#legislation' }),
      node({ role: 'button', ref: 'e3', parent: 0, name: 'Toggle Legislation subsection', visibleText: '', rect: rect(37, 201, 22, 22) }),
    ])).toEqual([]);
  });

  it('ignores floated media placed beside a later paragraph', () => {
    const siblings = (floating: boolean) => [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Figure caption', 756, 347, { role: 'figure', name: 'Figure caption', floating }),
      block('e3', 'Body paragraph', 264, 347),
    ];
    expect(checks(siblings(false))).toEqual(['reading-order-mismatch']);
    expect(checks(siblings(true))).toEqual([]);
  });

  it('ignores off-canvas, clipped, fixed and overlapping boxes', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Skip to content', -9999, 10, { role: 'link', name: 'Skip to content' }),
      block('e3', 'Clipped', 10, 10, { role: 'link', name: 'Clipped', rect: rect(10, 10, 1, 1) }),
      block('e4', 'Sticky header', 10, 500, { role: 'banner', positionFixed: true }),
      block('e5', 'First paragraph', 10, 10),
      block('e6', 'Overlapping paragraph', 15, 15),
    ])).toEqual([]);
  });

  it('reads direction from the children when the parent carries none of its own', () => {
    // An iframe element's direction is the embedding page's, and a parent that
    // was never measured has no direction at all; both would otherwise be read
    // as ltr and turn a correct right-to-left row into a false mismatch.
    const rtlRow = (parent: Partial<ScreenReaderNode>) => [
      node({ role: 'iframe', ref: 'e1', tagName: 'iframe', direction: 'ltr', ...parent }),
      block('f1e2', 'rishon', 300, 10, { role: 'link', name: 'rishon', href: '/1', direction: 'rtl' }),
      block('f1e3', 'sheni', 150, 10, { role: 'link', name: 'sheni', href: '/2', direction: 'rtl' }),
    ];
    expect(checks(rtlRow({ rect: rect(0, 0, 300, 80) }))).toEqual([]);
    expect(checks(rtlRow({ ref: null, rect: null, tagName: null }))).toEqual([]);

    // The same row in the wrong right-to-left order is still reported.
    expect(checks([
      node({ role: 'iframe', ref: 'e1', tagName: 'iframe', rect: rect(0, 0, 300, 80) }),
      block('f1e2', 'rishon', 150, 10, { role: 'link', name: 'rishon', href: '/1', direction: 'rtl' }),
      block('f1e3', 'sheni', 300, 10, { role: 'link', name: 'sheni', href: '/2', direction: 'rtl' }),
    ])).toEqual(['reading-order-mismatch']);
  });

  it('ignores elements that were not measured', () => {
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Unmeasured', 0, 0, { rect: null }),
      block('e3', 'Measured', 10, 10),
    ])).toEqual([]);
  });
});

describe('analyzeScreenReader bounds and toggles', () => {
  it('honours the check toggles', () => {
    const nodes = [
      node({ role: 'textbox', ref: 'e1' }),
      node({ role: 'generic', ref: 'e2' }),
      node({ role: 'button', ref: 'e3', parent: 1, name: 'Back', visibleText: 'Back', rect: rect(200, 10) }),
      node({ role: 'button', ref: 'e4', parent: 1, name: 'Next', visibleText: 'Next', rect: rect(50, 10) }),
    ];
    expect(analyzeScreenReader(nodes, { checkNames: false, checkReadingOrder: true, maxFindingsPerCheck: 20 })
        .findings.map(finding => finding.check)).toEqual(['reading-order-mismatch']);
    expect(analyzeScreenReader(nodes, { checkNames: true, checkReadingOrder: false, maxFindingsPerCheck: 20 })
        .findings.map(finding => finding.check)).toEqual(['missing-accessible-name']);
  });
});
