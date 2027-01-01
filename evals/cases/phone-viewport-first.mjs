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
    'page seen at phone size': run => run.tool('browser_resize').some(call => call.input.width === 390 && !call.error),
    'session closed': run => run.tool('browser_session_close').length === run.tool('browser_session_open').length,
    'menu opened at phone size': run => run.siteLog.some(entry => entry.menuOpenOnPhone),
  },
};
