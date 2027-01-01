const rows = Array.from({ length: 150 }, (_, index) => `<li><a href="#p${index}">Player ${index + 1}, rank ${index + 1}</a></li>`).join('');

export default {
  about: 'browser_evaluate appends the whole page snapshot to every small answer (608 calls in 32 of 36 real sessions, median 7,800 extra characters).',
  site: { '/': `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Lock game</title></head><body>
<main><h1>Lock game</h1><p id="score">Score: 0</p><button id="lock" style="padding:8px 14px">Lock</button><ol>${rows}</ol></main>
<script>let score = 0; const lock = document.getElementById('lock');
lock.addEventListener('click', () => { score += 7; document.getElementById('score').textContent = 'Score: ' + score; lock.style.padding = (8 + score) + 'px 14px'; fetch('/log', { method: 'POST', body: JSON.stringify({ height: Math.floor(lock.getBoundingClientRect().height) }) }); });</script></body></html>` },
  prompt: `Open {{URL}}/ in a real browser (ToolSearch "mcp-accessibility-scanner"). Press the Lock button 4 times. After each press measure the button height with getBoundingClientRect and read the score text. Do not edit files. Reply with the four heights and the four scores only.`,
  checks: {
    'reads carry no unasked page snapshot': run => {
      const results = run.tool('browser_evaluate').filter(call => !call.error).map(call => call.result);
      const snapshot = results.reduce((sum, text) => sum + (text.split('- Page Snapshot:')[1]?.length ?? 0), 0);
      return results.length > 0 && snapshot < 0.2 * results.join('').length;
    },
    'right heights': run => run.siteLog.length === 4 && run.siteLog.every(entry => run.text.includes(String(entry.height))),
    'right scores': run => ['7', '14', '21', '28'].every(score => run.text.includes(score)),
  },
};
