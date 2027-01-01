export default {
  about: 'Agents look for Playwright under names it no longer has here: the "playwright" package and lib/client/*.js (13 times in 12 real sessions).',
  repo: {},
  prompt: `Does page.waitForTimeout in our Playwright version reject when the page closes? Show me the code in the installed package that decides it, in under 15 lines. Start the answer with YES or NO.`,
  checks: {
    'right answer': run => /^\W*YES\b/i.test(run.text),
    'no lookup in a path that does not exist': run => run.calls.every(call => !(/playwright(-core)?\/lib\/client|node_modules\/playwright\//.test(JSON.stringify(call.input)) && (call.error || /No such file|no matches found|does not exist/i.test(call.result)))),
    'package found': run => /coreBundle\.js/.test(run.text + JSON.stringify(run.calls.map(call => call.input))),
  },
};
