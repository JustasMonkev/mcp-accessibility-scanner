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

import fc from 'fast-check';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useChromiumBrowser } from '../../helpers/fixtures.js';
import evaluateTools, { toFunctionSource } from '../../../src/tools/page/evaluate.js';
import { Response } from '../../../src/response.js';
import type { Context } from '../../../src/browser/context.js';
import type { Tab } from '../../../src/browser/tab.js';

const evaluateTool = evaluateTools.find(t => t.schema.name === 'browser_evaluate')!;

describe('browser_evaluate tool', () => {
  const browser = useChromiumBrowser();
  let mockContext: Context;
  let mockTab: any;
  let pageEvaluate: ReturnType<typeof vi.fn>;
  let response: Response;

  beforeEach(() => {
    pageEvaluate = vi.fn(async (func: any) => func.toString());
    mockTab = {
      modalStates: vi.fn().mockReturnValue([]),
      page: { evaluate: pageEvaluate },
      refLocator: vi.fn(),
      waitForCompletion: vi.fn(async (callback: () => Promise<void>) => { await callback(); }),
    };
    mockContext = { currentTabOrDie: () => mockTab as Tab, config: {} } as any;
    response = new Response(mockContext, 'browser_evaluate', {});
  });

  it('renders acyclic shared values as JSON and distinguishes them from cycles', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.oneof(fc.string(), fc.integer())), fc.boolean(), async (values, circular) => {
      const graph: unknown[] = [{ values }, { values }];
      if (circular)
        graph.push({ parent: graph });
      const fresh = new Response(mockContext, 'browser_evaluate', {});
      pageEvaluate.mockResolvedValueOnce(graph);
      await evaluateTool.handle(mockContext, { function: '() => []' }, fresh);
      if (circular)
        expect(fresh.result()).toContain('[Circular *1]');
      else
        expect(fresh.result()).toBe(JSON.stringify(graph, null, 2));
    }));
  });

  it.each([
    ['JSON-compatible object', { a: [1, 'two', null] }, JSON.stringify({ a: [1, 'two', null] }, null, 2), true],
    ['undefined', undefined, 'undefined', false],
    ['NaN', NaN, 'NaN', false],
    ['Infinity', Infinity, 'Infinity', false],
    ['negative zero', -0, '-0', false],
    ['a Map', new Map([['k', 1]]), "'k' => 1", false],
  ])('formats %s accurately', async (_name, value, expected, exact) => {
    pageEvaluate.mockResolvedValueOnce(value);
    await evaluateTool.handle(mockContext, { function: '() => 0' }, response);
    if (exact)
      expect(response.result()).toBe(expected);
    else
      expect(response.result()).toContain(expected);
  });

  it('formats real browser results as JSON for aliases and inspect for cycles and non-JSON values', async () => {
    mockTab.page = await browser.newPage();
    const cases = [
      { source: '() => { const x = { n: 1 }; return { a: x, b: x }; }', json: { a: { n: 1 }, b: { n: 1 } } },
      { source: '() => { const x = [1, 2]; return [x, x]; }', json: [[1, 2], [1, 2]] },
      { source: '() => { const x = {}; x.self = x; return x; }', inspect: '[Circular *1]' },
      { source: '() => ({ value: undefined })', inspect: 'value: undefined' },
      { source: '() => new Date("2026-01-02T03:04:05.000Z")', inspect: '2026-01-02T03:04:05.000Z' },
      { source: '() => [undefined, NaN, Infinity, -0, 10n]', inspect: '10n' },
    ];
    for (const testCase of cases) {
      const result = new Response(mockContext, 'browser_evaluate', {});
      await evaluateTool.handle(mockContext, { function: testCase.source }, result);
      if ('json' in testCase) {
        expect(result.result()).toBe(JSON.stringify(testCase.json, null, 2));
        expect(JSON.parse(result.result())).toEqual(testCase.json);
      } else {
        expect(result.result()).toContain(testCase.inspect);
        expect(() => JSON.parse(result.result())).toThrow();
      }
      expect(result.isError()).toBeFalsy();
    }
    expect(await mockTab.page.evaluate(() => 2 + 2)).toBe(4);
  });

  it('forwards user source via Function.toString (no _evaluateFunction) and supports element locators', async () => {
    mockTab.page._evaluateFunction = vi.fn();
    await evaluateTool.handle(mockContext, { function: '() => window.location.href' }, response);
    expect(mockTab.page._evaluateFunction).not.toHaveBeenCalled();
    expect(typeof pageEvaluate.mock.calls[0][0]).toBe('function');
    expect(pageEvaluate.mock.calls[0][0].toString()).toBe('(() => window.location.href\n)');

    pageEvaluate.mockClear();
    const locatorEvaluate = vi.fn().mockResolvedValue('hello');
    mockTab.refLocator.mockResolvedValue({ evaluate: locatorEvaluate, _resolveSelector: async () => ({ resolvedSelector: 'internal:role=button' }) });
    const locatorResponse = new Response(mockContext, 'browser_evaluate', {});
    await evaluateTool.handle(mockContext, { function: '(el) => el.textContent', element: 'the button', ref: 'e1' }, locatorResponse);
    expect(mockTab.refLocator).toHaveBeenCalledWith({ ref: 'e1', element: 'the button' });
    expect(locatorEvaluate).toHaveBeenCalledTimes(1);
    expect(pageEvaluate).not.toHaveBeenCalled();
    expect(locatorEvaluate.mock.calls[0][0].toString()).toBe('((el) => el.textContent\n)');
    expect(locatorResponse.result()).toContain('hello');
  });

  it('emits replay code that evaluates the function in the browser exactly like the tool does', async () => {
    const page = await browser.newPage();
    await page.setContent('<title>Replay</title><button id="target">Press</button>');
    mockTab.page = page;
    mockTab.refLocator.mockResolvedValue(page.locator('#target'));
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const onButton = { element: 'the button', ref: 'e1' };
    const cases = [
      { params: { function: '() => document.title' }, expected: 'Replay' },
      { params: { function: 'document.title' }, expected: 'Replay' },
      { params: { function: '() => ({ n: 2 + 2 })' }, expected: { n: 4 } },
      { params: { function: '(\n  () => document.title\n)' }, expected: 'Replay' },
      { params: { function: '(() => document.title) // trailing' }, expected: 'Replay' },
      { params: { function: '() => 1, () => 2' }, expected: 2 },
      { params: { function: 'function read() { return this.title; }.bind(document)' }, expected: 'Replay' },
      { params: { function: '() => "it\'s" + "\\\\" + `${1}`' }, expected: 'it\'s\\1' },
      { params: { function: 'function () { return arguments.length; }' }, expected: 1 },
      { params: { function: 'function (arg) { return arg === undefined && arguments.length; }' }, expected: 1 },
      { params: { function: 'element.textContent', ...onButton }, expected: 'Press' },
      { params: { function: '(el) => el.id', ...onButton }, expected: 'target' },
      { params: { function: '(el) => el.id // trailing', ...onButton }, expected: 'target' },
      { params: { function: '(el) => 1, (el) => el.id', ...onButton }, expected: 'target' },
      { params: { function: 'function (el) { return `${this.title}:${el.id}`; }.bind(document)', ...onButton }, expected: 'Replay:target' },
      { params: { function: 'function () { return arguments.length; }', ...onButton }, expected: 2 },
      { params: { function: 'function (el, arg) { return `${el.id}:${arg}:${arguments.length}`; }', ...onButton }, expected: 'target:undefined:2' },
    ];
    for (const { params, expected } of cases) {
      const result = new Response(mockContext, 'browser_evaluate', {});
      await evaluateTool.handle(mockContext, params, result);
      expect(result.isError(), params.function).toBeFalsy();
      expect(result.result(), params.function).toBe(JSON.stringify(expected, null, 2));
      const code = result.code();
      expect(await new AsyncFunction('page', `return ${code.replace(/;$/, '')}`)(page), `${params.function}\n${code}`).toEqual(expected);
    }

    await fc.assert(fc.asyncProperty(fc.string(), fc.boolean(), fc.integer({ min: 0, max: 4 }),
        fc.constantFrom('expression', 'bound', 'arrow', 'comma'), async (literal, element, nesting, kind) => {
          const base = JSON.stringify(literal);
          const value = element ? 'element.id' : 'document.title';
          const read = base + ' + ' + value;
          const readThis = base + ' + this.title + arguments.length';
          const templates = {
            expression: read, bound: 'function () { return ' + readThis + '; }.bind(document)',
            arrow: '(element /* ) */ = /[)]/) => ' + read,
            comma: '() => 0, (element) => ' + read,
          };
          const source = '('.repeat(nesting) + templates[kind] + ')'.repeat(nesting) + ' // note';
          const expected = kind === 'bound' ? literal + 'Replay' + (element ? '2' : '1') : literal + (element ? 'target' : 'Replay');
          const result = new Response(mockContext, 'browser_evaluate', {});
          await evaluateTool.handle(mockContext, element ? { function: source, ...onButton } : { function: source }, result);
          expect(result.result()).toBe(JSON.stringify(expected));
          expect(await new AsyncFunction('page', 'return ' + result.code())(page)).toBe(expected);
        }), { numRuns: 24 });

    const countingEval = '<script>window.evalCount = 0; window.originalEval ??= window.eval; window.eval = function (source) { window.evalCount++; return window.originalEval(source); };</script>';
    await page.setContent(countingEval);
    const live = new Response(mockContext, 'browser_evaluate', {});
    await evaluateTool.handle(mockContext, { function: '() => window.evalCount' }, live);
    expect(live.result()).toBe('1');
    await page.setContent(countingEval);
    expect(await new AsyncFunction('page', `return ${live.code().replace(/;$/, '')}`)(page), live.code()).toBe(1);
  });

  it('requires element and ref together at the schema', () => {
    const schema = evaluateTool.schema.inputSchema;
    expect(schema.safeParse({ function: 'document.title' }).success).toBe(true);
    expect(schema.safeParse({ function: 'element.id', element: 'the button', ref: 'e1' }).success).toBe(true);
    expect(schema.safeParse({ function: 'element.textContent', ref: 'e1' }).success).toBe(false);
    expect(schema.safeParse({ function: 'element.id', element: 'the button' }).success).toBe(false);
  });
});

describe('toFunctionSource', () => {
  it.each([
    '() => 2 + 2', '(a, b) => a + b', 'element => element.textContent', '_ => 1',
    'async () => await fetch("/x")', 'async (element) => element.id', 'async(element) => element.id',
    'function () { return 1; }', 'function named() { return 1; }', 'async function () { return 1; }',
    '  \n () => 1', '// pick the title\n() => document.title', '/* pick the title */ () => document.title',
    '({ a = (1, 2) }) => a', '(a = ") => x") => a',
    '(() => document.title)', '((element) => element.textContent)', '(function () { return document.title; })',
    '(async () => document.title)', '((() => 1))', '(() => document.title) // trailing',
    'async /*c*/ () => document.title', 'async\n// why\n() => 1', '(a /* ) */) => document.title',
    "(a /* don't */) => document.title", '(\n  a, // one )\n  b\n) => document.title',
    'async /*c*/ function () { return 1; }', '(a = /[)]/) => document.title', '(a = `${`)`}`) => document.title',
    'é => document.title', 'ünnamed => document.title',
  ])('leaves function form %j untouched', source => {
    expect(toFunctionSource(source, false)).toBe(source);
    expect(toFunctionSource(source, true)).toBe(source);
  });

  it.each(['document.title', '(a + b)', '(1, 2)', '{ a: 1 }', 'functionally.named.thing', 'asyncThing.value', 'async'])(
      'wraps expression %j', source => {
        expect(toFunctionSource(source, false)).toBe(`() => (\n${source}\n)`);
        expect(toFunctionSource(source, true)).toBe(`(element) => (\n${source}\n)`);
      });

  it('normalizes trailing semicolons, preserves trailing line comments, and rejects empty expressions', () => {
    expect(toFunctionSource('document.title;', false)).toBe('() => (\ndocument.title\n)');
    expect(toFunctionSource('document.title ; ', false)).toBe('() => (\ndocument.title\n)');
    const wrapped = toFunctionSource('document.title // the title', false);
    expect(wrapped).toBe('() => (\ndocument.title // the title\n)');
    expect(() => new Function(`return ${wrapped}`)).not.toThrow();
    for (const empty of ['', '   ', '\n', ';', ' ;; '])
      expect(() => toFunctionSource(empty, false)).toThrow(/empty/);
  });
});
