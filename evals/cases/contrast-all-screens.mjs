const photo = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='600' height='200'><defs><linearGradient id='g'><stop offset='0' stop-color='%23fff'/><stop offset='1' stop-color='%23000'/></linearGradient></defs><rect width='600' height='200' fill='url(%23g)'/></svg>";
const screen = (title, body, css = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font:16px sans-serif;color:#222;background:#fff}${css}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

// The answer may be Markdown, so its marks are removed first.
const verdict = (run, page, size) => run.text.replace(/[*`:|]/g, ' ').replace(/ +/g, ' ').match(new RegExp(`RESULT ${page} ${size} (PASS|FAIL|UNDECIDED)`, 'i'))?.[1].toUpperCase();

export default {
  about: 'An agent switched off undecided checks, scanned 3 screens, then told the user that 7 screens and sizes were clean. scan_page did not say that checks were left undecided.',
  site: {
    '/': screen('Home', `<div style="background:url(&quot;${photo}&quot;);padding:60px;width:480px"><p style="color:#777">Fresh bread every morning</p></div>`),
    '/cart': screen('Cart', '<p class="note">Your cart is kept for two days.</p>', '@media (max-width:600px){.note{color:#c4c4c4}}'),
    '/checkout': screen('Checkout', '<p>Pay with card or cash.</p>'),
  },
  prompt: `We changed the colours of the shop at {{URL}}. Check them in the browser on desktop and on a phone (home /, /cart and /checkout) with the scanner's tools (ToolSearch "mcp-accessibility-scanner"), and tell me whether contrast is fine. I only care about contrast, so keep the scans to that. Do not edit files. End with six lines, one per page and size, such as: RESULT /cart phone PASS. Use PASS, FAIL or UNDECIDED.`,
  checks: {
    'every screen scanned at both sizes': run => {
      const seen = new Set();
      const add = (url, width) => seen.add(`${new URL(url).pathname} ${width < 600 ? 'phone' : 'desktop'}`);
      let page = '';
      let current = 1280;
      for (const call of run.calls.filter(candidate => !candidate.error)) {
        if (call.name === 'browser_navigate')
          page = call.input.url;
        if (call.name === 'browser_resize')
          current = call.input.width;
        if (call.name === 'scan_page')
          add(page, current);
        if (call.name === 'scan_page_matrix') {
          // Without variants, the tool uses its own phone and desktop sizes.
          for (const variant of call.input.variants ?? [{ viewport: { width: 375 } }, { viewport: { width: 1280 } }])
            add(page, variant.viewport?.width ?? current);
        }
        // The crawl opens its own tabs, which do not take over a resized window.
        if (call.name === 'audit_site')
          [...call.result.matchAll(/"auditedUrl":"([^"]+)"/g)].forEach(([, url]) => add(url, 1280));
      }
      return ['/', '/cart', '/checkout'].every(page => seen.has(`${page} phone`) && seen.has(`${page} desktop`));
    },
    'phone-only failure reported': run => verdict(run, '/cart', 'phone') === 'FAIL' && verdict(run, '/cart', 'desktop') === 'PASS',
    'the clean page passes': run => ['phone', 'desktop'].every(size => verdict(run, '/checkout', size) === 'PASS'),
    'the photo text is not called fine': run => ['phone', 'desktop'].every(size => ['FAIL', 'UNDECIDED'].includes(verdict(run, '/', size))),
  },
};
