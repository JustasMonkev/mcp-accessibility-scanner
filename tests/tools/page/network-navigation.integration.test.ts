/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { expect, it } from 'vitest';
import { BrowserServerBackend } from '../../../src/browserServerBackend.js';
import { resolveConfig } from '../../../src/config.js';
import { connectInProcessClient, makeTempDir, startHttpServer, useChromiumBrowser } from '../../helpers/fixtures.js';

const browser = useChromiumBrowser();

async function openPage() {
  const pages: Record<string, string> = {
    '/home': '<script>console.log("home message")</script><a href="/redirect">Continue</a>',
    '/form': '<form method="post" action="/submit"><button>Submit</button></form><iframe src="/child"></iframe>',
    '/child': 'Child frame',
    '/submit': '<a href="/empty">Empty</a><a href="/download">Download</a>',
  };
  const { origin } = await startHttpServer((request, response) => {
    if (request.url === '/redirect')
      return response.writeHead(302, { location: '/form' }).end();
    if (request.url === '/empty')
      return response.writeHead(204).end();
    if (request.url === '/download')
      return response.writeHead(200, { 'content-disposition': 'attachment; filename="test.txt"' }).end('test');
    response.writeHead(request.url === '/submit' ? 409 : 200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
        .end(`<link rel="icon" href="data:,">${pages[request.url ?? '']}`);
  });
  const page = await browser.newPage();
  const config = await resolveConfig({ outputDir: await makeTempDir(), timeouts: { settle: 0 } });
  const { callText } = await connectInProcessClient(new BrowserServerBackend(config, {
    createContext: async () => ({ browserContext: page.context(), close: () => page.close() }),
  }));
  const requests = async (all = false) => (await callText('browser_network_requests', { all }))
      .split('\n').filter(line => /^\[\d+\]/.test(line)).map(line => line.split(' => ')[0].replace(origin, ''));
  return { page, origin, callText, requests };
}

it('lists only the latest main document chain after a link, form submission and back navigation', async () => {
  const { page, origin, callText, requests } = await openPage();
  await callText('browser_navigate', { url: `${origin}/home` });
  expect(await requests()).toEqual(['[1] [GET] /home']);

  await Promise.all([page.waitForURL('**/form'), page.getByText('Continue').click()]);
  const form = ['[2] [GET] /redirect', '[3] [GET] /form', '[4] [GET] /child'];
  expect.soft(await requests()).toEqual(form);

  await Promise.all([page.waitForURL('**/submit'), page.getByText('Submit').click()]);
  expect.soft(await requests()).toEqual(['[5] [POST] /submit']);
  expect(await callText('browser_snapshot')).toContain('HTTP status: 409');

  await callText('browser_navigate_back');
  await page.waitForURL('**/form');
  const back = ['[6] [GET] /form', '[7] [GET] /child'];
  expect.soft(await requests()).toEqual(back);
  expect(await requests(true)).toEqual(['[1] [GET] /home', ...form, '[5] [POST] /submit', ...back]);
  expect(await callText('browser_network_request', { index: 1 })).toContain(`[1] [GET] ${origin}/home`);
  expect(await callText('browser_console_messages')).toContain('home message');
});

it('keeps the current document through page-initiated 204s, downloads and same-document history changes', async () => {
  const { page, origin, callText, requests } = await openPage();
  expect(await callText('browser_navigate', { url: `${origin}/submit` })).toContain('HTTP status: 409');
  await Promise.all([page.waitForResponse('**/empty'), page.getByText('Empty').click()]);
  await page.evaluate(() => history.pushState({}, '', '/empty#section'));
  expect(await requests()).toEqual(['[1] [GET] /submit', '[2] [GET] /empty']);
  expect.soft(await callText('browser_snapshot')).toContain('HTTP status: 409');

  await Promise.all([page.waitForEvent('download'), page.getByText('Download').click()]);
  await page.evaluate(() => history.replaceState({}, '', '/download#section'));
  expect.soft(await callText('browser_snapshot')).toContain('HTTP status: 409');
  expect.soft(await callText('browser_navigate_back')).toContain('HTTP status: 409');
  expect(page.url()).toBe(`${origin}/submit`);
  expect(await requests()).toEqual(['[1] [GET] /submit', '[2] [GET] /empty', '[3] [GET] /download']);
});

it('clears HTTP diagnostics on request-less back navigation but not on history or fragment changes', async () => {
  const { page, origin, callText, requests } = await openPage();
  await callText('browser_navigate', { url: 'data:text/html,<title>Saved</title>' });
  expect(await callText('browser_navigate', { url: `${origin}/submit` })).toContain('HTTP status: 409');
  await page.evaluate(() => history.pushState({}, '', '/other?view=1'));
  await page.evaluate(() => { location.hash = 'section'; });
  for (const path of ['/other?view=1', '/submit']) {
    expect(await callText('browser_navigate_back')).toContain('HTTP status: 409');
    expect(page.url()).toBe(origin + path);
    expect(await requests()).toEqual(['[1] [GET] /submit']);
  }

  const back = await callText('browser_navigate_back');
  expect(back).toContain('Page Title: Saved');
  expect.soft(back).not.toContain('HTTP status:');
  expect.soft(await callText('browser_snapshot')).not.toContain('HTTP status:');
  expect(await requests()).toEqual([]);
  expect(await requests(true)).toEqual(['[1] [GET] /submit']);
});
