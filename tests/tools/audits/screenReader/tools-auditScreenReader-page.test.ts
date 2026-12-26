import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import { parseAriaSnapshot } from '@/tools/audits/auditScreenReader';
import { injectAxeForNames } from '@/tools/audits/axe';
import { measureScreenReaderElements, readElementFacts } from '@/tools/audits/screenReaderMeasurement';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { analyze, baseFacts, node } from '@tests/tools/audits/screenReader/auditScreenReaderHarness';

describe('collectElementFacts in a real page', () => {
  const browser = useChromiumBrowser();
  let sharedPage: Page | undefined;

  afterAll(async () => {
    await sharedPage?.close();
    sharedPage = undefined;
  });

  async function resolveElements(page: Page, selectors: string[]) {
    return Promise.all(selectors.map(async selector => {
      const handle = await page.$(selector);
      if (!handle)
        throw new Error(`Missing fixture element: ${selector}`);
      return handle;
    }));
  }

  async function readFacts(html: string, selectors: string[]) {
    sharedPage ??= await browser.get().newPage();
    await sharedPage.setContent(html);
    const elements = await resolveElements(sharedPage, selectors);
    return await readElementFacts(sharedPage, { elements, measureNames: true });
  }

  async function measureVisibleText(html: string, selectors: string[]) {
    return (await readFacts(html, selectors)).map(fact => fact.visibleText);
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

  it('measures adopted refs in the current owner without moving snapshot siblings', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <button id="moved" aria-labelledby="label">Move</button>
      <button id="stays" aria-labelledby="label">Stay</button>
      <div id="label">Original name</div>
      <iframe></iframe>
    `);
    const buttons = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' })).filter(entry => entry.role === 'button');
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
  });

  it('keeps snapshot indices when a sibling goes stale and another moves into a different document', async () => {
    const page = await browser.newPage();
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
    const buttons = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' })).filter(entry => entry.role === 'button');
    expect(buttons.map(entry => entry.name)).toEqual(['First', 'Remove', 'Original', 'Last']);
    await page.evaluate(() => {
      document.querySelector('#stale')!.remove();
      document.querySelector('iframe')!.contentDocument!.body.append(document.querySelector('#moved')!);
    });

    const result = await measureScreenReaderElements(page, buttons, { maxElements: 4, checkNames: true });
    expect(result.limitations).toMatchObject({ unresolvedElements: 1, unmeasuredNames: 0 });
    expect(buttons.map((_, index) => result.factsByIndex.get(index)?.accessibleName)).toEqual(['First', undefined, 'Adopted', 'Last']);
  });

  it('audits literal slash names from real AI snapshots without measured-name fallback', async () => {
    const page = await browser.newPage();
    const names = ['/', '/docs/', '/123/', '/\\d+/', '/[ref=fake] [level=8]/', '/Warning: it\'s {here}/', '/Read more/', 'Ordinary 123', ''];
    await page.setContent('<main></main>');
    await page.evaluate(labels => {
      for (const label of labels) {
        const button = document.createElement('button');
        button.textContent = label;
        document.querySelector('main')!.append(button);
      }
    }, names);
    const buttons = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' })).filter(entry => entry.role === 'button');

    expect(buttons.map(entry => entry.name)).toEqual(names.map(name => name || null));
    expect(buttons.every(entry => /^e\d+$/.test(entry.ref ?? '') && entry.level === null)).toBe(true);
    const findings = analyze(buttons.map(entry => node({ ...entry, parent: null }))).findings;
    expect(findings.map(finding => [finding.check, finding.name])).toEqual([
      ['uninformative-accessible-name', '/Read more/'],
      ['missing-accessible-name', null],
    ]);
  });

  it('measures the accessible name the snapshot leaves out, from the tree the page builds', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <a id="docs" href="/docs"><strong>Docs</strong></a>
      <button id="save"><span>Save</span><svg aria-hidden="true"><title></title></svg></button>
      <a id="empty" href="/x"><svg aria-hidden="true"></svg></a>`);
    const controls = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' }))
        .filter(entry => entry.role === 'link' || entry.role === 'button');
    const elements = await resolveElements(page, ['#docs', '#save', '#empty']);
    const bare = await readElementFacts(page, { elements, measureNames: true });
    await injectAxeForNames(page.mainFrame());
    const facts = await readElementFacts(page, { elements, measureNames: true });

    expect(controls.map(entry => entry.name)).toEqual([null, 'Save', null]);
    expect(bare.map(fact => [fact.accessibleName, fact.nameMeasured])).toEqual([[null, false], [null, false], [null, false]]);
    expect(facts.map(fact => [fact.accessibleName, fact.nameMeasured])).toEqual([['Docs', true], ['Save', true], [null, true]]);

    const result = analyze(controls.map((entry, index) => ({ ...entry, ...facts[index], childCount: 0 })));
    expect(result.findings.map(finding => [finding.check, finding.role])).toEqual([['missing-accessible-name', 'link']]);
    expect(result.countByCheck['missing-accessible-name']).toBe(1);
  });

  it('leaves the page\'s own window.axe alone and keeps its copy to itself', async () => {
    const page = await browser.newPage();
    await page.setContent(`<a id="docs" href="/docs"><strong>Docs</strong></a>`);
    const elements = await resolveElements(page, ['#docs']);

    expect(await injectAxeForNames(page.mainFrame())).toBe(true);
    expect(await page.evaluate(() => 'axe' in window)).toBe(false);
    expect(await page.evaluate(() => typeof window.__mcpAccessibilityScannerAxe)).toBe('object');

    await page.evaluate(() => { Object.assign(window, { axe: { theirs: true } }); });
    expect(await injectAxeForNames(page.mainFrame())).toBe(true);
    expect(await page.evaluate(() => window.axe)).toEqual({ theirs: true });
    const [facts] = await readElementFacts(page, { elements, measureNames: true });
    expect(facts.accessibleName).toBe('Docs');

    const [unmeasured] = await readElementFacts(page, { elements, measureNames: false });
    expect([unmeasured.accessibleName, unmeasured.nameMeasured]).toEqual([null, false]);
  });

  it('releases the Axe tree so the next batch measures updated names', async () => {
    const page = await browser.newPage();
    await page.setContent('<button id="control">First name</button>');
    expect(await injectAxeForNames(page.mainFrame())).toBe(true);
    const elements = await resolveElements(page, ['#control']);

    const [first] = await readElementFacts(page, { elements, measureNames: true });
    await elements[0].evaluate(element => { element.textContent = 'Updated name'; });
    const [second] = await readElementFacts(page, { elements, measureNames: true });

    expect([first.accessibleName, first.nameMeasured]).toEqual(['First name', true]);
    expect([second.accessibleName, second.nameMeasured]).toEqual(['Updated name', true]);
  });

  it('does not take a page\'s own axe for its copy when the build cannot replace it', async () => {
    const page = await browser.newPage();
    await page.setContent(`<a id="docs" href="/docs"><strong>Docs</strong></a>`);
    await page.evaluate(() => {
      Object.defineProperty(window, 'axe', { value: { theirs: true }, writable: false, configurable: true });
    });
    const elements = await resolveElements(page, ['#docs']);

    expect(await injectAxeForNames(page.mainFrame())).toBe(false);
    expect(await page.evaluate(() => [window.axe, typeof window.__mcpAccessibilityScannerAxe])).toEqual([{ theirs: true }, 'undefined']);
    const [facts] = await readElementFacts(page, { elements, measureNames: true });
    expect([facts.accessibleName, facts.nameMeasured]).toEqual([null, false]);
  });

  it('names a button labelled by its own heading after that heading alone, with the children it really has', async () => {
    const page = await browser.newPage();
    await page.setContent(`<div id="b" role="button" tabindex="0" aria-labelledby="l"><h2 id="l">Read more</h2><span>Pricing</span></div>`);
    const snapshot = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' }));
    const button = snapshot.findIndex(entry => entry.role === 'button');
    const elements = await resolveElements(page, ['#b']);
    await injectAxeForNames(page.mainFrame());
    const [facts] = await readElementFacts(page, { elements, measureNames: true });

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

  it('measures the accessible name of aria-labelledby targets, not their text content', async () => {
    const page = await browser.newPage();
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
    const elements = await resolveElements(page, ['#labelled', '#attr', '#dangling', '#host #inner']);
    await injectAxeForNames(page.mainFrame());
    const facts = await readElementFacts(page, { elements, measureNames: true });

    expect(facts.map(fact => fact.accessibleName)).toEqual(['Read more soon', 'Filter typed', 'Save', 'Shadow name']);
  });

  it.each<{ name: string; html: string; selectors: string[]; expected: (string | null)[] }>([
    {
      name: 'button-like inputs from value',
      html: `
        <input type="submit" id="send" value="Send" aria-label="Submit form">
        <input type="reset" id="clear" value="Clear">
        <input type="submit" id="bare">
        <input type="text" id="text" value="typed text" aria-label="Query">
        <button id="save">Save</button>
        <button id="icon"><svg width="12" height="12"></svg></button>`,
      selectors: ['#send', '#clear', '#bare', '#text', '#save', '#icon'],
      expected: ['Send', 'Clear', null, null, 'Save', null],
    },
    {
      name: 'web component shadow root visible label',
      html: `
        <my-btn id="host" role="button" aria-label="Cancel"></my-btn>
        <my-empty id="empty" role="button" aria-label="Menu"></my-empty>
        <script>
          customElements.define('my-btn', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<span>Send</span>'; } });
          customElements.define('my-empty', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<svg width="12" height="12"></svg>'; } });
        </script>`,
      selectors: ['#host', '#empty'],
      expected: ['Send', null],
    },
    {
      name: 'elements hidden from sight via opacity or visibility',
      html: `
        <button id="ghost" style="opacity:0" aria-label="Submit">Send</button>
        <button id="gone" style="visibility:hidden" aria-label="Submit">Send</button>
        <button id="folded" style="visibility:collapse" aria-label="Submit">Send</button>
        <button id="shown" aria-label="Submit">Send</button>`,
      selectors: ['#ghost', '#gone', '#folded', '#shown'],
      expected: [null, null, null, 'Send'],
    },
    {
      name: 'slot-assigned light children and fallback of a shadow host',
      html: `
        <my-slotted id="slotted" role="button" aria-label="Cancel"><span>Slotted</span></my-slotted>
        <my-noslot id="noslot" role="button" aria-label="Cancel"><span>Ghost</span></my-noslot>
        <my-fallback id="fallback" role="button" aria-label="Cancel"></my-fallback>
        <script>
          customElements.define('my-slotted', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>'; } });
          customElements.define('my-noslot', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow label</span>'; } });
          customElements.define('my-fallback', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<slot>Fallback</slot>'; } });
        </script>`,
      selectors: ['#slotted', '#noslot', '#fallback'],
      expected: ['Slotted', 'Shadow label', 'Fallback'],
    },
    {
      name: 'descendant restoring visibility under a hidden ancestor',
      html: `
        <button id="restored" style="visibility:hidden" aria-label="Submit"><span style="visibility:visible">Send</span></button>
        <button id="inherited" style="visibility:hidden" aria-label="Submit"><span>Send</span></button>`,
      selectors: ['#restored', '#inherited'],
      expected: ['Send', null],
    },
    {
      name: 'boxless (display:contents) and collapsed-but-overflowing elements',
      html: `
        <div id="contents" style="display:contents">Send</div>
        <div id="contents-clip" style="display:contents; clip-path: inset(0)">Send</div>
        <div id="overflowing" style="width:1px;height:1px;overflow:visible">Send</div>
        <div id="clipped" style="width:1px;height:1px;overflow:hidden">Send</div>`,
      selectors: ['#contents', '#contents-clip', '#overflowing', '#clipped'],
      expected: ['Send', 'Send', 'Send', null],
    },
    {
      name: 'legacy clip only on positioned elements',
      html: `
        <div id="static-clip" style="clip: rect(0 0 0 0)">Send</div>
        <div id="positioned-clip" style="position: absolute; clip: rect(0 0 0 0)">Send</div>`,
      selectors: ['#static-clip', '#positioned-clip'],
      expected: ['Send', null],
    },
    {
      name: 'control hidden by ancestor opacity or sr-only clip',
      html: `
        <div style="opacity:0"><button id="in-opacity" aria-label="Submit">Send</button></div>
        <div style="position:absolute;width:1px;height:1px;overflow:hidden"><button id="in-sronly" aria-label="Submit">Send</button></div>
        <div><button id="in-visible" aria-label="Submit">Send</button></div>`,
      selectors: ['#in-opacity', '#in-sronly', '#in-visible'],
      expected: [null, null, 'Send'],
    },
    {
      name: 'clip-path inset leaving no painted area',
      html: `
        <div id="sr-only" style="clip-path: inset(50%); width:100px; height:100px">Send</div>
        <div id="half" style="clip-path: inset(50% 0 0 0); width:100px; height:100px">Send</div>
        <div id="swallowed" style="clip-path: inset(0 0 100% 0); width:100px; height:100px">Send</div>`,
      selectors: ['#sr-only', '#half', '#swallowed'],
      expected: [null, 'Send', null],
    },
    {
      name: 'slotted element through its slot catching hidden shadow wrappers',
      html: `
        <ghost-card id="in-hidden-wrapper" role="button" aria-label="Submit"><span>Send</span></ghost-card>
        <plain-card id="in-visible-wrapper" role="button" aria-label="Submit"><span>Send</span></plain-card>
        <script>
          customElements.define('ghost-card', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<div style="opacity:0"><slot></slot></div>'; } });
          customElements.define('plain-card', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>'; } });
        </script>`,
      selectors: ['#in-hidden-wrapper span', '#in-visible-wrapper span'],
      expected: [null, 'Send'],
    },
    {
      name: 'zero-scale transforms vs rotated or wrapper zero-scale',
      html: `
        <button id="scale0" style="transform: scale(0)" aria-label="Submit">Send</button>
        <button id="scalex0" style="transform: scaleX(0)" aria-label="Submit">Send</button>
        <button id="rotated" style="transform: rotate(45deg)" aria-label="Submit">Send</button>
        <div style="transform: scale(0)"><button id="in-scale0" aria-label="Submit">Send</button></div>`,
      selectors: ['#scale0', '#scalex0', '#rotated', '#in-scale0'],
      expected: [null, null, 'Send', null],
    },
    {
      name: 'inset clips against the untransformed reference box',
      html: `
        <div id="strip" style="width:100px;height:40px;clip-path:inset(0 30px)">Send</div>
        <div id="rotated-strip" style="width:100px;height:40px;clip-path:inset(0 30px);transform:rotate(90deg)">Send</div>
        <div id="swallowing" style="width:100px;height:40px;clip-path:inset(0 50px);transform:rotate(90deg)">Send</div>`,
      selectors: ['#strip', '#rotated-strip', '#swallowing'],
      expected: ['Send', 'Send', null],
    },
    {
      name: 'labels escaping a collapsed clip box during text descent',
      html: `
        <button id="btn-escape" style="position:relative" aria-label="Submit"><span style="display:block;width:1px;height:1px;overflow:hidden"><span style="position:absolute;top:0;left:0">Send</span></span></button>
        <button id="btn-sronly" aria-label="Submit"><span style="display:block;position:absolute;width:1px;height:1px;overflow:hidden">Send</span></button>
        <button id="btn-bound" style="position:relative" aria-label="Submit"><span style="display:block;width:1px;height:1px;overflow:hidden"><span style="position:relative;display:block"><span style="position:absolute;top:0;left:0">Send</span></span></span></button>`,
      selectors: ['#btn-escape', '#btn-sronly', '#btn-bound'],
      expected: ['Send', null, null],
    },
    {
      name: 'perspective projections visible while flat edge-on planes hide',
      html: `
        <button id="persp" style="transform: perspective(500px) translateX(100px) rotateY(90deg)" aria-label="Submit">Send</button>
        <button id="edgeon" style="transform: rotateY(90deg)" aria-label="Submit">Send</button>`,
      selectors: ['#persp', '#edgeon'],
      expected: ['Send', null],
    },
  ])('measures visible text: $name', async ({ html, selectors, expected }) => {
    expect(await measureVisibleText(html, selectors)).toEqual(expected);
  });

  it.each<{ name: string; html: string; selectors: string[]; expected: boolean[] }>([
    {
      name: 'treats aria-hidden values case-insensitively',
      html: `
        <div aria-hidden="TRUE"><button id="upper">Hidden upper</button></div>
        <div aria-hidden="true"><button id="lower">Hidden lower</button></div>
        <div aria-hidden="false"><button id="shown">Shown</button></div>`,
      selectors: ['#upper', '#lower', '#shown'],
      expected: [true, true, false],
    },
    {
      name: 'treats aria-hidden on a shadow host as hiding shadow content',
      html: `
        <hidden-card id="hidden-host" aria-hidden="true"></hidden-card>
        <plain-host id="shown-host"></plain-host>
        <script>
          customElements.define('hidden-card', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button id="in-hidden">Send</button>'; } });
          customElements.define('plain-host', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button id="in-shown">Send</button>'; } });
        </script>`,
      selectors: ['#hidden-host button', '#shown-host button'],
      expected: [true, false],
    },
  ])('measures aria-hidden: $name', async ({ html, selectors, expected }) => {
    expect((await readFacts(html, selectors)).map(fact => fact.ariaHidden)).toEqual(expected);
  });

  it('resolves link destinations so relative and absolute forms compare equal', async () => {
    const page = await browser.newPage();
    await page.route('https://example.com/**', route => route.fulfill({
      contentType: 'text/html',
      body: `
        <a id="relative" href="/help">Help</a>
        <a id="absolute" href="https://example.com/help">Help</a>
        <a id="other" href="/support">Help</a>
        <a id="nohref">Help</a>`,
    }));
    await page.goto('https://example.com/docs/');
    const elements = await resolveElements(page, ['#relative', '#absolute', '#other', '#nohref']);
    const facts = await readElementFacts(page, { elements, measureNames: true });

    expect(facts[0].href).toBe(facts[1].href);
    expect(facts[2].href).not.toBe(facts[0].href);
    expect(facts[3].href).toBeNull();
  });
});
