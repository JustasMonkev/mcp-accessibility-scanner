import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  analyzeScreenReader,
  parseAriaSnapshot,
  type Rect,
  type ScreenReaderCheck,
  type ScreenReaderNode,
} from '@/tools/audits/auditScreenReader';
import { analyze, node, rect } from '@tests/tools/audits/screenReader/auditScreenReaderHarness';

function checks(nodes: ScreenReaderNode[]): ScreenReaderCheck[] {
  return analyze(nodes).findings.map(finding => finding.check);
}

function makeRng(initialSeed: number) {
  let seed = initialSeed;
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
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

  it('judges a restored name like any other and leaves a control the page names nothing unnamed', () => {
    const findings = analyze([
      node({ role: 'link', ref: 'e1', href: '/a', accessibleName: 'Read more' }),
      node({ role: 'strong', ref: 'e2', parent: 0 }),
      node({ role: 'button', ref: 'e3' }),
      node({ role: 'generic', ref: 'e4', parent: 2, ariaHidden: true }),
      node({ role: 'img', ref: 'e5', accessibleName: 'photo.jpg' }),
    ]).findings;

    expect(findings.map(finding => [finding.check, finding.ref, finding.name])).toEqual([
      ['uninformative-accessible-name', 'e1', 'Read more'],
      ['missing-accessible-name', 'e3', null],
      ['filename-as-accessible-name', 'e5', 'photo.jpg'],
    ]);
  });

  it.each<[string, ScreenReaderNode[], ScreenReaderCheck[]]>([
    ['unnamed textbox', [node({ role: 'textbox', ref: 'e1' })], ['missing-accessible-name']],
    ['unnamed img', [node({ role: 'img', ref: 'e1' })], ['missing-accessible-name']],
    ['unnamed exposed option', [node({ role: 'option', ref: 'e1' })], ['missing-accessible-name']],
    ['named exposed option', [node({ role: 'option', ref: 'e1', name: 'Apples', visibleText: 'Apples' })], []],
    ['aria-hidden elements', [
      node({ role: 'img', ref: 'e1', ariaHidden: true }),
      node({ role: 'button', ref: 'e2', ariaHidden: true, visibleText: 'Decorative' }),
      node({ role: 'link', ref: 'e3', ariaHidden: true, name: 'Read more', href: '/a' }),
    ], []],
    ['aria-hidden inherited across iframe', [
      node({ role: 'iframe', ref: 'e1', tagName: 'iframe', ariaHidden: true }),
      node({ role: 'generic', ref: 'f1e1', parent: 0 }),
      node({ role: 'button', ref: 'f1e2', parent: 1 }),
    ], []],
    ['visible iframe descendant without name', [
      node({ role: 'iframe', ref: 'e1', tagName: 'iframe', ariaHidden: false }),
      node({ role: 'generic', ref: 'f1e1', parent: 0 }),
      node({ role: 'button', ref: 'f1e2', parent: 1 }),
    ], ['missing-accessible-name']],
    ['distilled snapshot name restored from accessibleName', [
      node({ role: 'link', ref: 'e1', href: '/docs', accessibleName: 'Docs' }),
      node({ role: 'strong', ref: 'e2', parent: 0 }),
      node({ role: 'button', ref: 'e3', accessibleName: 'Save' }),
      node({ role: 'listbox', ref: 'e4', accessibleName: 'Colors' }),
      node({ role: 'heading', ref: 'e5', parent: 3, name: 'Colors', level: 3 }),
    ], []],
    ['snapshot name takes precedence over measured name', [
      node({ role: 'link', ref: 'e1', href: '/pricing', name: 'Pricing details', accessibleName: 'click here' }),
    ], []],
    ['containers, text nodes, named controls and ref-less controls', [
      node({ role: 'generic', ref: 'e1' }),
      node({ role: 'paragraph', ref: 'e2', visibleText: 'Some prose' }),
      node({ role: 'button', ref: 'e3', name: 'Save', visibleText: 'Save' }),
      node({ role: 'button', ref: null, name: null }),
    ], []],
    ['uninformative link "Read more"', [node({ role: 'link', ref: 'e1', name: 'Read more', visibleText: 'Read more', href: '/a' })], ['uninformative-accessible-name']],
    ['specific link "Read more about pricing"', [node({ role: 'link', ref: 'e1', name: 'Read more about pricing', visibleText: 'Read more about pricing', href: '/a' })], []],
    ['uninformative link "Click here!"', [node({ role: 'link', ref: 'e1', name: 'Click here!', visibleText: 'Click here!', href: '/a' })], ['uninformative-accessible-name']],
    ['filename alt text IMG_1234.jpg', [node({ role: 'img', ref: 'e1', name: 'IMG_1234.jpg' })], ['filename-as-accessible-name']],
    ['camera filename alt text DSC00123', [node({ role: 'img', ref: 'e1', name: 'DSC00123' })], ['filename-as-accessible-name']],
    ['descriptive photo alt text', [node({ role: 'img', ref: 'e1', name: 'Photo of the 2024 team offsite' })], []],
    ['link or button named after a file is not bad alt text', [
      node({ role: 'link', ref: 'e1', name: 'logo.png', visibleText: 'logo.png', href: '/logo.png' }),
      node({ role: 'button', ref: 'e2', name: 'IMG_1234.jpg', visibleText: 'IMG_1234.jpg' }),
    ], []],
    ['label-in-name mismatch', [node({ role: 'button', ref: 'e1', name: 'Submit form', visibleText: 'Send' })], ['label-in-name-mismatch']],
    ['label-in-name substring match', [node({ role: 'button', ref: 'e1', name: 'Search products', visibleText: 'Search' })], []],
    ['label-in-name ignores case and punctuation', [node({ role: 'button', ref: 'e1', name: 'save changes', visibleText: 'SAVE CHANGES!' })], []],
    ['container text and icon-only controls are not label mismatches', [
      node({ role: 'link', ref: 'e1', name: 'Product card', visibleText: 'Nice hat 19.99 Add to cart', childCount: 3 }),
      node({ role: 'button', ref: 'e2', name: 'Close dialog', visibleText: '×' }),
    ], []],
    ['canonically equivalent Café / Cafe\\u0301', [
      node({ role: 'button', ref: 'e1', name: 'Café', visibleText: 'Cafe\u0301' }),
      node({ role: 'button', ref: 'e2', name: 'Cafe\u0301', visibleText: 'Café' }),
    ], []],
    ['canonically equivalent sibling links with different hrefs', [
      node({ ref: 'parent', childCount: 2 }),
      node({ role: 'link', ref: 'e1', parent: 0, name: 'Café', href: '/a' }),
      node({ role: 'link', ref: 'e2', parent: 0, name: 'Cafe\u0301', href: '/b' }),
    ], ['duplicate-accessible-name']],
    ['sibling links with same name and different hrefs', [
      node({ role: 'list', ref: 'e1' }),
      node({ role: 'link', ref: 'e2', parent: 0, name: 'Download', visibleText: 'Download', href: '/a.pdf' }),
      node({ role: 'link', ref: 'e3', parent: 0, name: 'Download', visibleText: 'Download', href: '/b.pdf' }),
    ], ['duplicate-accessible-name']],
    ['sibling links with same name and same href', [
      node({ role: 'list', ref: 'e1' }),
      node({ role: 'link', ref: 'e2', parent: 0, name: 'Home', visibleText: 'Home', href: '/' }),
      node({ role: 'link', ref: 'e3', parent: 0, name: 'Home', visibleText: 'Home', href: '/' }),
    ], []],
    ['same name in different containers', [
      node({ role: 'listitem', ref: 'e1' }),
      node({ role: 'listitem', ref: 'e2' }),
      node({ role: 'button', ref: 'e3', parent: 0, name: 'Edit', visibleText: 'Edit' }),
      node({ role: 'button', ref: 'e4', parent: 1, name: 'Edit', visibleText: 'Edit' }),
    ], []],
    ['unobservable destinations (buttons or missing href)', [
      node({ role: 'form', ref: 'e1' }),
      node({ role: 'button', ref: 'e2', parent: 0, name: 'Save', visibleText: 'Save' }),
      node({ role: 'button', ref: 'e3', parent: 0, name: 'Save', visibleText: 'Save' }),
      node({ role: 'list', ref: 'e4' }),
      node({ role: 'link', ref: 'e5', parent: 3, name: 'Download', visibleText: 'Download', href: '/a.pdf' }),
      node({ role: 'link', ref: 'e6', parent: 3, name: 'Download', visibleText: 'Download' }),
    ], []],
  ])('checks accessible names: %s', (_label, nodes, expected) => {
    expect(checks(nodes)).toEqual(expected);
  });
});

describe('analyzeScreenReader reading order', () => {
  function block(ref: string, text: string, x: number, y: number, overrides: Partial<ScreenReaderNode> = {}) {
    return node({ role: 'paragraph', ref, parent: 0, name: null, visibleText: text, rect: rect(x, y), ...overrides });
  }

  function orientedRow(boxes: Rect[], layout: 'ltr' | 'rtl' | 'vertical') {
    const direction = layout === 'rtl' ? 'rtl' : 'ltr';
    return [node({ direction }), ...boxes.map((box, index) =>
      block(`e${index + 2}`, `Paragraph ${index}`, 0, 0, {
        direction,
        rect: layout === 'rtl' ? rect(500 - box.x - box.width, box.y, box.width, box.height)
          : layout === 'vertical' ? rect(box.y, box.x, box.height, box.width) : box,
      }))];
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

  it('flags a single row whose visual order is reversed with actionable problem and fix text', () => {
    const result = analyze([
      node({ role: 'generic', ref: 'e1', selector: 'div.toolbar', visibleText: 'First in DOM Second in DOM' }),
      block('e2', 'First in DOM', 200, 10, { role: 'button', name: 'First in DOM' }),
      block('e3', 'Second in DOM', 50, 10, { role: 'button', name: 'Second in DOM' }),
    ]);
    expect(result.findings.map(finding => finding.check)).toEqual(['reading-order-mismatch']);
    expect(result.findings[0].problem).toContain('First in DOM');
    expect(result.findings[0].fix).toContain('Verify the intended sequence with assistive technology');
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

  it.each<[string, ScreenReaderNode[], ScreenReaderCheck[]]>([
    ['reversed column', [node({ role: 'generic', ref: 'e1' }), block('e2', 'Lower', 10, 200), block('e3', 'Upper', 10, 10)], ['reading-order-mismatch']],
    ['matching LTR row', [node({ role: 'generic', ref: 'e1' }), block('e2', 'Back', 10, 10, { role: 'button', name: 'Back' }), block('e3', 'Next', 200, 10, { role: 'button', name: 'Next' })], []],
    ['matching column', [node({ role: 'generic', ref: 'e1' }), block('e2', 'Top', 10, 10), block('e3', 'Bottom', 10, 200)], []],
    ['matching RTL row', [
      node({ role: 'generic', ref: 'e1', direction: 'rtl' }),
      block('e2', 'الأول', 300, 10, { role: 'link', name: 'الأول', href: '/1', direction: 'rtl' }),
      block('e3', 'الثاني', 150, 10, { role: 'link', name: 'الثاني', href: '/2', direction: 'rtl' }),
    ], []],
    ['reversed RTL row', [
      node({ role: 'generic', ref: 'e1', direction: 'rtl' }),
      block('e2', 'الأول', 150, 10, { role: 'link', name: 'الأول', href: '/1', direction: 'rtl' }),
      block('e3', 'الثاني', 300, 10, { role: 'link', name: 'الثاني', href: '/2', direction: 'rtl' }),
    ], ['reading-order-mismatch']],
    ['two-dimensional multi-column grid', [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Col 1 top', 10, 100), block('e3', 'Col 1 bottom', 10, 140),
      block('e4', 'Col 2 top', 200, 100), block('e5', 'Col 2 bottom', 200, 140),
    ], []],
    ['transitive overlap chain in one band', [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'First', 400, 10), block('e3', 'Second', 200, 20), block('e4', 'Third', 10, 30),
    ], ['reading-order-mismatch']],
    ['repeated unions not joining a separate band', [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Row 1 left', 10, 10), block('e3', 'Row 1 mid', 200, 10), block('e4', 'Row 1 right', 400, 10),
      block('e5', 'Row 2 left', 10, 100),
    ], []],
    ['different-length intervals with same start bridged into one band', [
      node({}),
      block('e2', 'Short', 400, 0, { rect: rect(400, 0, 20, 10) }),
      block('e3', 'Bridge', 200, 0, { rect: rect(200, 0, 20, 100) }),
      block('e4', 'Later', 0, 60, { rect: rect(0, 60, 20, 20) }),
    ], ['reading-order-mismatch']],
    ['diagonal siblings with no overlapping row or column', [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Lower right', 400, 400), block('e3', 'Upper left', 10, 10), block('e4', 'Middle', 200, 200),
    ], []],
    ['icon-only control rendered before its label', [
      node({ role: 'listitem', ref: 'e1' }),
      block('e2', 'Legislation', 60, 200, { role: 'link', name: 'Legislation', href: '#legislation' }),
      node({ role: 'button', ref: 'e3', parent: 0, name: 'Toggle Legislation subsection', visibleText: '', rect: rect(37, 201, 22, 22) }),
    ], []],
    ['non-floating media reversed before later paragraph', [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Figure caption', 756, 347, { role: 'figure', name: 'Figure caption', floating: false }),
      block('e3', 'Body paragraph', 264, 347),
    ], ['reading-order-mismatch']],
    ['floated media placed beside a later paragraph', [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Figure caption', 756, 347, { role: 'figure', name: 'Figure caption', floating: true }),
      block('e3', 'Body paragraph', 264, 347),
    ], []],
    ['off-canvas box before its preceding sibling', [
      node({}),
      block('e2', 'First paragraph', 200, 10),
      block('e3', 'Skip to content', -9999, 10, { role: 'link', name: 'Skip to content' }),
    ], []],
    ['narrow box before its preceding sibling', [
      node({}),
      block('e2', 'First paragraph', 200, 10),
      block('e3', 'Narrow', 10, 10, { rect: rect(10, 10, 1, 20) }),
    ], []],
    ['short box before its preceding sibling', [
      node({}),
      block('e2', 'First paragraph', 200, 10),
      block('e3', 'Short', 10, 10, { rect: rect(10, 10, 100, 1) }),
    ], []],
    ['fixed box below its following sibling', [
      node({}),
      block('e2', 'Sticky header', 10, 500, { role: 'banner', positionFixed: true }),
      block('e3', 'First paragraph', 10, 10),
    ], []],
    ['overlapping boxes', [
      node({}),
      block('e2', 'First paragraph', 15, 15),
      block('e3', 'Overlapping paragraph', 10, 10),
    ], []],
    ['RTL children inside LTR iframe parent', [
      node({ role: 'iframe', ref: 'e1', tagName: 'iframe', direction: 'ltr', rect: rect(0, 0, 300, 80) }),
      block('f1e2', 'rishon', 300, 10, { role: 'link', name: 'rishon', href: '/1', direction: 'rtl' }),
      block('f1e3', 'sheni', 150, 10, { role: 'link', name: 'sheni', href: '/2', direction: 'rtl' }),
    ], []],
    ['RTL children inside unmeasured parent', [
      node({ role: 'iframe', ref: null, tagName: null, direction: 'ltr', rect: null }),
      block('f1e2', 'rishon', 300, 10, { role: 'link', name: 'rishon', href: '/1', direction: 'rtl' }),
      block('f1e3', 'sheni', 150, 10, { role: 'link', name: 'sheni', href: '/2', direction: 'rtl' }),
    ], []],
    ['reversed RTL children inside LTR iframe parent', [
      node({ role: 'iframe', ref: 'e1', tagName: 'iframe', rect: rect(0, 0, 300, 80) }),
      block('f1e2', 'rishon', 150, 10, { role: 'link', name: 'rishon', href: '/1', direction: 'rtl' }),
      block('f1e3', 'sheni', 300, 10, { role: 'link', name: 'sheni', href: '/2', direction: 'rtl' }),
    ], ['reading-order-mismatch']],
    ['unmeasured element ignored', [
      node({ role: 'generic', ref: 'e1' }),
      block('e2', 'Unmeasured', 0, 0, { rect: null }),
      block('e3', 'Measured', 10, 10),
    ], []],
  ])('checks reading order: %s', (_label, nodes, expected) => {
    expect(checks(nodes)).toEqual(expected);
  });

  it.each(['ltr', 'rtl'] as const)('matches reading order on seeded %s rows without mutating geometry', direction => {
    const random = makeRng(42);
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

  it.each(['ltr', 'rtl', 'vertical'] as const)('finds non-adjacent inversions and preserves inclusive 1px tolerance for %s boxes', layout => {
    const nonAdjacent = orientedRow([rect(100, 10, 20), rect(0, 10, 200), rect(50, 10, 20), rect(400, 10, 20)], layout);
    expect(checks(nonAdjacent)).toEqual(['reading-order-mismatch']);

    for (const overlap of [0.99, 1, 1.01]) {
      const nodes = orientedRow([rect(100, 10, 20), rect(90, 10, 10 + overlap)], layout);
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

  it('keeps an exact-duplicate cluster separate from an isolated outlier', () => {
    const nodes = [node({}), ...Array.from({ length: 80 }, (_, index) =>
      block(`e${index + 2}`, `Paragraph ${index}`, 0, 0)), block('outlier', 'Isolated', 300, 300)];
    const before = structuredClone(nodes);
    expect(checks(nodes)).toEqual([]);
    expect(nodes).toEqual(before);
  });

  it('matches a graph-connectivity oracle on seeded fractional geometry without mutating input', () => {
    const random = makeRng(617);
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
