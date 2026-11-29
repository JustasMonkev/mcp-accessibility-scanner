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
import { chromium } from 'playwright';
import evaluateTools, { toFunctionSource } from '../src/tools/evaluate.js';
import { Response } from '../src/response.js';
import type { Context } from '../src/context.js';
import type { Tab } from '../src/tab.js';

const evaluateTool = evaluateTools.find(t => t.schema.name === 'browser_evaluate')!;

describe('browser_evaluate tool', () => {
  let mockContext: Context;
  let mockTab: any;
  let pageEvaluate: ReturnType<typeof vi.fn>;
  let response: Response;

  beforeEach(() => {
    pageEvaluate = vi.fn(async (func: any) => {
      // Mirror Playwright: it serializes the argument via toString(). Returning
      // the serialized source lets the test assert the user code was forwarded.
      return func.toString();
    });

    mockTab = {
      modalStates: vi.fn().mockReturnValue([]),
      page: { evaluate: pageEvaluate },
      refLocator: vi.fn(),
      waitForCompletion: vi.fn(async (callback: () => Promise<void>) => {
        await callback();
      }),
    };

    mockContext = {
      currentTabOrDie: () => mockTab as Tab,
      config: {},
    } as any;

    response = new Response(mockContext, 'browser_evaluate', {});
  });

  it('is available with the core capability', () => {
    expect(evaluateTool.capability).toBe('core');
  });

  it('evaluates a page-scoped function and returns its value', async () => {
    pageEvaluate.mockResolvedValueOnce(4);

    await evaluateTool.handle(mockContext, { function: '() => 2 + 2' }, response);

    expect(pageEvaluate).toHaveBeenCalledTimes(1);
    expect(response.result()).toContain('4');
    expect(response.isError()).toBeFalsy();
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

  it('keeps JSON-compatible results as pretty JSON', async () => {
    pageEvaluate.mockResolvedValueOnce({ a: [1, 'two', null] });

    await evaluateTool.handle(mockContext, { function: '() => ({})' }, response);

    expect(response.result()).toBe(JSON.stringify({ a: [1, 'two', null] }, null, 2));
  });

  it.each([
    ['object properties', () => { const shared = { n: 1 }; return { a: shared, b: shared }; }],
    ['array entries', () => { const shared = [{ n: 1 }]; return [shared, shared]; }],
    ['nested branches', () => { const shared = { n: 1 }; return { a: { shared }, b: [shared] }; }],
  ])('keeps acyclic shared references in %s as pretty JSON', async (_name, makeValue) => {
    const value = makeValue();
    pageEvaluate.mockResolvedValueOnce(value);

    await evaluateTool.handle(mockContext, { function: '() => ({})' }, response);

    expect(response.result()).toBe(JSON.stringify(value, null, 2));
  });

  it.each([
    ['a direct cycle', () => { const value: { self?: unknown } = {}; value.self = value; return value; }],
    ['an indirect cycle', () => { const value: unknown[] = []; value.push({ value }); return value; }],
    ['a cycle after a shared branch', () => { const shared = { n: 1 }; const value: Record<string, unknown> = { a: shared, b: shared }; value.self = value; return value; }],
  ])('keeps inspect formatting for %s', async (_name, makeValue) => {
    pageEvaluate.mockResolvedValueOnce(makeValue());

    await evaluateTool.handle(mockContext, { function: '() => ({})' }, response);

    expect(response.result()).toContain('[Circular *1]');
    expect(response.isError()).toBeFalsy();
  });

  it('formats real browser results as JSON for aliases and inspect for cycles and non-JSON values', async () => {
    const browser = await chromium.launch();
    try {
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
    } finally {
      await browser.close();
    }
  });

  it.each([
    ['undefined', undefined, 'undefined'],
    ['NaN', NaN, 'NaN'],
    ['Infinity', Infinity, 'Infinity'],
    ['negative zero', -0, '-0'],
    ['a bigint', 10n, '10n'],
    ['a Date', new Date('2026-01-02T03:04:05.000Z'), '2026-01-02T03:04:05.000Z'],
    ['a nested undefined', { value: undefined }, 'value: undefined'],
    ['a Map', new Map([['k', 1]]), "'k' => 1"],
  ])('preserves %s instead of losing it to JSON.stringify', async (_name, value, expected) => {
    pageEvaluate.mockResolvedValueOnce(value);

    await evaluateTool.handle(mockContext, { function: '() => 0' }, response);

    expect(response.result()).toContain(expected);
  });

  it('forwards the user source to evaluate via Function.toString (no _evaluateFunction)', async () => {
    // Regression guard for #84: playwright-core 1.59 removed _evaluateFunction,
    // so the tool must call the public evaluate() with a toString-overridden
    // function instead of the (now missing) private receiver method.
    mockTab.page._evaluateFunction = vi.fn();

    await evaluateTool.handle(mockContext, { function: '() => window.location.href' }, response);

    expect(mockTab.page._evaluateFunction).not.toHaveBeenCalled();
    const passedFunction = pageEvaluate.mock.calls[0][0];
    expect(typeof passedFunction).toBe('function');
    expect(passedFunction.toString()).toBe('(() => window.location.href\n)');
  });

  it('evaluates against an element locator when ref and element are provided', async () => {
    const locatorEvaluate = vi.fn().mockResolvedValue('hello');
    mockTab.refLocator.mockResolvedValue({
      evaluate: locatorEvaluate,
      _resolveSelector: async () => ({ resolvedSelector: 'internal:role=button' }),
    });

    await evaluateTool.handle(
        mockContext,
        { function: '(el) => el.textContent', element: 'the button', ref: 'e1' },
        response
    );

    expect(mockTab.refLocator).toHaveBeenCalledWith({ ref: 'e1', element: 'the button' });
    expect(locatorEvaluate).toHaveBeenCalledTimes(1);
    expect(pageEvaluate).not.toHaveBeenCalled();
    expect(locatorEvaluate.mock.calls[0][0].toString()).toBe('((el) => el.textContent\n)');
    expect(response.result()).toContain('hello');
  });

  it('wraps a bare page expression into a function', async () => {
    await evaluateTool.handle(mockContext, { function: 'document.title' }, response);

    expect(pageEvaluate.mock.calls[0][0].toString()).toBe(`(${toFunctionSource('document.title', false)}\n)`);
    expect(response.code()).toContain('document.title');
  });

  it('wraps a bare element expression so it can reference element', async () => {
    const locatorEvaluate = vi.fn().mockResolvedValue('hello');
    mockTab.refLocator.mockResolvedValue({
      evaluate: locatorEvaluate,
      _resolveSelector: async () => ({ resolvedSelector: 'internal:role=button' }),
    });

    await evaluateTool.handle(
        mockContext,
        { function: 'element.textContent', element: 'the button', ref: 'e1' },
        response
    );

    // The element case also proves the onElement plumbing picks the (element) form.
    expect(locatorEvaluate.mock.calls[0][0].toString()).toBe(`(${toFunctionSource('element.textContent', true)}\n)`);
  });

  it('emits replay code that evaluates the function in the browser exactly like the tool does', async () => {
    const browser = await chromium.launch();
    try {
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
        // A trailing line comment must not swallow a closing parenthesis.
        { params: { function: '(() => document.title) // trailing' }, expected: 'Replay' },
        // A comma expression evaluates to its last function; it is not split into arguments.
        { params: { function: '() => 1, () => 2' }, expected: 2 },
        // `.bind(document)` has to run in the browser, where `document` exists.
        { params: { function: 'function read() { return this.title; }.bind(document)' }, expected: 'Replay' },
        // Quotes, backslashes and template placeholders survive quoting.
        { params: { function: '() => "it\'s" + "\\\\" + `${1}`' }, expected: 'it\'s\\1' },
        // Playwright calls the function with its (undefined) argument; replay must too.
        { params: { function: 'function () { return arguments.length; }' }, expected: 1 },
        { params: { function: 'function (arg) { return arg === undefined && arguments.length; }' }, expected: 1 },
        { params: { function: 'element.textContent', ...onButton }, expected: 'Press' },
        { params: { function: '(el) => el.id', ...onButton }, expected: 'target' },
        { params: { function: '(el) => el.id // trailing', ...onButton }, expected: 'target' },
        { params: { function: '(el) => 1, (el) => el.id', ...onButton }, expected: 'target' },
        { params: { function: 'function (el) { return `${this.title}:${el.id}`; }.bind(document)', ...onButton }, expected: 'Replay:target' },
        // A locator passes the element and the (undefined) argument.
        { params: { function: 'function () { return arguments.length; }', ...onButton }, expected: 2 },
        { params: { function: 'function (el, arg) { return `${el.id}:${arg}:${arguments.length}`; }', ...onButton }, expected: 'target:undefined:2' },
      ];
      for (const { params, expected } of cases) {
        const result = new Response(mockContext, 'browser_evaluate', {});
        await evaluateTool.handle(mockContext, params, result);
        expect(result.isError(), params.function).toBeFalsy();
        expect(result.result(), params.function).toBe(JSON.stringify(expected, null, 2));

        const code = result.code();
        const replayed = await new AsyncFunction('page', `return ${code.replace(/;$/, '')}`)(page);
        expect(replayed, `${params.function}\n${code}`).toEqual(expected);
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

      // Replay must not route the source through the page's eval more often
      // than the tool does: an extra globalThis.eval was visible to page hooks.
      const countingEval = '<script>window.evalCount = 0; window.originalEval ??= window.eval; window.eval = function (source) { window.evalCount++; return window.originalEval(source); };</script>';
      await page.setContent(countingEval);
      const live = new Response(mockContext, 'browser_evaluate', {});
      await evaluateTool.handle(mockContext, { function: '() => window.evalCount' }, live);
      expect(live.result()).toBe('1');
      await page.setContent(countingEval);
      expect(await new AsyncFunction('page', `return ${live.code().replace(/;$/, '')}`)(page), live.code()).toBe(1);
    } finally {
      await browser.close();
    }
  });

  it('wraps an object literal expression without it parsing as a block', async () => {
    await evaluateTool.handle(mockContext, { function: '{ title: document.title }' }, response);

    expect(pageEvaluate.mock.calls[0][0].toString()).toBe(`(${toFunctionSource('{ title: document.title }', false)}\n)`);
  });
});

describe('toFunctionSource', () => {
  const functionSources = [
    '() => 2 + 2',
    '() => { return 2 + 2; }',
    '(element) => element.textContent',
    '(a, b) => a + b',
    'element => element.textContent',
    '_ => 1',
    '$el => $el.id',
    'async () => await fetch("/x")',
    'async (element) => element.id',
    'async(element) => element.id',
    'function () { return 1; }',
    'function named() { return 1; }',
    'async function () { return 1; }',
    '  \n () => 1',
    '// pick the title\n() => document.title',
    '/* pick the title */ () => document.title',
    '({ a = (1, 2) }) => a',
    '(a = ") => x") => a',
    // Function literals inside grouping parentheses: wrapping these would make
    // the tool return a function value, which serializes to `undefined`.
    '(() => document.title)',
    '( () => document.title )',
    '((element) => element.textContent)',
    '(function () { return document.title; })',
    '(async () => document.title)',
    '((() => 1))',
    '(\n  () => document.title\n)',
    '(() => document.title) // trailing',
    // Comments the scanner has to step over rather than count as parentheses.
    'async /*c*/ () => document.title',
    'async\n// why\n() => 1',
    '(a /* ) */) => document.title',
    "(a /* don't */) => document.title",
    '(\n  a, // one )\n  b\n) => document.title',
    'async /*c*/ function () { return 1; }',
    // Parameter lists whose brackets hide inside a regex or a nested template.
    '(a = /[)]/) => document.title',
    '(a = `${`)`}`) => document.title',
    // Non-ASCII parameter names are still parameter names.
    'é => document.title',
    'ünnamed => document.title',
  ];

  for (const source of functionSources) {
    it(`leaves the function form ${JSON.stringify(source)} untouched`, () => {
      expect(toFunctionSource(source, false)).toBe(source);
      expect(toFunctionSource(source, true)).toBe(source);
    });
  }

  const expressionSources = [
    'document.title',
    '2 + 2',
    'window.location.href',
    '(a + b)',
    '(1, 2)',
    '{ a: 1 }',
    'functionally.named.thing',
    'asyncThing.value',
    'async',
    'document.querySelectorAll("a").length',
  ];

  for (const source of expressionSources) {
    it(`wraps the expression ${JSON.stringify(source)}`, () => {
      expect(toFunctionSource(source, false)).toBe(`() => (\n${source}\n)`);
      expect(toFunctionSource(source, true)).toBe(`(element) => (\n${source}\n)`);
    });
  }

  it('drops a trailing semicolon so the expression stays an expression', () => {
    expect(toFunctionSource('document.title;', false)).toBe('() => (\ndocument.title\n)');
    expect(toFunctionSource('document.title ; ', false)).toBe('() => (\ndocument.title\n)');
  });

  it('keeps a trailing line comment from swallowing the closing paren', () => {
    const wrapped = toFunctionSource('document.title // the title', false);

    expect(wrapped).toBe('() => (\ndocument.title // the title\n)');
    expect(() => new Function(`return ${wrapped}`)).not.toThrow();
  });

  it('rejects an empty expression instead of emitting broken source', () => {
    for (const empty of ['', '   ', '\n', ';', ' ;; '])
      expect(() => toFunctionSource(empty, false)).toThrow(/empty/);
  });

  it('produces parseable source for every wrapped expression', () => {
    for (const source of expressionSources) {
      for (const onElement of [false, true])
        expect(() => new Function(`return ${toFunctionSource(source, onElement)}`)).not.toThrow();
    }
  });
});

describe('browser_evaluate element pairing', () => {
  const schema = evaluateTool.schema.inputSchema;

  it('requires element and ref together, so a lone ref cannot fall back to page scope', () => {
    expect(schema.safeParse({ function: 'document.title' }).success).toBe(true);
    expect(schema.safeParse({ function: 'element.id', element: 'the button', ref: 'e1' }).success).toBe(true);
    expect(schema.safeParse({ function: 'element.textContent', ref: 'e1' }).success).toBe(false);
    expect(schema.safeParse({ function: 'element.id', element: 'the button' }).success).toBe(false);
  });
});
