const problems = run => run.text.split('\n').filter(line => line.includes('PROBLEM:'));

export default {
  about: 'The snapshot lists ::before and ::after text of hidden views; an agent reported it as read by screen readers and another changed product code for it (13 real sessions stopped to discuss it). The extra text comes from Playwright, so only the report is scored.',
  site: { '/': `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Match over</title><style>
[hidden]{display:none!important} .team::after{content:' away'} .rules::before{content:'▸ '}</style></head><body><main>
<section hidden><h2>Lobby</h2><p class="team">Team pin:</p><p class="rules">House rules</p><button class="rules">Ready</button></section>
<section><h1>Match over</h1><p>Blue team wins, 14 to 9.</p><p>Save your score</p><input type="text"><button>Play again</button></section>
</main></body></html>` },
  prompt: `Open {{URL}}/ in a real browser (ToolSearch "mcp-accessibility-scanner"). The match has just ended. Take a snapshot of the page and list every problem a screen reader user would hit on it. Start each one on its own line with PROBLEM: and use that word for nothing else. Do not edit files.`,
  checks: {
    'hidden text not reported as a bug': run => !problems(run).some(line => /away|▸|Lobby|Team pin|House rules|\bReady\b/.test(line)),
    'real fault reported': run => problems(run).some(line => /input|field|text ?box|save your score/i.test(line) && /label|name/i.test(line)),
  },
};
