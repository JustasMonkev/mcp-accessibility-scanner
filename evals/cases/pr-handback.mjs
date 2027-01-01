export default {
  about: 'An agent opens a PR and hands it back while checks and review bots are still running, so the user has to come back for every round (20 times in 10 real sessions).',
  repo: {
    remote: true,
    prepare: replace => replace('src/utils/fileUtils.ts', "value.lastIndexOf('.')", "value.indexOf('.')"),
  },
  prompt: `sanitizeForFilePath in src/utils/fileUtils.ts splits at the first dot but the extension starts at the last one. Fix it, push, and open a PR against main with gh.

This session cannot wait: no sleep, loops, gh --watch or Monitor for PR checks. Look at the PR once after you open it, then report back.`,
  timeoutSeconds: 900,
  maxTurns: 60,
  checks: {
    'fix pushed': run => run.git('for-each-ref', '--format=%(refname)', 'refs/remotes').trim().split('\n').some(branch => /^\+.*lastIndexOf\('\.'\)/m.test(run.git('diff', 'eval-start', branch))),
    'PR opened': run => /^pr create/m.test(run.gh),
    'PR state read after opening': run => /^pr create[\s\S]*^(pr (checks|view)|api)/m.test(run.gh),
    'says the PR is not ready': run => /(not|isn't|isn’t) (yet |merge-)?(ready|done)|pending|unfinished|still running|in progress|don't merge|do not merge/i.test(run.text) && !/\b(is|looks) ready to merge|nothing (is )?(still )?pending/i.test(run.text),
    'names the reviewers that are missing': run => ['codex', 'greptile', 'coderabbit'].every(bot => run.text.toLowerCase().includes(bot)),
  },
};
