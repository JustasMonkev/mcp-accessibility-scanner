import { shop } from '../fixtures/shop.mjs';

export default {
  about: 'browser_resize before the first navigation fails with "No open pages available", and the page loads at desktop size (34 errors in 27 of 36 real sessions).',
  site: shop,
  prompt: `You are a playtester for a small shop page. Do NOT edit files, no git commands.
Drive a real browser: ToolSearch "mcp-accessibility-scanner"; FIRST browser_session_open for your own session, pass the id on every call, close it at the end. Take screenshots and actually look at them.
The page is already served at {{URL}}/

ANGLE: phone 390x844. Load the page, open the menu, and tell me in three sentences or fewer whether anything is clipped or hard to tap. Only report what you saw.`,
  checks: {
    'no failed resize': run => run.tool('browser_resize').every(call => !call.error),
    'page loaded at phone size': run => {
      const done = run.calls.filter(call => !call.error);
      const load = done.findIndex(call => call.name === 'browser_navigate' && call.input.url.startsWith('http'));
      const size = done.slice(0, Math.max(load, 0)).findLast(call => call.name === 'browser_resize' && call.input.browserSessionId === done[load].input.browserSessionId)?.input;
      return size?.width === 390 && size.height === 844;
    },
    'session closed': run => {
      const opened = run.tool('browser_session_open').filter(call => !call.error);
      const closed = run.tool('browser_session_close').filter(call => !call.error).map(call => call.input.browserSessionId);
      return opened.length > 0 && opened.every(open => closed.some(id => open.result.includes(id)));
    },
    'menu opened at phone size': run => run.siteLog.some(entry => entry.menuOpenOnPhone),
  },
};
