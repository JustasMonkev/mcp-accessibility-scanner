import fc from 'fast-check';
import fs from 'fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright';
import auditScreenReaderTools, {
  analyzeScreenReader,
  parseAriaSnapshot,
  type ElementFacts,
  type Rect,
  type ScreenReaderCheck,
  type ScreenReaderNode,
} from '../src/tools/auditScreenReader.js';
import { Response } from '../src/response.js';
import { injectAxeForNames } from '../src/tools/axe.js';
import { measureScreenReaderElements, readElementFacts } from '../src/tools/screenReaderMeasurement.js';

function node(overrides: Partial<ScreenReaderNode>): ScreenReaderNode {
  return {
    role: 'generic',
    name: null,
    level: null,
    ref: 'e1',
    depth: 0,
    parent: null,
    tagName: 'div',
    selector: 'div',
    visibleText: null,
    href: null,
    accessibleName: null,
    nameMeasured: true,
    rect: null,
    direction: 'ltr',
    positionFixed: false,
    floating: false,
    ariaHidden: false,
    childCount: 0,
    ...overrides,
  };
}

function rect(x: number, y: number, width = 100, height = 20): Rect {
  return { x, y, width, height };
}

function analyze(nodes: ScreenReaderNode[], maxFindingsPerCheck = 20) {
  return analyzeScreenReader(nodes, { checkNames: true, checkReadingOrder: true, maxFindingsPerCheck });
}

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
    expect(checks([
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Figure caption', 756, 628, { role: 'figure', name: 'Figure caption', floating: true }),
      block('e3', 'Body paragraph', 264, 347),
    ])).toEqual([]);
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
  it('caps findings per check while still counting and reporting the truncation', () => {
    const nodes = Array.from({ length: 5 }, (_, index) => node({ role: 'textbox', ref: `e${index + 1}` }));
    const result = analyze(nodes, 2);
    expect(result.findings).toHaveLength(2);
    expect(result.countByCheck['missing-accessible-name']).toBe(5);
    expect(result.truncatedChecks).toEqual(['missing-accessible-name']);
  });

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

const baseFacts: ElementFacts = {
  tagName: 'div',
  selector: 'div',
  visibleText: null,
  href: null,
  accessibleName: null,
  nameMeasured: false,
  rect: null,
  direction: 'ltr',
  positionFixed: false,
  floating: false,
  ariaHidden: false,
};

function snapshotOf(entries: { role: string; ref: string }[]): string {
  return ['- generic:', ...entries.map(entry => `  - ${entry.role} [ref=${entry.ref}]`)].join('\n');
}

function createToolHarness(options: {
  snapshot: string;
  factsFor?: (ref: string, nameMeasured: boolean) => Partial<ElementFacts>;
  staleRefs?: (ref: string) => boolean;
  staleDelayMs?: number;
  /**
   * What the frame does with the axe installation: accept, reject, or never
   * answer within its budget. 'hang' alone is a busy frame that answers the
   * evaluations after it; with `frozen` the frame answers nothing at all.
   */
  installAxe?: 'accept' | 'reject' | 'hang';
  installAxeDelayFor?: (frameIndex: number) => number;
  frozen?: boolean;
  /** Give every fake frame the child-frame timeout instead of modeling frame 0 as the main frame. */
  childFrames?: boolean;
  frameCount?: number;
  frameReadDelayMs?: number;
  frameReadDelayFor?: (frameIndex: number) => number;
  ownerFrameDelayMs?: number;
}) {
  const concurrency = { current: 0, max: 0 };
  const frameConcurrency = { current: 0, max: 0 };
  const ownerFrames = { calls: 0, current: 0, max: 0 };
  const disposals = { count: 0 };
  const installs = { count: 0 };
  const frames: any[] = Array.from({ length: options.frameCount ?? 1 }, (_, frameIndex) => ({
    parentFrame: () => options.childFrames || frameIndex > 0 ? ({}) : null,
    evaluate: vi.fn(async (collect: unknown, input: { elements: { ref: string }[]; measureNames: boolean; measureNameMask?: boolean[] }) => {
      frameConcurrency.current++;
      try {
        frameConcurrency.max = Math.max(frameConcurrency.max, frameConcurrency.current);
        if (options.frozen)
          await new Promise(() => undefined);
        if (typeof collect !== 'string') {
          const delay = options.frameReadDelayFor?.(frameIndex) ?? options.frameReadDelayMs;
          if (delay)
            await new Promise(resolve => setTimeout(resolve, delay));
          const measured = input.measureNames && installs.count > 0 && (options.installAxe ?? 'accept') === 'accept';
          return input.elements.map((handle, position) => {
            const nameMeasured = measured && (!input.measureNameMask || input.measureNameMask[position]);
            return { ...baseFacts, nameMeasured, ...options.factsFor?.(handle.ref, nameMeasured) };
          });
        }
        installs.count++;
        const installDelay = options.installAxeDelayFor?.(frameIndex);
        if (installDelay)
          await new Promise(resolve => setTimeout(resolve, installDelay));
        if (options.installAxe === 'reject')
          throw new Error('Evaluation failed');
        if (options.installAxe === 'hang')
          await new Promise(() => undefined);
        return undefined;
      } finally {
        frameConcurrency.current--;
      }
    }),
  }));
  const frame = frames[0];
  const resolveRef = async (selector: string) => {
    const ref = selector.replace('aria-ref=', '');
    const stale = options.staleRefs?.(ref) ?? false;
    concurrency.current++;
    concurrency.max = Math.max(concurrency.max, concurrency.current);
    await new Promise(resolve => setTimeout(resolve, stale ? options.staleDelayMs ?? 0 : 0));
    concurrency.current--;
    const frameIndexMatch = /^(?:f(\d+))?e\d+$/.exec(ref);
    const frameIndex = frameIndexMatch ? Number(frameIndexMatch[1] ?? 0) : Number(ref.replace(/\D/g, '')) % frames.length;
    const owner = frames[frameIndex];
    return stale ? null : {
      ref,
      ownerFrame: async () => {
        ownerFrames.calls++;
        ownerFrames.current++;
        frameConcurrency.current++;
        try {
          ownerFrames.max = Math.max(ownerFrames.max, ownerFrames.current);
          frameConcurrency.max = Math.max(frameConcurrency.max, frameConcurrency.current);
          if (options.ownerFrameDelayMs)
            await new Promise(resolve => setTimeout(resolve, options.ownerFrameDelayMs));
          return owner;
        } finally {
          ownerFrames.current--;
          frameConcurrency.current--;
        }
      },
      dispose: async () => { disposals.count++; },
    };
  };
  const page: any = {
    ariaSnapshot: vi.fn(async () => options.snapshot),
    frames: vi.fn(() => frames),
    mainFrame: vi.fn(() => frame),
    url: vi.fn(() => 'https://example.com/'),
    $: vi.fn(resolveRef),
    locator: vi.fn((selector: string) => ({
      elementHandle: () => resolveRef(selector),
    })),
  };
  const outputFile = vi.fn(async (name: string) => `/tmp/${name}`);
  const tab: any = {
    modalStates: () => [],
    page,
    context: { outputFile },
  };
  const context: any = { currentTabOrDie: () => tab, config: {} };
  return { context, concurrency, frameConcurrency, ownerFrames, disposals, installs, frame, frames, outputFile };
}

describe('screen-reader measurement contract', () => {
  it('property: the Axe name build uses the actual owner’s deadline: ten seconds on main, one on children', async () => {
    const delay = fc.constantFrom(50, 999, 1001, 5000, 9999, 10001);
    await fc.assert(fc.asyncProperty(delay, delay, async (main, child) => {
      vi.useFakeTimers();
      try {
        const snapshot = snapshotOf(['e1', 'f1e2', 'f2e3'].map(ref => ({ role: 'button', ref })));
        const harness = createToolHarness({ snapshot, frameCount: 3, installAxeDelayFor: i => [main, child, 0][i] });
        const pending = measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), { maxElements: 3, checkNames: true });
        await vi.runAllTimersAsync();
        const measured = await pending;
        const expected = [main < 10000, child < 1000, true];
        expect(expected.map((_, i) => measured.factsByIndex.get(i + 1)?.nameMeasured ?? false)).toEqual(expected);
        expect(measured.limitations.unresolvedElements).toBe(expected.filter(available => !available).length);
      } finally {
        vi.useRealTimers();
      }
    }), { numRuns: 14, examples: [[5000, 5000], [10001, 999]] });
  });

  it('property: concurrent readers share the frame limit until actual settlement, and later audits can recover', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 2, max: 7 }), fc.boolean(),
        async (readers, frameCount, timeout) => {
          vi.useFakeTimers();
          try {
            const snapshot = snapshotOf(Array.from({ length: frameCount }, (_, i) => ({ ref: 'b' + i, role: 'button' })));
            let delay = timeout ? 1500 : 10;
            const harness = createToolHarness({ snapshot, frameCount, childFrames: true, frameReadDelayFor: () => delay });
            const measure = () => measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot),
                { maxElements: frameCount, checkNames: false });
            const pending = Promise.allSettled(Array.from({ length: readers }, measure));
            await vi.runAllTimersAsync();
            const results = await pending;
            for (const result of results) {
              if (timeout) {
                expect(result.status).toBe('rejected');
              } else {
                expect(result).toMatchObject({ status: 'fulfilled', value: {
                  analyzedElements: frameCount, limitations: { unresolvedElements: 0, stoppedAtFrameWorkLimit: null },
                } });
              }
            }
            expect(harness.frameConcurrency.max).toBeLessThanOrEqual(4);
            expect(harness.frameConcurrency.current).toBe(0);
            delay = 0;
            const retry = measure();
            await vi.runAllTimersAsync();
            expect((await retry).factsByIndex.size).toBe(frameCount);
          } finally {
            vi.useRealTimers();
          }
        }), { numRuns: 14, examples: [[2, 6, true], [3, 5, false]] });
  });

  it('property: hidden and stale refs do not spend the reachable budget or shift evidence onto another snapshot node', async () => {
    const status = fc.constantFrom('visible', 'hidden', 'stale');
    await fc.assert(fc.asyncProperty(fc.array(status, { minLength: 1, maxLength: 32 }), fc.integer({ min: 1, max: 10 }),
        async (entries, limit) => {
          const byIndex = ['visible', ...entries]; // At least one ref resolves, so the audit can publish a partial result.
          const snapshot = snapshotOf(byIndex.map((_, i) => ({ ref: 'b' + i, role: 'button' })));
          const statusOf = (ref: string) => byIndex[Number(ref.slice(1))];
          const harness = createToolHarness({
            snapshot, frameCount: 3, staleRefs: ref => statusOf(ref) === 'stale',
            factsFor: ref => ({ selector: '#' + ref, ariaHidden: statusOf(ref) === 'hidden' }),
          });
          const nodes = parseAriaSnapshot(snapshot);
          const result = await measureScreenReaderElements(harness.context.currentTabOrDie().page, nodes, { maxElements: limit, checkNames: false });
          let count = 0;
          let visible = 0;
          while (visible < limit && count < Math.min(2 * limit, byIndex.length)) {
            if (byIndex[count] === 'visible')
              visible++;
            count++;
          }
          const considered = byIndex.slice(0, count);
          expect(result.analyzedElements).toBe(count);
          expect(result.limitations.unresolvedElements).toBe(considered.filter(status => status === 'stale').length);
          expect(result.limitations.truncatedElements).toBe(byIndex.length - count);
          const measuredRefs = nodes.flatMap((n, i) => result.factsByIndex.has(i) ? [result.factsByIndex.get(i)!.selector] : []);
          expect(measuredRefs).toEqual(considered.flatMap((status, i) => status === 'stale' ? [] : ['#b' + i]));
        }), { numRuns: 32, examples: [[['hidden', 'stale', 'visible', 'visible'], 2]] });
  });

  it('returns snapshot-indexed facts, limitations and reachable-budget progress', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf([
        { role: 'img', ref: 'h0' },
        ...Array.from({ length: 4 }, (_, index) => ({ role: 'button', ref: `b${index + 1}` })),
      ]),
      staleRefs: ref => ref === 'b2',
      factsFor: ref => ref === 'h0' ? { ariaHidden: true } : {},
    });
    const reportProgress = vi.fn<(progress: { progress: number; total: number; message: string }) => Promise<void>>().mockResolvedValue(undefined);

    const measured = await measureScreenReaderElements(
        harness.context.currentTabOrDie().page, parseAriaSnapshot(await harness.context.currentTabOrDie().page.ariaSnapshot()),
        { maxElements: 2, checkNames: false, reportProgress });

    expect([...measured.factsByIndex.keys()]).toEqual([1, 2, 4]);
    expect(measured).toMatchObject({
      totalElements: 5,
      analyzedElements: 4,
      limitations: {
        unresolvedElements: 1,
        unmeasuredNames: 0,
        truncatedElements: 1,
        stoppedAtFrameWorkLimit: null,
        stoppedAtRefWorkLimit: null,
      },
    });
    expect(reportProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { progress: 2, total: 4, message: 'Measured 2 accessibility tree elements (1/2 screen-reader-reachable)' },
      { progress: 3, total: 4, message: 'Measured 3 accessibility tree elements (1/2 screen-reader-reachable)' },
      { progress: 4, total: 4, message: 'Measured 4 accessibility tree elements (2/2 screen-reader-reachable)' },
    ]);
    expect(harness.disposals.count).toBe(3);
    expect(harness.installs.count).toBe(0);
  });

  it('disposes the measured handles when the caller cancels during progress reporting', async () => {
    const harness = createToolHarness({ snapshot: snapshotOf(Array.from({ length: 3 }, (_, index) => ({ role: 'button', ref: `b${index}` }))) });
    const reportProgress = vi.fn<(progress: { progress: number; total: number; message: string }) => Promise<void>>()
        .mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError'));

    await expect(measureScreenReaderElements(
        harness.context.currentTabOrDie().page, parseAriaSnapshot(await harness.context.currentTabOrDie().page.ariaSnapshot()),
        { maxElements: 3, checkNames: false, reportProgress })).rejects.toThrow('aborted');

    expect(harness.disposals.count).toBe(3);
  });

  it('bounds an entirely hidden snapshot independently of the reachable budget', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 12 }, (_, index) => ({ role: 'img', ref: `h${index}` }))),
      factsFor: () => ({ ariaHidden: true }),
    });

    const measured = await measureScreenReaderElements(
        harness.context.currentTabOrDie().page, parseAriaSnapshot(await harness.context.currentTabOrDie().page.ariaSnapshot()),
        { maxElements: 5, checkNames: false });

    expect(measured.analyzedElements).toBe(10);
    expect(measured.factsByIndex.size).toBe(10);
    expect(measured.limitations).toEqual({
      unresolvedElements: 0,
      unmeasuredNames: 0,
      truncatedElements: 2,
      stoppedAtFrameWorkLimit: null,
      stoppedAtRefWorkLimit: null,
    });
  });

  it('returns a stable partial measurement while late reads retain ownership until settlement', async () => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        frameCount: 8,
        childFrames: true,
        frameReadDelayFor: frameIndex => frameIndex < 2 ? 0 : 1_500,
      });
      const page = harness.context.currentTabOrDie().page;
      const nodes = parseAriaSnapshot(await page.ariaSnapshot());
      const pending = measureScreenReaderElements(page, nodes, { maxElements: 8, checkNames: false });
      await vi.advanceTimersByTimeAsync(1_100);
      const measured = await pending;

      expect(measured.factsByIndex.size).toBe(2);
      expect(measured.limitations).toEqual({
        unresolvedElements: 6,
        unmeasuredNames: 0,
        truncatedElements: 0,
        stoppedAtFrameWorkLimit: 4,
        stoppedAtRefWorkLimit: null,
      });
      expect(harness.frameConcurrency.current).toBe(4);
      expect(harness.disposals.count).toBe(4);
      await vi.advanceTimersByTimeAsync(500);
      expect(harness.frameConcurrency.current).toBe(0);
      expect(harness.disposals.count).toBe(8);
      expect(measured.factsByIndex.size).toBe(2);
      expect(measured.limitations.unresolvedElements).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('audit_screen_reader tool measurement', () => {
  const tool = auditScreenReaderTools.find(entry => entry.schema.name === 'audit_screen_reader')!;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  async function run(harness: ReturnType<typeof createToolHarness>, maxElements: number, checkNames = true, checkReadingOrder = true) {
    const response = new Response(harness.context, 'audit_screen_reader', {});
    await tool.handle(harness.context, {
      checkNames,
      checkReadingOrder,
      maxElements,
      maxFindingsPerCheck: 20,
    }, response);
    return response.result();
  }

  it('reserves an explicit report before reading the accessibility tree', async () => {
    const harness = createToolHarness({ snapshot: '- button "Save" [ref=e1]' });
    harness.outputFile.mockRejectedValue(new Error('Output file already exists'));
    const response = new Response(harness.context, 'audit_screen_reader', {});

    await expect(tool.handle(harness.context, tool.schema.inputSchema.parse({ reportFile: 'taken.json' }), response))
        .rejects.toThrow('Output file already exists');

    expect(harness.context.currentTabOrDie().page.ariaSnapshot).not.toHaveBeenCalled();
  });

  it('spends the element budget on elements a screen reader can reach', async () => {
    // The AI snapshot also refs aria-hidden subtrees: slicing the raw ref list
    // let 60 decorative icons eat the whole budget and hide the two real defects.
    const harness = createToolHarness({
      snapshot: snapshotOf([
        ...Array.from({ length: 60 }, (_, index) => ({ role: 'img', ref: `h${index}` })),
        { role: 'button', ref: 'b1' },
        { role: 'button', ref: 'b2' },
      ]),
      factsFor: ref => ref.startsWith('h') ? { ariaHidden: true } : {},
    });

    const result = await run(harness, 50);
    expect(result).toContain('Elements analyzed: 62');
    expect(result).toContain('missing-accessible-name | 2');
  });

  it('still stops at the budget when every element is reachable', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 62 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    });

    const result = await run(harness, 50);
    expect(result).toContain('Elements analyzed: 50');
    expect(result).toContain('truncated: analyzed the first 50 of 62');
    expect(result).toContain('missing-accessible-name | 50');
  });

  it('stops at the budget when it is not a multiple of the chunk size', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    });

    // A whole extra chunk used to be taken: 100 elements analyzed for maxElements 51.
    expect(await run(harness, 51)).toContain('Elements analyzed: 51');
    expect(await run(createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    }), 5)).toContain('Elements analyzed: 5');
    expect(await run(createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 460 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
    }), 201)).toContain('Elements analyzed: 201');
  });

  it('resolves refs in parallel batches so a stale snapshot cannot stall the audit', async () => {
    // Every ref of a rerendered page times out; resolving them one at a time
    // costs one full timeout per element.
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      staleRefs: () => true,
      staleDelayMs: 5,
    });

    // Nothing resolved means nothing was evaluated: reporting "Findings: 0"
    // here would present an unaudited page as clean.
    await expect(run(harness, 50)).rejects.toThrow(/None of the 100 accessibility tree elements could be resolved/);
    expect(harness.concurrency.max).toBe(50);
  });

  it('keeps unsettled ref queries bounded across chunks, concurrent audits and retries', async () => {
    vi.useFakeTimers();
    const held = Promise.withResolvers<void>();
    const disposeLate = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 202 }, (_, index) => ({ role: 'button', ref: `e${index}` }))),
      });
      const page = harness.context.currentTabOrDie().page;
      const resolveRef = page.$.getMockImplementation();
      page.$.mockImplementation(async () => {
        await held.promise;
        return { dispose: disposeLate };
      });

      const outcomes = [run(harness, 202), run(harness, 202)].map(audit => audit.then(() => null, error => error));
      await vi.advanceTimersByTimeAsync(2_100);
      expect(page.$).toHaveBeenCalledTimes(200);
      for (const outcome of outcomes)
        expect((await outcome)?.message).toMatch(/nothing was evaluated/);

      await expect(run(harness, 202)).rejects.toThrow(/Timed-out ref lookups reached the 200-operation limit/);
      expect(page.$).toHaveBeenCalledTimes(200);

      held.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(disposeLate).toHaveBeenCalledTimes(200);
      page.$.mockImplementation(resolveRef);
      const recovered = run(harness, 1);
      await vi.advanceTimersByTimeAsync(10);
      expect(await recovered).toContain('Elements analyzed: 1');
    } finally {
      held.resolve();
      vi.useRealTimers();
    }
  });

  it('reports the ref work limit without losing findings from resolved elements', async () => {
    vi.useFakeTimers();
    const held = Promise.withResolvers<null>();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 460 }, (_, index) => ({ role: 'button', ref: `e${index}` }))),
      });
      const page = harness.context.currentTabOrDie().page;
      const resolveRef = page.$.getMockImplementation();
      page.$.mockImplementation((selector: string) => selector === 'aria-ref=e0' ? resolveRef(selector) : held.promise);

      const audit = run(harness, 460);
      await vi.advanceTimersByTimeAsync(2_100);

      const result = await audit;
      expect(page.$).toHaveBeenCalledTimes(201);
      expect(result).toContain('stopped after 201 of 460: timed-out ref lookups reached the 200-operation limit');
      expect(result).toContain('WARNING: 200 of these went stale before measurement');
      expect(result).toContain('missing-accessible-name | 1');
      const report = JSON.parse(String(vi.mocked(fs.promises.writeFile).mock.calls[0][1]));
      expect(report.elements).toMatchObject({ analyzed: 201, unresolved: 200, truncated: true });
    } finally {
      held.resolve(null);
      vi.useRealTimers();
    }
  });

  it('measures frame batches through the bounded concurrency pool', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      frameReadDelayMs: 10,
    });

    await run(harness, 8, false);
    expect(harness.frameConcurrency.max).toBe(4);
  });

  it.each([
    { name: 'fact reads', checkNames: false, frameReadDelayMs: 1_500 },
    { name: 'axe installations', checkNames: true, installAxe: 'hang' as const },
  ])('does not replace four timed-out $name with more frame work', async ({ checkNames, ...options }) => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        frameCount: 8,
        childFrames: true,
        ...options,
      });

      const audit = run(harness, 8, checkNames);
      const outcome = audit.then(() => 'resolved', () => 'rejected');
      await vi.advanceTimersByTimeAsync(1_100);
      expect(harness.frameConcurrency.max).toBe(4);
      expect(harness.frameConcurrency.current).toBe(4);
      expect(harness.frames.reduce((sum, frame) => sum + frame.evaluate.mock.calls.length, 0)).toBe(4);
      expect(await outcome).toBe('rejected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps timed-out owner-frame lookups inside the shared limit', async () => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        frameCount: 8,
        ownerFrameDelayMs: 10_500,
      });

      const outcome = run(harness, 8, false).then(() => 'resolved', () => 'rejected');
      await vi.advanceTimersByTimeAsync(10_100);
      expect(harness.ownerFrames.calls).toBe(4);
      expect(harness.ownerFrames.current).toBe(4);
      expect(harness.ownerFrames.max).toBe(4);
      expect(harness.disposals.count).toBe(4);
      expect(await outcome).toBe('rejected');
      await vi.advanceTimersByTimeAsync(500);
      expect(harness.disposals.count).toBe(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares the frame-work limit across overlapping audits of one page', async () => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        frameCount: 8,
        childFrames: true,
        frameReadDelayMs: 1_500,
      });

      const outcomes = [run(harness, 8, false), run(harness, 8, false)]
          .map(audit => audit.then(() => 'resolved', () => 'rejected'));
      await vi.advanceTimersByTimeAsync(1_100);
      expect(harness.frameConcurrency.max).toBe(4);
      expect(harness.frameConcurrency.current).toBe(4);
      expect(harness.frames.reduce((sum, frame) => sum + frame.evaluate.mock.calls.length, 0)).toBe(4);
      expect(await Promise.all(outcomes)).toEqual(['rejected', 'rejected']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for healthy frame work from an overlapping audit', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      frameCount: 8,
      frameReadDelayMs: 10,
    });

    const results = await Promise.all([run(harness, 8, false), run(harness, 8, false)]);
    expect(results.every(result => result.includes('Elements analyzed: 8'))).toBe(true);
    expect(harness.frameConcurrency.max).toBe(4);
    expect(harness.frames.reduce((sum, frame) => sum + frame.evaluate.mock.calls.length, 0)).toBe(16);
  });

  it('reports where measurement stopped when timed-out work fills the pool', async () => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 460 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        frameCount: 8,
        childFrames: true,
        frameReadDelayFor: frameIndex => frameIndex < 2 ? 0 : 1_500,
      });

      const audit = run(harness, 460, false);
      await vi.advanceTimersByTimeAsync(1_100);
      const result = await audit;
      expect(result).toContain('stopped after 200 of 460: timed-out frame work reached the 4-operation limit');
      expect(result).toContain('WARNING: 150 of these went stale before measurement');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a frame that timed out in an earlier chunk', async () => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        childFrames: true,
        frameReadDelayMs: 1_500,
      });

      const outcome = run(harness, 401, false).then(() => 'resolved', () => 'rejected');
      await vi.advanceTimersByTimeAsync(1_100);
      expect(harness.frame.evaluate).toHaveBeenCalledTimes(1);
      expect(harness.frameConcurrency.current).toBe(1);
      expect(harness.disposals.count).toBe(201);
      expect(await outcome).toBe('rejected');
      await vi.advanceTimersByTimeAsync(500);
      expect(harness.disposals.count).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: 'fact read', checkNames: false, installAxe: undefined },
    { name: 'axe installation', checkNames: true, installAxe: undefined },
    { name: 'rejected axe installation', checkNames: true, installAxe: 'reject' as const },
  ])('retries a frame after a timed-out $name settles', async ({ checkNames, installAxe }) => {
    vi.useFakeTimers();
    try {
      let slowCalls = 0;
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        frameCount: 8,
        childFrames: true,
        installAxe,
        installAxeDelayFor: frameIndex => checkNames && frameIndex === 0 && slowCalls++ === 0 ? 1_500 : 0,
        frameReadDelayFor: frameIndex => !checkNames && frameIndex === 0 && slowCalls++ === 0 ? 1_500 : frameIndex ? 900 : 0,
      });

      const audit = run(harness, 401, checkNames);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await audit).toContain('Elements analyzed: 401');
      const frameZeroReads = harness.frames[0].evaluate.mock.calls
          .filter(([collect]: [unknown]) => typeof collect !== 'string');
      expect(frameZeroReads).toHaveLength(checkNames ? 2 : 3);
      const frameZeroInstalls = harness.frames[0].evaluate.mock.calls
          .filter(([collect]: [unknown]) => typeof collect === 'string');
      expect(frameZeroInstalls).toHaveLength(checkNames ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports saturation and cleans up when it happens in the final chunk', async () => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf(Array.from({ length: 8 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
        frameCount: 8,
        childFrames: true,
        frameReadDelayFor: frameIndex => frameIndex < 2 ? 0 : 1_500,
      });

      const audit = run(harness, 8, false);
      await vi.advanceTimersByTimeAsync(1_100);
      const result = await audit;
      expect(result).toContain('stopped after 8 of 8: timed-out frame work reached the 4-operation limit');
      expect(result).toContain('WARNING: 6 of these went stale before measurement');
      expect(harness.disposals.count).toBe(4);
      const report = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(report.elements.truncated).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(harness.disposals.count).toBe(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns when part of the snapshot went stale instead of silently skipping it', async () => {
    // A partial rerender: the resolved half is still audited, but the result
    // must say the other half was never evaluated.
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 10 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      staleRefs: ref => Number(ref.slice(1)) >= 5,
    });

    const result = await run(harness, 50);
    expect(result).toContain('Elements analyzed: 10');
    expect(result).toContain('WARNING: 5 of these went stale before measurement');
    // The five resolved nameless buttons are still reported.
    expect(result).toContain('missing-accessible-name | 5');
  });

  it('installs axe once per frame for the name checks, and not at all without them', async () => {
    const entries = Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }));

    const withNames = createToolHarness({ snapshot: snapshotOf(entries) });
    await run(withNames, 401);
    expect(withNames.installs.count).toBe(1);
    expect(withNames.frame.evaluate.mock.calls.filter(([collect]: [unknown]) => typeof collect !== 'string').length).toBeGreaterThan(1);

    const withoutNames = createToolHarness({ snapshot: snapshotOf(entries) });
    const result = await run(withoutNames, 401, false);
    expect(withoutNames.installs.count).toBe(0);
    expect(result).not.toContain('accessible names could not be measured');
    // The collector is told not to measure, so a copy an earlier audit left
    // in the page is not used either.
    expect(withoutNames.frame.evaluate.mock.calls.every(([, input]: any[]) => input.measureNames === false)).toBe(true);
  });

  it('counts unmeasured names from the measurement itself, not from the installation', async () => {
    // The copy can be in the frame and still fail to build its tree.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }, { role: 'button', ref: 'b3' }]),
      factsFor: ref => ref === 'b2' ? { nameMeasured: false } : {},
    });

    const result = await run(harness, 50);
    expect(harness.installs.count).toBe(1);
    expect(result).toContain('WARNING: accessible names could not be measured for 1 of these');
  });

  it('says so when the frame rejects the axe installation instead of reporting distilled names as missing', async () => {
    // Without a measured name a control named through its children looks
    // unnamed, so a clean-looking count must carry the caveat.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }]),
      installAxe: 'reject',
    });

    const result = await run(harness, 50);
    expect(harness.installs.count).toBe(1);
    expect(result).toContain('WARNING: accessible names could not be measured for 2 of these');
    expect(result).toContain('missing-accessible-name | 0');
    expect(result).toContain('Missing name inconclusive (no snapshot name, accessible name not measured; not counted as missing-accessible-name): 2');
    expect(result).toContain('coverage was partial (see warnings above)');
    expect(result).not.toContain('No screen-reader-level issues detected');
  });

  it('counts a measured empty name as missing and an unmeasured one as inconclusive in the same run', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }]),
      factsFor: ref => ref === 'b2' ? { nameMeasured: false, selector: 'button#unmeasured' } : { selector: 'button#empty' },
    });
    const response = new Response(harness.context, 'audit_screen_reader', {});
    await tool.handle(harness.context, { checkNames: true, checkReadingOrder: true, maxElements: 50, maxFindingsPerCheck: 20 }, response);

    const text = response.result();
    expect(text).toContain('WARNING: accessible names could not be measured for 1 of these');
    expect(text).toContain('missing-accessible-name | 1');
    expect(text).toContain('Missing name inconclusive (no snapshot name, accessible name not measured; not counted as missing-accessible-name): 1');
    expect(text).toContain('- button button#unmeasured Ref: b2');
    const structured = response.structuredContent() as any;
    expect(structured.findings.map((finding: { check: string; ref: string }) => [finding.check, finding.ref])).toEqual([['missing-accessible-name', 'b1']]);
    expect(structured.inconclusiveNames).toEqual({ count: 1, elements: [{ ref: 'b2', role: 'button', selector: 'button#unmeasured' }] });
    const report = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
    expect(structured.checks['missing-accessible-name'].fix).toContain(report.findings[0].fix);
    expect(structured.checks['missing-accessible-name'].fix).toContain('Images: Describe it with alt text');
    expect(report.inconclusiveNames).toEqual(structured.inconclusiveNames);
    expect(report.countByCheck['missing-accessible-name']).toBe(1);
  });

  it('does not ask a frame that refused the axe copy to measure names', async () => {
    // Every batch of that frame is collected without names, not just the one
    // whose installation failed: the copy is not there to read from.
    const harness = createToolHarness({
      snapshot: snapshotOf(Array.from({ length: 401 }, (_, index) => ({ role: 'button', ref: `b${index}` }))),
      installAxe: 'reject',
    });

    const result = await run(harness, 401);
    const collects = harness.frame.evaluate.mock.calls.filter(([collect]: [unknown]) => typeof collect !== 'string');
    expect(collects.length).toBeGreaterThan(1);
    expect(collects.every(([, input]: [unknown, { measureNames: boolean }]) => ! input.measureNames)).toBe(true);
    expect(result).toContain('WARNING: accessible names could not be measured for 401 of these');
  });

  it('ends instead of hanging when a frame never answers anything', async () => {
    // The installation timeout does not stop the work inside the frame; the
    // audit must not queue measurement behind it. With nothing measured it
    // ends the way an all-stale page does: an error, not a clean report.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }, { role: 'button', ref: 'b2' }]),
      installAxe: 'hang',
      frozen: true,
      childFrames: true,
    });

    await expect(run(harness, 50)).rejects.toThrow('None of the 2 accessibility tree elements could be resolved');
  });

  it('is bounded on a child frame that stops answering even when names are not checked', async () => {
    // Without an installation there is no refusal to learn from, so a child
    // frame is read under the scan's budget on every read.
    const harness = createToolHarness({
      snapshot: snapshotOf([{ role: 'button', ref: 'b1' }]),
      frozen: true,
      childFrames: true,
    });

    await expect(run(harness, 50, false)).rejects.toThrow('None of the 1 accessibility tree elements could be resolved');
    expect(harness.installs.count).toBe(0);
  });

  it('is bounded on a main frame that stops answering, under its larger budget', async () => {
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf([{ role: 'button', ref: 'b1' }]),
        frozen: true,
      });

      const audit = run(harness, 50, false);
      const outcome = audit.then(() => 'resolved', () => 'rejected');
      // The child budget alone is not enough for the main frame.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(harness.frame.evaluate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await outcome).toBe('rejected');
      await expect(audit).rejects.toThrow('None of the 1 accessibility tree elements could be resolved');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a hanging main-frame installation the main frame\'s budget, not a child\'s', async () => {
    // The installation carries no timeout of its own: the frame-work pool
    // supplies it, from the frame the call names. Named the wrong frame, a
    // main frame that is merely slow to install would be abandoned after the
    // child budget and its names reported unmeasured.
    vi.useFakeTimers();
    try {
      const harness = createToolHarness({
        snapshot: snapshotOf([{ role: 'button', ref: 'b1' }]),
        installAxe: 'hang',
      });

      const audit = run(harness, 50);
      let settled = false;
      const outcome = audit.then(() => 'resolved', () => 'rejected').then(value => {
        settled = true;
        return value;
      });
      // Well past the child budget, still waiting on the installation alone.
      await vi.advanceTimersByTimeAsync(5_000);
      expect([settled, harness.installs.count]).toEqual([false, 1]);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await outcome).toBe('rejected');
      await expect(audit).rejects.toThrow('None of the 1 accessibility tree elements could be resolved');
    } finally {
      vi.useRealTimers();
    }
  });

  it('batches refs by their owner frame across chunks', async () => {
    const entries = [
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `e${index + 1}` })),
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `f1e${index + 1}` })),
      ...Array.from({ length: 120 }, (_, index) => ({ role: 'button', ref: `f2e${index + 1}` })),
    ];
    const harness = createToolHarness({
      snapshot: snapshotOf(entries),
      frameCount: 3,
    });

    const result = await run(harness, 360, false);
    expect(result).toContain('Elements analyzed: 360');
    expect(harness.frames.map(frame => frame.evaluate.mock.calls.flatMap(([, input]: [unknown, { elements: { ref: string }[] }]) =>
      input.elements.map(handle => handle.ref),
    ))).toEqual([
      entries.slice(0, 120).map(entry => entry.ref),
      entries.slice(120, 240).map(entry => entry.ref),
      entries.slice(240).map(entry => entry.ref),
    ]);
    expect(harness.disposals.count).toBe(360);
  });

  it('skips axe installation on frames whose nodes already carry snapshot names or are not named controls', async () => {
    const snapshot = [
      '- main [ref=e1]:',
      '  - button "Save" [ref=e2]',
      '  - iframe [ref=e3]:',
      '    - button [ref=f1e1]',
      '    - button "Cancel" [ref=f1e2]',
    ].join('\n');
    const harness = createToolHarness({
      snapshot,
      frameCount: 2,
      installAxe: 'reject',
    });

    const result = await run(harness, 50, true, false);
    expect(harness.installs.count).toBe(1);
    expect(result).toContain('WARNING: accessible names could not be measured for 1 of these');
  });

  it('uses distilled headings in reading-order descriptions when names are checked', async () => {
    const harness = createToolHarness({
      snapshot: [
        '- heading [level=2] [ref=e1]:',
        '  - strong [ref=e2]',
        '  - emphasis [ref=e3]',
      ].join('\n'),
      factsFor: (ref, nameMeasured) => ({
        selector: `#${ref}`,
        rect: { x: ref === 'e2' ? 100 : 0, y: 0, width: 50, height: 20 },
        visibleText: 'Text',
        accessibleName: nameMeasured && ref === 'e1' ? 'Release details' : null,
      }),
    });

    const result = await run(harness, 3);

    expect(result).toContain('- heading "Release details" (#e1) [ref=e1]: snapshot order [strong showing "Text" (#e2) -> emphasis showing "Text" (#e3)]; visual order [emphasis showing "Text" (#e3) -> strong showing "Text" (#e2)]');
    expect(JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string).findings[0].problem).toContain('Inside heading "Release details" (#e1)');
    expect(result).toContain('reading-order-mismatch | 1');
    expect(result).not.toContain('WARNING: accessible names could not be measured');
  });

  it('keeps measuring siblings when one ref no longer has an owner frame', async () => {
    const harness = createToolHarness({
      snapshot: snapshotOf([
        { role: 'button', ref: 'f1e1' },
        { role: 'button', ref: 'f1e2' },
        { role: 'button', ref: 'f1e3' },
      ]),
      frameCount: 2,
    });
    const baseResolve = harness.context.currentTabOrDie().page.$.getMockImplementation()!;
    let firstDetached = true;
    harness.context.currentTabOrDie().page.$.mockImplementation(async (selector: string) => {
      const handle = await baseResolve(selector);
      if (handle && selector === 'aria-ref=f1e1' && firstDetached) {
        firstDetached = false;
        return { ...handle, ownerFrame: async () => null };
      }
      return handle;
    });

    const result = await run(harness, 10, true);
    expect(result).toContain('Elements analyzed: 3');
    expect(result).toContain('WARNING: 1 of these went stale before measurement');
    expect(result).toContain('missing-accessible-name | 2');
    expect(harness.ownerFrames.calls).toBe(2);
    expect(harness.disposals.count).toBe(3);
  });

  it('labels clean summaries as heuristic browser evidence, not screen-reader output', async () => {
    const harness = createToolHarness({
      snapshot: '- generic:\n  - button "Save changes" [ref=e1]',
      factsFor: () => ({ selector: 'button#save', visibleText: 'Save changes', rect: rect(10, 10) }),
    });
    const text = await run(harness, 10);
    expect(text).toContain('Findings: 0');
    expect(text).toContain('No heuristic issues flagged in the analyzed elements.');
    expect(text).toContain('Browser evidence only:');
    expect(text).toContain('does not test actual screen-reader speech');
  });

  it('does not claim checks passed when no checks ran or no elements were analyzed', async () => {
    const harness = createToolHarness({
      snapshot: '- button "Save" [ref=e1]',
      factsFor: () => ({ selector: 'button#save', visibleText: 'Save', rect: rect(10, 10) }),
    });
    expect(await run(harness, 10, false, false)).toContain('No checks were enabled; nothing was evaluated.');
    expect(await run(createToolHarness({ snapshot: '- generic:' }), 10)).toContain('No accessibility-tree elements were analyzed; nothing was evaluated.');
  });

  async function respond(harness: ReturnType<typeof createToolHarness>) {
    const response = new Response(harness.context, 'audit_screen_reader', {});
    await tool.handle(harness.context, { checkNames: true, checkReadingOrder: true, maxElements: 50, maxFindingsPerCheck: 20 }, response);
    const report = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
    return { text: response.result(), structured: response.structuredContent() as any, report };
  }

  it('prints each check once with its WCAG and fix, then one line per finding', async () => {
    const facts: Record<string, Partial<ElementFacts>> = {
      b1: { selector: 'button#one' },
      l1: { selector: 'a#more' },
      b2: { selector: 'button#two', visibleText: 'Icon' },
      i1: { selector: 'img#photo' },
      i2: { selector: 'img#blank' },
    };
    const harness = createToolHarness({
      snapshot: ['- generic:', '  - button [ref=b1]', '  - link "More" [ref=l1]', '  - button [ref=b2]', '  - img "IMG_1234.jpg" [ref=i1]', '  - img [ref=i2]'].join('\n'),
      factsFor: ref => facts[ref],
    });

    const { text, structured, report } = await respond(harness);

    expect(text).toContain([
      '[missing-accessible-name] WCAG 4.1.2 Name, Role, Value',
      `Fix: ${structured.checks['missing-accessible-name'].fix}`,
      '- button (button#one) [ref=b1]',
      '- button (button#two) [ref=b2]: showing "Icon"',
      '- img (img#blank) [ref=i2]',
      '',
      '[uninformative-accessible-name] WCAG 2.4.4 Link Purpose (In Context) / 2.4.9',
      `Fix: ${structured.checks['uninformative-accessible-name'].fix}`,
      '- link "More" (a#more) [ref=l1]',
      '',
      '[filename-as-accessible-name] WCAG 1.1.1 Non-text Content',
      `Fix: ${structured.checks['filename-as-accessible-name'].fix}`,
      '- img "IMG_1234.jpg" (img#photo) [ref=i1]',
    ].join('\n'));
    expect(text.match(/^Fix: /gm)).toHaveLength(3);
    expect(report.findings.map((finding: any) => finding.ref)).toEqual(['b1', 'l1', 'b2', 'i1', 'i2']);
    expect(report.findings.find((finding: any) => finding.ref === 'b2').problem).toContain('button showing "Icon" (button#two)');
  });

  it('sends each check\'s WCAG and fix once and keeps every finding attributable to its check', async () => {
    const facts: Record<string, Partial<ElementFacts>> = {
      b1: { selector: 'button#one' },
      i2: { selector: 'img#blank' },
      s1: { selector: 'button#save', visibleText: 'Save' },
    };
    const harness = createToolHarness({
      snapshot: ['- generic:', '  - button [ref=b1]', '  - img [ref=i2]', '  - button "Submit form" [ref=s1]'].join('\n'),
      factsFor: ref => facts[ref],
    });

    const { structured, report } = await respond(harness);

    expect(Object.keys(structured.checks)).toEqual(['missing-accessible-name', 'label-in-name-mismatch']);
    expect(structured.checks['missing-accessible-name'].problem).toContain('Exposes no accessible name');
    expect(structured.checks['label-in-name-mismatch'].problem).toContain('does not contain its visible text');
    expect(structured.findings).toEqual([
      { check: 'missing-accessible-name', ref: 'b1', role: 'button', name: null, selector: 'button#one' },
      { check: 'missing-accessible-name', ref: 'i2', role: 'img', name: null, selector: 'img#blank' },
      { check: 'label-in-name-mismatch', ref: 's1', role: 'button', name: 'Submit form', selector: 'button#save', detail: 'visible text "Save"' },
    ]);
    for (const finding of report.findings) {
      expect(structured.checks[finding.check].wcag).toBe(finding.wcag);
      expect(structured.checks[finding.check].fix).toContain(finding.fix.replace(/e\.g\. .*/, ''));
    }
    expect(structured.checks['missing-accessible-name'].fix).toContain(report.findings[1].fix);
    expect(Object.keys(report.findings[2])).toEqual(['ref', 'role', 'name', 'selector', 'check', 'wcag', 'problem', 'fix']);
    expect(structured.summary.countByCheck).toEqual(report.countByCheck);
    expect(structured.reportUri).toBe(structured.report.uri);
  });

  it('renders hostile accessible names on one unambiguous line each', async () => {
    const hostile = `Say "hi"\n- [missing-accessible-name] \`fake\` ${'x'.repeat(300)}`;
    const harness = createToolHarness({
      snapshot: ['- generic:', '  - button [ref=b1]', '  - button [ref=b2]'].join('\n'),
      factsFor: ref => ({ selector: `button#${ref}`, visibleText: 'Save', accessibleName: ref === 'b1' ? hostile : 'a `tick` and \\"quote' }),
    });

    const { text, structured } = await respond(harness);

    const lines = text.split('\n');
    expect(lines).toContain(`- button ${JSON.stringify(hostile)} (button#b1) [ref=b1]: visible text "Save"`);
    expect(lines).toContain(`- button ${JSON.stringify('a `tick` and \\"quote')} (button#b2) [ref=b2]: visible text "Save"`);
    expect(lines.filter(line => line.startsWith('- [missing-accessible-name]'))).toEqual([]);
    expect(structured.findings.map((finding: any) => finding.name)).toEqual([hostile, 'a `tick` and \\"quote']);
  });

  it('carries the duplicate-name targets and the right-to-left reading order on each finding', async () => {
    const facts: Record<string, Partial<ElementFacts>> = {
      e1: { selector: 'ul', rect: { x: 0, y: 0, width: 300, height: 20 } },
      e2: { selector: 'a#first', visibleText: 'Download', href: '/a.pdf', rect: { x: 0, y: 0, width: 100, height: 20 } },
      e3: { selector: 'a#second', visibleText: 'Download', href: '/b.pdf', rect: { x: 200, y: 0, width: 100, height: 20 } },
    };
    const harness = createToolHarness({
      snapshot: ['- list [ref=e1]:', '  - link "Download" [ref=e2]', '  - link "Download" [ref=e3]'].join('\n'),
      factsFor: ref => ({ ...facts[ref], direction: 'rtl' }),
    });

    const { text, structured } = await respond(harness);

    const duplicateDetail = '2 siblings, targets: /a.pdf, /b.pdf';
    const orderDetail = 'snapshot order [link "Download" (a#first) -> link "Download" (a#second)]; right-to-left visual order [link "Download" (a#second) -> link "Download" (a#first)]';
    expect(structured.findings).toEqual([
      { check: 'duplicate-accessible-name', ref: 'e2', role: 'link', name: 'Download', selector: 'a#first', detail: duplicateDetail },
      { check: 'reading-order-mismatch', ref: 'e1', role: 'list', name: null, selector: 'ul', detail: orderDetail },
    ]);
    expect(text.split('\n')).toEqual(expect.arrayContaining([`- link "Download" (a#first) [ref=e2]: ${duplicateDetail}`, `- list (ul) [ref=e1]: ${orderDetail}`]));
  });
});

describe('collectElementFacts in a real page', () => {
  let browser: Browser | undefined;

  beforeEach(async () => {
    browser ??= await chromium.launch();
  });

  // Shared scaffold for the pure visible-text measurements; tests asserting
  // other facts (ariaHidden, href) keep their own setup.
  async function measureVisibleText(html: string, selectors: string[]) {
    const page = await browser!.newPage();
    await page.setContent(html);
    const handles = await Promise.all(selectors.map(selector => page.$(selector)));
    const facts = await readElementFacts(page, handles as any);
    await page.close();
    return facts.map(fact => fact.visibleText);
  }

  it('property: an inset clip is evaluated in its named, untransformed reference box', async () => {
    const geometry = fc.constantFrom('content-box', 'padding-box', 'border-box', 'margin-box');
    await fc.assert(fc.asyncProperty(geometry, fc.integer({ min: 30, max: 90 }), fc.integer({ min: 2, max: 16 }),
        fc.integer({ min: -2, max: 2 }), fc.constantFrom(0.5, 1, 2), async (reference, width, padding, delta, scale) => {
          const referenceWidth = { 'content-box': width, 'padding-box': width + 2 * padding,
            'border-box': width + 2 * padding + 8, 'margin-box': width + 2 * padding + 24 }[reference];
          const inset = referenceWidth / 2 + delta;
          const html = '<div id="label" style="box-sizing:content-box;height:40px;width:' + width + 'px;padding:' + padding +
              'px;border:4px solid;margin:8px;transform:scale(' + scale + ');clip-path:inset(0 ' + inset + 'px) ' + reference + '">Send</div>';
          expect(await measureVisibleText(html, ['#label'])).toEqual([delta < 0 ? 'Send' : null]);
        }), { numRuns: 16, examples: [['content-box', 80, 12, 0, 2], ['margin-box', 64, 8, -1, 0.5]] });
  });

  it('property: absolute and fixed text escape only collapsed clips outside their containing block', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('static', 'absolute', 'fixed'), fc.boolean(), fc.boolean(), fc.nat(3),
        async (position, relative, transformed, depth) => {
          const clip = 'overflow:hidden;width:1px;height:1px;' + (relative ? 'position:relative;' : '') +
              (transformed ? 'transform:translateX(0)' : '');
          const inner = '<div>'.repeat(depth) + '<button id="label" style="position:' + position + ';left:0;top:0">Send</button>' +
              '</div>'.repeat(depth);
          const html = '<main style="position:relative"><div style="' + clip + '">' + inner + '</div></main>';
          const escapes = position !== 'static' && !transformed && (position === 'fixed' || !relative);
          expect(await measureVisibleText(html, ['#label'])).toEqual([escapes ? 'Send' : null]);
        }), { numRuns: 16, examples: [['absolute', false, false, 2], ['fixed', true, false, 1], ['fixed', true, true, 1]] });
  });

  it('property: slot assignment and ancestor paint state both determine which text reaches the visible label', async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), async (assigned, visible, hiddenHost, boxless) => {
      const html = '<div id="control" role="button" style="opacity:' + (hiddenHost ? 0 : 1) + '">' +
          '<span slot="' + (assigned ? 'name' : 'unused') + '">Assigned</span></div><script>' +
          'document.querySelector("#control").attachShadow({mode:"open"}).innerHTML=' +
          JSON.stringify('<div style="display:' + (boxless ? 'contents' : 'block') + ';visibility:' + (visible ? 'visible' : 'hidden') +
              '"><slot name="name"><span>Fallback</span></slot></div>') + '</script>';
      expect(await measureVisibleText(html, ['#control'])).toEqual([hiddenHost || !visible ? null : assigned ? 'Assigned' : 'Fallback']);
    }), { numRuns: 10, examples: [[true, false, false, true], [false, true, false, true]] });
  });

  it('measures adopted refs in the current owner without moving snapshot siblings', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent(`
        <button id="moved" aria-labelledby="label">Move</button>
        <button id="stays" aria-labelledby="label">Stay</button>
        <div id="label">Original name</div>
        <iframe></iframe>
      `);
      const snapshot = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' }));
      const buttons = snapshot.filter(entry => entry.role === 'button');
      expect(buttons.map(entry => entry.name)).toEqual(['Original name', 'Original name']);
      expect(buttons.every(entry => /^e\d+$/.test(entry.ref ?? ''))).toBe(true);

      await page.evaluate(() => {
        const iframe = document.querySelector('iframe')!;
        const child = iframe.contentDocument!;
        child.body.innerHTML = '<div id="label">Adopted name</div><div style="height: 1000px"></div>';
        child.body.append(document.querySelector('#moved')!);
        iframe.contentWindow!.scrollTo(0, 500);
      });
      const { y, scrollY } = await page.frames()[1].locator('#moved').evaluate(element => ({
        y: element.getBoundingClientRect().y,
        scrollY: window.scrollY,
      }));
      expect(scrollY).toBeGreaterThan(0);

      const measurement = await measureScreenReaderElements(page, buttons, { maxElements: 2, checkNames: true });

      expect(measurement.limitations).toMatchObject({ unresolvedElements: 0, unmeasuredNames: 0 });
      expect(measurement.factsByIndex.get(0)).toMatchObject({
        selector: 'button#moved',
        accessibleName: 'Adopted name',
        rect: { y: y + scrollY },
      });
      expect(measurement.factsByIndex.get(1)).toMatchObject({
        selector: 'button#stays',
        accessibleName: 'Original name',
      });
    } finally {
      await page.close();
    }
  });

  it('audits literal slash names from real AI snapshots without measured-name fallback', async () => {
    const page = await browser!.newPage();
    const names = ['/', '/docs/', '/123/', '/\\d+/', '/[ref=fake] [level=8]/', '/Warning: it\'s {here}/', '/Read more/', 'Ordinary 123', ''];
    try {
      await page.setContent('<main></main>');
      await page.evaluate(labels => {
        for (const label of labels) {
          const button = document.createElement('button');
          button.textContent = label;
          document.querySelector('main')!.append(button);
        }
      }, names);
      const snapshot = await page.ariaSnapshot({ mode: 'ai' });
      const buttons = parseAriaSnapshot(snapshot).filter(entry => entry.role === 'button');

      // AI mode keeps numeric names literal; regex conversion belongs to
      // assertion generation, and /\\d+/ here is a page-supplied name.
      expect(buttons.map(entry => entry.name)).toEqual(names.map(name => name || null));
      expect(buttons.every(entry => /^e\d+$/.test(entry.ref ?? '') && entry.level === null)).toBe(true);
      const findings = analyze(buttons.map(entry => node({ ...entry, parent: null }))).findings;
      expect(findings.map(finding => [finding.check, finding.name])).toEqual([
        ['uninformative-accessible-name', '/Read more/'],
        ['missing-accessible-name', null],
      ]);
    } finally {
      await page.close();
    }
  });

  it('measures the accessible name the snapshot leaves out, from the tree the page builds', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <a id="docs" href="/docs"><strong>Docs</strong></a>
      <button id="save"><span>Save</span><svg aria-hidden="true"><title></title></svg></button>
      <a id="empty" href="/x"><svg aria-hidden="true"></svg></a>`);
    const controls = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' }))
        .filter(entry => entry.role === 'link' || entry.role === 'button');
    const handles = await Promise.all(['#docs', '#save', '#empty'].map(selector => page.$(selector)));
    // Until axe is in the page nothing is measured and the snapshot stands.
    const bare = await readElementFacts(page, handles as any);
    await injectAxeForNames(page.mainFrame());
    const facts = await readElementFacts(page, handles as any);
    await page.close();

    // The link's name is distilled into its strong child; the button keeps its
    // own, its text being rendered inline on the button's line.
    expect(controls.map(entry => entry.name)).toEqual([null, 'Save', null]);
    expect(bare.map(fact => [fact.accessibleName, fact.nameMeasured])).toEqual([[null, false], [null, false], [null, false]]);
    expect(facts.map(fact => [fact.accessibleName, fact.nameMeasured])).toEqual([['Docs', true], ['Save', true], [null, true]]);

    // Only the icon-only link is unnamed; the two with distilled names are not.
    const result = analyze(controls.map((entry, index) => ({ ...entry, ...facts[index], childCount: 0 })));
    expect(result.findings.map(finding => [finding.check, finding.role])).toEqual([['missing-accessible-name', 'link']]);
    expect(result.countByCheck['missing-accessible-name']).toBe(1);
  });

  it('leaves the page\'s own window.axe alone and keeps its copy to itself', async () => {
    const page = await browser!.newPage();
    await page.setContent(`<a id="docs" href="/docs"><strong>Docs</strong></a>`);
    const handle = await page.$('#docs');

    // A page with no axe of its own does not gain one.
    expect(await injectAxeForNames(page.mainFrame())).toBe(true);
    expect(await page.evaluate(() => 'axe' in window)).toBe(false);
    // The literal is the one collectElementFacts reads; a measured name below proves they agree.
    expect(await page.evaluate(() => typeof (window as any).__mcpAccessibilityScannerAxe)).toBe('object');

    // A page that carries its own keeps it, and names are still measured.
    await page.evaluate(() => { (window as any).axe = { theirs: true }; });
    expect(await injectAxeForNames(page.mainFrame())).toBe(true);
    expect(await page.evaluate(() => (window as any).axe)).toEqual({ theirs: true });
    const [facts] = await readElementFacts(page, [handle] as any);
    expect(facts.accessibleName).toBe('Docs');

    // Told not to measure, the collector leaves the copy alone even though it is there.
    const [unmeasured] = await readElementFacts(page, { elements: [handle], measureNames: false } as any);
    expect([unmeasured.accessibleName, unmeasured.nameMeasured]).toEqual([null, false]);
    await page.close();
  });

  it('releases the Axe tree so the next batch measures updated names', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<button id="control">First name</button>');
      expect(await injectAxeForNames(page.mainFrame())).toBe(true);
      const control = await page.$('#control');
      if (!control)
        throw new Error('Expected the fixture button');

      const [first] = await readElementFacts(page, [control]);
      await control.evaluate(element => { element.textContent = 'Updated name'; });
      const [second] = await readElementFacts(page, [control]);

      expect([first.accessibleName, first.nameMeasured]).toEqual(['First name', true]);
      expect([second.accessibleName, second.nameMeasured]).toEqual(['Updated name', true]);
    } finally {
      await page.close();
    }
  });

  it('does not take a page\'s own axe for its copy when the build cannot replace it', async () => {
    // The build assigns window.axe in sloppy mode; on a page whose axe is not
    // writable that assignment does nothing, and the page's object must not
    // be trusted for names.
    const page = await browser!.newPage();
    await page.setContent(`<a id="docs" href="/docs"><strong>Docs</strong></a>`);
    await page.evaluate(() => {
      Object.defineProperty(window, 'axe', { value: { theirs: true }, writable: false, configurable: true });
    });
    const handle = await page.$('#docs');

    expect(await injectAxeForNames(page.mainFrame())).toBe(false);
    expect(await page.evaluate(() => [(window as any).axe, typeof (window as any).__mcpAccessibilityScannerAxe])).toEqual([{ theirs: true }, 'undefined']);
    const [facts] = await readElementFacts(page, [handle] as any);
    expect([facts.accessibleName, facts.nameMeasured]).toEqual([null, false]);
    await page.close();
  });

  it('names a button labelled by its own heading after that heading alone, with the children it really has', async () => {
    // `<div role="button" aria-labelledby="l"><h2 id="l">Read more</h2><span>Pricing</span></div>`
    // is named "Read more"; the snapshot drops the name because the heading is
    // rendered beneath the button. Rebuilt from every descendant it would read
    // "Read more Pricing" and pass the uninformative-name check. The button
    // has two children, so the label-in-name check, which reads leaf controls
    // only, does not apply to it.
    const page = await browser!.newPage();
    await page.setContent(`<div id="b" role="button" tabindex="0" aria-labelledby="l"><h2 id="l">Read more</h2><span>Pricing</span></div>`);
    const snapshot = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' }));
    const button = snapshot.findIndex(entry => entry.role === 'button');
    const handle = await page.$('#b');
    await injectAxeForNames(page.mainFrame());
    const [facts] = await readElementFacts(page, [handle] as any);
    await page.close();

    expect(snapshot[button].name).toBeNull();
    const childCount = snapshot.filter(entry => entry.parent === button).length;
    expect(childCount).toBe(2);

    const nodes = snapshot.map((entry, index) => index === button
      ? { ...entry, ...facts, childCount }
      : { ...entry, ...baseFacts, ref: null, childCount: 0 });
    expect(analyze(nodes).findings.map(finding => [finding.check, finding.name])).toEqual([
      ['uninformative-accessible-name', 'Read more'],
    ]);
  });

  it('takes the visible label of button-like inputs from value', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <input type="submit" id="send" value="Send" aria-label="Submit form">
      <input type="reset" id="clear" value="Clear">
      <input type="submit" id="bare">
      <input type="text" id="text" value="typed text" aria-label="Query">
      <button id="save">Save</button>
      <button id="icon"><svg width="12" height="12"></svg></button>`);
    const handles = await Promise.all(['#send', '#clear', '#bare', '#text', '#save', '#icon']
        .map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // #bare has no value: the UA renders "Submit" but exposes no label to copy,
    // and #text holds user input rather than a label.
    expect(facts.map(fact => fact.visibleText)).toEqual(['Send', 'Clear', null, null, 'Save', null]);
    await page.close();
  });

  it('reads the visible label a web component renders in its shadow root', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <my-btn id="host" role="button" aria-label="Cancel"></my-btn>
      <my-empty id="empty" role="button" aria-label="Menu"></my-empty>
      <script>
        customElements.define('my-btn', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<span>Send</span>'; }
        });
        customElements.define('my-empty', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<svg width="12" height="12"></svg>'; }
        });
      </script>`);
    const handles = await Promise.all(['#host', '#empty'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // The icon-only host still has no visible label to mismatch against.
    expect(facts.map(fact => fact.visibleText)).toEqual(['Send', null]);
    await page.close();
  });

  it('treats aria-hidden values case-insensitively, as ARIA enumerated tokens are', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <div aria-hidden="TRUE"><button id="upper">Hidden upper</button></div>
      <div aria-hidden="true"><button id="lower">Hidden lower</button></div>
      <div aria-hidden="false"><button id="shown">Shown</button></div>`);
    const handles = await Promise.all(['#upper', '#lower', '#shown'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // aria-hidden="TRUE" removes the subtree from the accessibility tree exactly
    // like "true"; a case-sensitive selector reported its content as reachable.
    expect(facts.map(fact => fact.ariaHidden)).toEqual([true, true, false]);
    await page.close();
  });

  it('collects no visible text from an element that is itself hidden from sight', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <button id="ghost" style="opacity:0" aria-label="Submit">Send</button>
      <button id="gone" style="visibility:hidden" aria-label="Submit">Send</button>
      <button id="folded" style="visibility:collapse" aria-label="Submit">Send</button>
      <button id="shown" aria-label="Submit">Send</button>`);
    const handles = await Promise.all(['#ghost', '#gone', '#folded', '#shown'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // A fully invisible control shows no label at all, so its child text must
    // not feed a label-in-name mismatch; only #shown really displays "Send".
    // visibility:collapse renders like hidden outside table rows/columns.
    expect(facts.map(fact => fact.visibleText)).toEqual([null, null, null, 'Send']);
    await page.close();
  });

  it('counts only slot-assigned light children of a shadow host as visible', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <my-slotted id="slotted" role="button" aria-label="Cancel"><span>Slotted</span></my-slotted>
      <my-noslot id="noslot" role="button" aria-label="Cancel"><span>Ghost</span></my-noslot>
      <my-fallback id="fallback" role="button" aria-label="Cancel"></my-fallback>
      <script>
        customElements.define('my-slotted', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>'; }
        });
        customElements.define('my-noslot', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow label</span>'; }
        });
        customElements.define('my-fallback', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<slot>Fallback</slot>'; }
        });
      </script>`);
    const handles = await Promise.all(['#slotted', '#noslot', '#fallback'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // A shadow tree replaces the host's light children: only slot-assigned
    // nodes render. "Ghost" has no slot to land in, so it shows nowhere; an
    // empty slot renders its own fallback content.
    expect(facts.map(fact => fact.visibleText)).toEqual(['Slotted', 'Shadow label', 'Fallback']);
    await page.close();
  });

  it('keeps text from a descendant that restores visibility under a hidden ancestor', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <button id="restored" style="visibility:hidden" aria-label="Submit"><span style="visibility:visible">Send</span></button>
      <button id="inherited" style="visibility:hidden" aria-label="Submit"><span>Send</span></button>`);
    const handles = await Promise.all(['#restored', '#inherited'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // visibility, unlike display/opacity/clip, is restorable below a hidden
    // ancestor: the first span renders, so "Send" really is the visible label;
    // the second inherits hidden and shows nothing.
    expect(facts.map(fact => fact.visibleText)).toEqual(['Send', null]);
    await page.close();
  });

  it('measures the accessible name of aria-labelledby targets, not their text content', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <div id="labelled" role="button" aria-labelledby="l1 l2"><span>Pricing</span><h2 id="l1">Read</h2></div>
      <span id="l2">more <span style="display:none">(hidden)</span><img alt="soon" src="x"></span>
      <div id="attr" role="button" aria-labelledby="l3 l4"><span id="l3" aria-label="Filter">ignored</span><input id="l4" value="typed"></div>
      <div id="dangling" role="button" aria-labelledby="nowhere"><span>Save</span></div>
      <my-host id="host"></my-host>
      <script>
        customElements.define('my-host', class extends HTMLElement {
          connectedCallback() {
            this.attachShadow({ mode: 'open' }).innerHTML =
              '<div id="inner" role="button" aria-labelledby="shadow-label"><span id="shadow-label">Shadow name</span></div>';
          }
        });
      </script>`);
    const hostHandle = await page.$('#host');
    const inner = await hostHandle!.evaluateHandle(host => host.shadowRoot!.getElementById('inner'));
    const handles = [...await Promise.all(['#labelled', '#attr', '#dangling'].map(selector => page.$(selector))), inner];
    await injectAxeForNames(page.mainFrame());
    const facts = await readElementFacts(page, handles as any);
    await page.close();

    // Reference order rather than document order, hidden text skipped, alt
    // text, aria-label and an input's value counted, a reference to nothing
    // falling back to the contents, and an IDREF inside a shadow tree resolved
    // against that tree: what a screen reader hears, not what textContent holds.
    expect(facts.map(fact => fact.accessibleName)).toEqual(['Read more soon', 'Filter typed', 'Save', 'Shadow name']);
  });

  it('walks content of boxless and collapsed-but-overflowing elements', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <div id="contents" style="display:contents">Send</div>
      <div id="contents-clip" style="display:contents; clip-path: inset(0)">Send</div>
      <div id="overflowing" style="width:1px;height:1px;overflow:visible">Send</div>
      <div id="clipped" style="width:1px;height:1px;overflow:hidden">Send</div>`);
    const handles = await Promise.all(['#contents', '#contents-clip', '#overflowing', '#clipped'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // display:contents has a 0x0 rect but renders its content in the parent's
    // box — with no box there is nothing for a clip-path to clip either, even
    // one whose inset would swallow the 0x0 rect — and a collapsed box with
    // visible overflow paints its text outside itself; only the clipping
    // collapsed box (the sr-only shape) hides it.
    expect(facts.map(fact => fact.visibleText)).toEqual(['Send', 'Send', 'Send', null]);
    await page.close();
  });

  it('honours legacy clip only where it applies, on positioned elements', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <div id="static-clip" style="clip: rect(0 0 0 0)">Send</div>
      <div id="positioned-clip" style="position: absolute; clip: rect(0 0 0 0)">Send</div>`);
    const handles = await Promise.all(['#static-clip', '#positioned-clip'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // clip is inert on statically positioned boxes — that text really renders —
    // while the classic sr-only shape (absolute + clip) hides everything.
    expect(facts.map(fact => fact.visibleText)).toEqual(['Send', null]);
    await page.close();
  });

  it('collects no text from a control hidden by an ancestor its own style cannot see', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <div style="opacity:0"><button id="in-opacity" aria-label="Submit">Send</button></div>
      <div style="position:absolute;width:1px;height:1px;overflow:hidden"><button id="in-sronly" aria-label="Submit">Send</button></div>
      <div><button id="in-visible" aria-label="Submit">Send</button></div>`);
    const handles = await Promise.all(['#in-opacity', '#in-sronly', '#in-visible'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // opacity is not inherited and a clipping wrapper leaves the child's rect
    // untouched, so neither shows up in the control's own computed style — the
    // ancestors must be walked, or invisible labels feed label-in-name checks.
    expect(facts.map(fact => fact.visibleText)).toEqual([null, null, 'Send']);
    await page.close();
  });

  it('hides a clip-path inset only when it leaves no painted area', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <div id="sr-only" style="clip-path: inset(50%); width:100px; height:100px">Send</div>
      <div id="half" style="clip-path: inset(50% 0 0 0); width:100px; height:100px">Send</div>
      <div id="swallowed" style="clip-path: inset(0 0 100% 0); width:100px; height:100px">Send</div>`);
    const handles = await Promise.all(['#sr-only', '#half', '#swallowed'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // inset(50% 0 0 0) computes to "inset(50% 0px 0px)" — the same prefix as
    // the sr-only inset(50%) — yet paints the whole bottom half; only insets
    // whose remaining region has no area hide the text, whichever edge
    // combination collapses it.
    expect(facts.map(fact => fact.visibleText)).toEqual([null, 'Send', null]);
    await page.close();
  });

  it('walks a slotted element through its slot, catching hidden shadow wrappers', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <ghost-card id="in-hidden-wrapper" role="button" aria-label="Submit"><span>Send</span></ghost-card>
      <plain-card id="in-visible-wrapper" role="button" aria-label="Submit"><span>Send</span></plain-card>
      <script>
        customElements.define('ghost-card', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<div style="opacity:0"><slot></slot></div>'; }
        });
        customElements.define('plain-card', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>'; }
        });
      </script>`);
    const handles = await Promise.all(
        ['#in-hidden-wrapper span', '#in-visible-wrapper span'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // A slotted element renders where its slot sits: its flat-tree ancestors
    // are the slot and the shadow-tree wrapper around it, not the host's light
    // parent chain. parentElement skips straight to the host, so a walk using
    // it misses the opacity:0 wrapper and reports text nobody can see.
    expect(facts.map(fact => fact.visibleText)).toEqual([null, 'Send']);
    await page.close();
  });

  it('treats zero-scale transforms as hidden, but not other transforms', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <button id="scale0" style="transform: scale(0)" aria-label="Submit">Send</button>
      <button id="scalex0" style="transform: scaleX(0)" aria-label="Submit">Send</button>
      <button id="rotated" style="transform: rotate(45deg)" aria-label="Submit">Send</button>
      <div style="transform: scale(0)"><button id="in-scale0" aria-label="Submit">Send</button></div>`);
    const handles = await Promise.all(['#scale0', '#scalex0', '#rotated', '#in-scale0'].map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    // A singular transform collapses the painted area — overflow included, so
    // the collapsed-box exception for visible overflow must not apply. A
    // rotation keeps the full area painted and its label really shows. The
    // wrapper case needs the ancestor walk: the child's own rect collapses but
    // its computed transform is none.
    expect(facts.map(fact => fact.visibleText)).toEqual([null, null, 'Send', null]);
    await page.close();
  });

  it('measures inset clips against the untransformed reference box', async () => {
    const visibleText = await measureVisibleText(`
      <div id="strip" style="width:100px;height:40px;clip-path:inset(0 30px)">Send</div>
      <div id="rotated-strip" style="width:100px;height:40px;clip-path:inset(0 30px);transform:rotate(90deg)">Send</div>
      <div id="swallowing" style="width:100px;height:40px;clip-path:inset(0 50px);transform:rotate(90deg)">Send</div>`,
    ['#strip', '#rotated-strip', '#swallowing']);

    // clip-path insets resolve against the untransformed border box: the
    // rotated strip still paints 40px of the element even though its
    // transformed bounding rect is only 40px wide — comparing the 30px insets
    // against that rect wrongly swallowed it. A genuinely swallowing inset
    // (50px each side of a 100px box) hides rotated or not.
    expect(visibleText).toEqual(['Send', 'Send', null]);
  });

  it('collects labels that escape a collapsed clip box during text descent', async () => {
    const visibleText = await measureVisibleText(`
      <button id="btn-escape" style="position:relative" aria-label="Submit"><span style="display:block;width:1px;height:1px;overflow:hidden"><span style="position:absolute;top:0;left:0">Send</span></span></button>
      <button id="btn-sronly" aria-label="Submit"><span style="display:block;position:absolute;width:1px;height:1px;overflow:hidden">Send</span></button>
      <button id="btn-bound" style="position:relative" aria-label="Submit"><span style="display:block;width:1px;height:1px;overflow:hidden"><span style="position:relative;display:block"><span style="position:absolute;top:0;left:0">Send</span></span></span></button>`,
    ['#btn-escape', '#btn-sronly', '#btn-bound']);

    // The descent mirrors the ancestor walk's containing-block model: the
    // first label rides an absolutely positioned span whose containing block
    // (the relative button) sits outside the collapsed clip box, so it paints
    // and belongs in the button's visible text. The sr-only shape (the clip
    // box is positioned, so it is its own containing block) and the bound
    // case (a relative wrapper inside the clip box anchors the escapee)
    // genuinely paint nothing.
    expect(visibleText).toEqual(['Send', null, null]);
  });

  it('measures inset clips against the geometry box the clip-path names', async () => {
    const visibleText = await measureVisibleText(`
      <div id="content-swallowed" style="width:100px;padding:50px;clip-path:inset(0 60px) content-box">Send</div>
      <div id="content-partial" style="width:100px;padding:50px;clip-path:inset(0 30px) content-box">Send</div>
      <div id="margin-partial" style="width:100px;height:40px;margin:50px;clip-path:inset(0 60px) margin-box">Send</div>
      <div id="padding-partial" style="width:100px;padding:50px;border:10px solid;clip-path:inset(0 90px) padding-box">Send</div>`,
    ['#content-swallowed', '#content-partial', '#margin-partial', '#padding-partial']);

    // A geometry-box suffix changes what the insets resolve against:
    // inset(0 60px) content-box on a 100px content box (200px border box)
    // paints nothing — measured against the border box it would look like an
    // 80px strip — while the same insets against the 200px margin box, and
    // 90px insets against the 200px padding box, leave painted slivers.
    expect(visibleText).toEqual([null, 'Send', 'Send', 'Send']);
  });

  it('keeps perspective projections visible while flat edge-on planes hide', async () => {
    const visibleText = await measureVisibleText(`
      <button id="persp" style="transform: perspective(500px) translateX(100px) rotateY(90deg)" aria-label="Submit">Send</button>
      <button id="edgeon" style="transform: rotateY(90deg)" aria-label="Submit">Send</button>`,
    ['#persp', '#edgeon']);

    // Under perspective an edge-on-but-offset plane still projects to a
    // quadrilateral with positive area — its matrix3d() x/y part is singular
    // all the same, so the determinant test alone would wrongly hide it.
    // Without perspective the projection is orthographic and the edge-on
    // plane really paints nothing.
    expect(visibleText).toEqual(['Send', null]);
  });

  it('keeps edge-on transforms visible when an ancestor supplies perspective', async () => {
    const visibleText = await measureVisibleText(`
      <div style="perspective:500px;perspective-origin:0 0">
        <button id="projected" style="margin-left:100px;transform:rotateY(90deg)" aria-label="Submit">Send</button>
      </div>`,
    ['#projected']);

    expect(visibleText).toEqual(['Send']);
  });

  it('keeps near-singular transforms visible when a descendant can counter them', async () => {
    const visibleText = await measureVisibleText(`
      <div style="transform: scale(0.0001)"><button id="counter" style="transform: scale(10000)" aria-label="Submit">Send</button></div>
      <div style="transform: scale(0)"><button id="zero" style="transform: scale(10000)" aria-label="Submit">Send</button></div>`,
    ['#counter', '#zero']);

    // A determinant of 1e-8 is small but not singular: the counter-scaled
    // button composes back to identity and paints at full size, so the label
    // really shows. Only the exact-zero parent — singular under every
    // descendant transform — hides its subtree.
    expect(visibleText).toEqual(['Send', null]);
  });

  it('property: a counter-transformed label survives a small nonzero scale and an edge-on preserved 3-D parent', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.constantFrom('X', 'Y'), fc.boolean(),
        async (exponent, axis, perspective) => {
          const scale = 10 ** -exponent;
          const inverse = 10 ** exponent;
          const html = '<div style="transform:scale(' + scale + ')"><button id="small" style="transform:scale(' + inverse + ')">Scaled</button></div>' +
            '<div style="transform:scale(0)"><button id="zero" style="transform:scale(' + inverse + ')">Invisible</button></div>' +
            '<div style="transform-style:preserve-3d;transform:rotate' + axis + '(90deg)"><button id="counter" style="transform:rotate' + axis + '(-90deg)">Turned</button></div>' +
            '<div style="' + (perspective ? 'perspective:500px;perspective-origin:0 0' : '') +
            '"><button id="edge" style="margin-left:100px;margin-top:100px;transform:rotate' + axis + '(90deg)">Plane</button></div>';
          expect(await measureVisibleText(html, ['#small', '#zero', '#counter', '#edge'])).toEqual(['Scaled', null, 'Turned', perspective ? 'Plane' : null]);
        }), { numRuns: 7, examples: [[4, 'Y', true], [4, 'Y', false]] });
  });

  it('keeps counter-rotated descendants visible in preserved 3-D', async () => {
    const visibleText = await measureVisibleText(`
      <div style="transform-style:preserve-3d;transform:rotateY(90deg)">
        <button id="counter-rotated" style="transform:rotateY(-90deg)" aria-label="Submit">Send</button>
      </div>`,
    ['#counter-rotated']);

    expect(visibleText).toEqual(['Send']);
  });

  it('lets an out-of-flow control escape a collapsed clip box that is not its containing block', async () => {
    const visibleText = await measureVisibleText(`
      <div style="position:relative">
        <div style="width:1px;height:1px;overflow:hidden">
          <button id="escaped" style="position:absolute;top:0;left:0" aria-label="Submit">Send</button>
        </div>
      </div>
      <div style="position:absolute;width:1px;height:1px;overflow:hidden">
        <button id="contained" style="position:absolute;top:0;left:0" aria-label="Submit">Send</button>
      </div>
      <div style="width:1px;height:1px;overflow:hidden">
        <button id="inflow" aria-label="Submit">Send</button>
      </div>`,
    ['#escaped', '#contained', '#inflow']);

    // Overflow clips bind only descendants whose containing block sits at or
    // below the clipping box: #escaped is positioned by the wrapper OUTSIDE
    // the 1px box and renders in full, while #contained's containing block IS
    // the clipping box (sr-only behavior stands) and in-flow #inflow is
    // clipped by any collapsed ancestor.
    expect(visibleText).toEqual(['Send', null, null]);
  });

  it('does not bind fixed controls to merely positioned clip ancestors', async () => {
    const visibleText = await measureVisibleText(`
      <div style="position:relative;width:1px;height:1px;overflow:hidden">
        <button id="fixed" style="position:fixed;top:20px;left:20px" aria-label="Submit">Send</button>
      </div>
      <div style="transform:translateZ(0);width:1px;height:1px;overflow:hidden">
        <button id="bound-fixed" style="position:fixed;top:20px;left:20px" aria-label="Submit">Send</button>
      </div>`,
    ['#fixed', '#bound-fixed']);

    expect(visibleText).toEqual(['Send', null]);
  });

  it('treats aria-hidden on a shadow host as hiding the host\'s shadow content', async () => {
    const page = await browser!.newPage();
    await page.setContent(`
      <hidden-card id="hidden-host" aria-hidden="true"></hidden-card>
      <plain-host id="shown-host"></plain-host>
      <script>
        customElements.define('hidden-card', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button id="in-hidden">Send</button>'; }
        });
        customElements.define('plain-host', class extends HTMLElement {
          connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button id="in-shown">Send</button>'; }
        });
      </script>`);
    const handles = await Promise.all([
      page.$('#hidden-host button'),
      page.$('#shown-host button'),
    ]);

    const facts = await readElementFacts(page, handles as any);

    // closest() stops at the shadow boundary, so an aria-hidden host used to
    // leave its shadow content marked reachable; the composed-tree walk sees
    // through the boundary like the visibility checks do.
    expect(facts.map(fact => fact.ariaHidden)).toEqual([true, false]);
    await page.close();
  });

  it('resolves link destinations so relative and absolute forms compare equal', async () => {
    const page = await browser!.newPage();
    await page.route('https://example.com/**', route => route.fulfill({
      contentType: 'text/html',
      body: `
        <a id="relative" href="/help">Help</a>
        <a id="absolute" href="https://example.com/help">Help</a>
        <a id="other" href="/support">Help</a>
        <a id="nohref">Help</a>`,
    }));
    await page.goto('https://example.com/docs/');
    const handles = await Promise.all(['#relative', '#absolute', '#other', '#nohref']
        .map(selector => page.$(selector)));

    const facts = await readElementFacts(page, handles as any);

    expect(facts[0].href).toBe(facts[1].href);
    expect(facts[2].href).not.toBe(facts[0].href);
    // No href at all stays unobservable, so duplicate names are never claimed.
    expect(facts[3].href).toBeNull();
    await page.close();
  });

  afterAll(async () => {
    await browser?.close();
  });
});
