import fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { parseAriaSnapshot } from '../../../../src/tools/audits/auditScreenReader.js';
import { injectAxeForNames } from '../../../../src/tools/audits/axe.js';
import { measureScreenReaderElements, readElementFacts } from '../../../../src/tools/audits/screenReaderMeasurement.js';
import { analyze, baseFacts, node } from './auditScreenReaderHarness.js';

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
        }), { numRuns: 16, examples: [['content-box', 80, 12, 0, 2], ['content-box', 80, 12, -1, 2], ['padding-box', 60, 10, -1, 1], ['margin-box', 64, 8, -1, 0.5]] });
  });

  it('property: absolute and fixed text escape only collapsed clips outside their containing block', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('static', 'absolute', 'fixed'), fc.constantFrom('static', 'relative', 'absolute'), fc.boolean(), fc.nat(3),
        async (position, clipPosition, transformed, depth) => {
          const clip = 'overflow:hidden;width:1px;height:1px;' + (clipPosition !== 'static' ? `position:${clipPosition};` : '') +
              (transformed ? 'transform:translateX(0)' : '');
          const inner = '<div>'.repeat(depth) + '<button id="label" style="position:' + position + ';left:0;top:0">Send</button>' +
              '</div>'.repeat(depth);
          const html = '<main style="position:relative"><div style="' + clip + '">' + inner + '</div></main>';
          const escapes = position !== 'static' && !transformed && (position === 'fixed' || clipPosition === 'static');
          expect(await measureVisibleText(html, ['#label'])).toEqual([escapes ? 'Send' : null]);
        }), { numRuns: 16, examples: [['absolute', 'static', false, 2], ['absolute', 'relative', false, 0], ['absolute', 'absolute', false, 0], ['static', 'static', false, 0], ['fixed', 'relative', false, 1], ['fixed', 'relative', true, 1]] });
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

  it('keeps snapshot indices when a sibling goes stale and another moves into a different document', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent(`
        <button id="first">First</button>
        <button id="stale">Remove</button>
        <button id="moved" aria-labelledby="label">Move</button>
        <div id="host"></div>
        <div id="label">Original</div>
        <iframe srcdoc="<div id='label'>Adopted</div>"></iframe>
      `);
      await page.evaluate(() => {
        document.querySelector('#host')!.attachShadow({ mode: 'open' }).innerHTML = '<button id="last">Last</button>';
      });
      const buttons = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' })).filter(node => node.role === 'button');
      expect(buttons.map(node => node.name)).toEqual(['First', 'Remove', 'Original', 'Last']);
      await page.evaluate(() => {
        document.querySelector('#stale')!.remove();
        document.querySelector('iframe')!.contentDocument!.body.append(document.querySelector('#moved')!);
      });

      const result = await measureScreenReaderElements(page, buttons, { maxElements: 4, checkNames: true });

      expect(result.limitations).toMatchObject({ unresolvedElements: 1, unmeasuredNames: 0 });
      expect(buttons.map((_, index) => result.factsByIndex.get(index)?.accessibleName)).toEqual(['First', undefined, 'Adopted', 'Last']);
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
