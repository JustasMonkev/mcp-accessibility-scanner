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

import stockAxe from 'axe-core';
import { chromium, firefox, webkit } from 'playwright-core';
import { describe, expect, it } from 'vitest';

import patchedAxe from '../../../vendor/axe-core/axe.min.cjs';

import type { RunOptions } from 'axe-core';

const layeredPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Layers</title><style>
  .layer { position: absolute; left: 8px; width: 160px; height: 40px }
  .scroll { overflow: auto; width: 120px; height: 40px }
  .shadow { color: oklch(70% 0.1 200); text-shadow: 0 0 2px #000 }
</style></head><body>
<div style="position: relative; height: 120px; background: #fff">
  <p class="layer" style="background: rgb(0 0 0 / .4); opacity: .8; z-index: 2; color: #777">Over</p>
  <p class="layer" style="top: 10px; background: linear-gradient(red, blue); color: hsl(0 0% 60%)">Gradient</p>
  <p class="layer" style="top: 60px; mix-blend-mode: multiply; color: #999; background: #eee">Blend</p>
</div>
<div class="scroll"><p class="shadow">Text that is long enough to need scrolling in both of the directions</p></div>
<p>Read <a href="#a" style="color: #345; text-decoration: none">this</a>, <a href="#b">that</a><br><a href="#c">more</a></p>
<form><label for="name">Name</label><input id="name"><input id="city"><input name="attributes" type="image"></form>
<div><template shadowrootmode="open"></template><input type="image" id="unslotted"></div><span role="menuitemradio" aria-labelledby="unslotted">and Submit</span>
<ul role="list"><li role="presentation">One</li></ul><div role="button" tabindex="0" aria-hidden="true">Hidden</div>
<table><tr><th>A</th><th scope="col">B</th></tr><tr><td colspan="2">1</td></tr></table>
<details><summary>More</summary><button></button></details><svg role="img"><path d="M0 0h9v9z"/></svg>
<div id="host"><template shadowrootmode="open"><slot></slot><button style="width: 9px; height: 9px"></button></template><img src="x.png"></div>
<iframe title="frame" srcdoc="<!doctype html><html><body><img src='y.png'><p style='color:#aaa'>Low</p></body></html>"></iframe>
</body></html>`;
const dialogPage = '<!doctype html><html lang="en"><title>Dialog</title><body><button></button><img src="x.png"><dialog>Open later <button></button></dialog></body></html>';
const documents = { dialog: dialogPage, layered: layeredPage };
const runOptions: RunOptions[] = [
  { xpath: true, ancestry: true, rules: Object.fromEntries(stockAxe.getRules().map(({ ruleId }) => [ruleId, { enabled: true }])) },
  { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] }, resultTypes: ['violations', 'incomplete'] },
];

describe('patched Axe engine', () => {
  it('has the version and rules of the published axe-core', () => {
    expect(patchedAxe.version).toBe(stockAxe.version);
    expect(patchedAxe.getRules()).toEqual(stockAxe.getRules());
  });

  it.each([['chromium', chromium], ['firefox', firefox], ['webkit', webkit]] as const)('returns the results of the published axe-core in %s, also after the page changes', async (name, browserType) => {
    const browser = await browserType.launch();
    try {
      for (const [document, html] of Object.entries(documents)) {
        const scan = async (source: string) => {
          const page = await browser.newPage();
          await page.setContent(html);
          for (const frame of page.frames())
            await frame.evaluate(source);
          const results = await page.evaluate(async options => {
            const engine = window.axe!;
            const runs = [];
            for (const runOption of options)
              runs.push(await engine.run(window.document, runOption));
            window.document.querySelector('a')?.setAttribute('style', 'display: none');
            window.document.querySelector('input')?.setAttribute('aria-label', 'Changed');
            window.document.body.style.background = '#777';
            window.document.querySelector('dialog')?.showModal();
            runs.push(await engine.run(window.document, options[0]));
            return runs;
          }, runOptions);
          await page.close();
          return results.map(result => ({ ...result, timestamp: undefined }));
        };
        const expected = await scan(stockAxe.source);
        expect(expected[0].violations.length, `${name} ${document}`).toBeGreaterThan(0);
        expect(await scan(patchedAxe.source), `${name} ${document}`).toEqual(expected);
      }
    } finally {
      await browser.close();
    }
  });
});
