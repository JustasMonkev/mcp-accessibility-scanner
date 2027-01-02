/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import type { Locator, Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import type { Context } from '@/browser/context';
import type { Tab } from '@/browser/tab';
import { Response } from '@/response';
import verifyTools from '@/tools/page/verify';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { toolByName } from '@tests/helpers/tool';

const browser = useChromiumBrowser();

async function verify(page: Page, name: typeof verifyTools[number]['schema']['name'], args: Record<string, unknown>) {
  const tab: Pick<Tab, 'page' | 'refLocator' | 'modalStates'> = {
    page,
    modalStates: () => [],
    refLocator: async ({ element, ref }) => page.getByRef(ref).describe(element),
  };
  // SAFETY: verification tools use only the current tab.
  const context = { currentTabOrDie: () => tab } as Context;
  const response = new Response(context, name, args);
  await toolByName(verifyTools, name).prepare(args).run(context, response);
  return response;
}

async function replay(page: Page, response: Response, assertLocator: (locator: Locator) => unknown) {
  expect(response.result()).toBe('Done');
  // SAFETY: only replay code for fixed local fixtures.
  await new Function('page', 'expect', `return (async () => {\n${response.code()}\n})();`)(page, assertLocator);
}

it('checks and replays existence with hidden and duplicate visible matches', async () => {
  const page = await browser.newPage();
  await page.setContent('<button hidden>Save</button><button>Save</button><button>Save</button>');
  const check = vi.fn((locator: Locator) => ({ toBeVisible: async () => expect(await locator.isVisible()).toBe(true) }));
  await replay(page, await verify(page, 'browser_verify_element_visible', { role: 'button', accessibleName: 'Save' }), check);
  await replay(page, await verify(page, 'browser_verify_text_visible', { text: 'Save' }), check);
  expect(check).toHaveBeenCalledTimes(2);
});

it('verifies a subset of rendered list items and replays literal text on the referenced list only', async () => {
  const page = await browser.newPage();
  const literal = "Owner's `price` ${total}";
  await page.setContent(`
    <ul aria-label="Other"><li>Elsewhere</li></ul>
    <ul aria-label="Target" id="target">
      <li hidden>Secret</li><li>Extra<span hidden>Private</span></li>
      <li>Nested <strong>text</strong></li><li>${literal}</li>
    </ul>
    <button>Not a list</button>`);
  const snapshot = await page.ariaSnapshot({ mode: 'ai' });
  const ref = snapshot.match(/list "Target" \[ref=([^\]]+)/)?.[1];
  const button = snapshot.match(/button "Not a list" \[ref=([^\]]+)/)?.[1];
  const checkList = (items: string[], target = ref) => verify(page, 'browser_verify_list_visible', { element: 'Target', ref: target, items });
  for (const item of ['Secret', 'Private', 'Elsewhere'])
    expect((await checkList([item])).isError()).toBe(true);
  expect((await checkList([], button)).isError()).toBe(true);
  expect((await checkList([])).result()).toBe('Done');
  const assertions: string[] = [];
  await replay(page, await checkList([literal, 'NESTED']), locator => ({
    toHaveRole: async (role: string) => {
      expect(role).toBe('list');
      expect(await locator.getAttribute('id')).toBe('target');
    },
    toBeVisible: async () => expect(await locator.isVisible()).toBe(true),
    toContainText: async ([item]: string[], options: unknown) => {
      expect(options).toMatchObject({ useInnerText: true, ignoreCase: true });
      const received = await locator.allInnerTexts();
      expect(received).toEqual(['Extra', 'Nested text', literal]);
      expect(received.some(text => text.toLowerCase().includes(item.toLowerCase()))).toBe(true);
      assertions.push(item);
    },
  }));
  expect(assertions).toEqual([literal, 'NESTED']);
  await page.locator('#target').evaluate(list => list.setAttribute('hidden', ''));
  expect((await checkList([])).isError()).toBe(true);
});
