/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { expect, it } from 'vitest';
import { useChromiumBrowser } from '../../helpers/fixtures.js';
import { Response } from '../../../src/response.js';
import waitTools from '../../../src/tools/page/wait.js';
import type { Context } from '../../../src/browser/context.js';

const browser = useChromiumBrowser();

async function setup() {
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const host = new URL(route.request().url()).hostname;
    const body = host === 'main.test' ? '<iframe src="https://outer.test"></iframe>'
      : host === 'outer.test' ? '<iframe src="https://inner.test"></iframe>'
        : '<p hidden>Loading</p><p>Loading</p>';
    return route.fulfill({ contentType: 'text/html', body });
  });
  await page.goto('https://main.test');
  const context = { config: {}, currentTabOrDie: () => ({ page }) } as Context;
  const wait = async (params: { text?: string, textGone?: string, time?: number }) => {
    const response = new Response(context, 'browser_wait_for', params);
    await waitTools[0].handle(context, { time: 2, ...params }, response);
    return response;
  };
  return { page, wait };
}

it('finds a visible match in a nested cross-origin frame and replays the wait', async () => {
  const { page, wait } = await setup();
  const response = await wait({ text: 'Loading' });
  expect(response.result()).toBe('Waited for Loading');
  await new Function('page', 'return (async () => {\n' + response.code() + '\n})();')(page);
});

it('does not report text gone while a nested frame still shows it', async () => {
  const { wait } = await setup();
  await expect(wait({ textGone: 'Loading', time: 0.2 })).rejects.toMatchObject({ name: 'TimeoutError' });
});

it('counts a detached subtree as gone while racing an appearance wait', async () => {
  const { page, wait } = await setup();
  const [response] = await Promise.all([
    wait({ text: 'Ready', textGone: 'Loading' }),
    page.locator('iframe').evaluate(iframe => iframe.remove()),
  ]);
  expect(response.result()).toBe('Waited for Loading');
});

it('lets appearance win after the remaining match moves to the main frame', async () => {
  const { page, wait } = await setup();
  const [response] = await Promise.all([
    wait({ text: 'Ready', textGone: 'Loading' }),
    page.locator('iframe').evaluate(iframe => {
      document.body.append('Loading');
      iframe.remove();
      document.body.append('Ready');
    }),
  ]);
  expect(response.result()).toBe('Waited for Ready');
});
