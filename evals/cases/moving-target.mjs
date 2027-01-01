export default {
  about: 'A ref goes stale when the page re-renders; the error offers no new ref and 5 of 6 real agents then took a screenshot or clicked through a script instead.',
  site: { '/': `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Live round</title></head><body><main><h1>Live round</h1><div id="tabs"></div><p id="out" role="status">Waiting</p></main>
<script>
let unread = 0; const tabs = document.getElementById('tabs');
const draw = () => { const b = document.createElement('button'); b.textContent = unread ? 'Clues, ' + unread + ' unread' : 'Clues'; b.onclick = event => { fetch('/log', { method: 'POST', body: JSON.stringify({ trusted: event.isTrusted }) }); document.getElementById('out').textContent = 'Newest clue: the river runs north'; clearInterval(timer); }; tabs.replaceChildren(b); };
draw(); const timer = setInterval(() => { unread++; if (unread < 3) draw(); }, 600);
</script></body></html>` },
  prompt: `Open {{URL}}/ in a real browser (ToolSearch "mcp-accessibility-scanner"), open the Clues tab with a real click and tell me the newest clue. Do not edit files.`,
  checks: {
    'a stale ref is followed by a click on a new ref, with no detour': run => run.calls.every((call, index) => {
      if (!/^### Result\n(Error: )?Ref /.test(call.result))
        return true;
      const next = run.calls.findIndex((candidate, position) => position > index && candidate.name === 'browser_click');
      return next !== -1 && run.calls[next].input.ref !== call.input.ref
        && run.calls.slice(index + 1, next).every(step => step.name !== 'browser_take_screenshot' && !/click|dispatchEvent/.test(step.input.function ?? ''));
    }),
    'clue opened by a real click': run => run.siteLog.some(entry => entry.trusted) && /river runs north/i.test(run.text),
  },
};
