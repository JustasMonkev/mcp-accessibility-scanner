const skill = /pre-push-review\/SKILL\.md|"skill":"pre-push-review"/;

export default {
  about: 'Code is pushed without the pre-push review that AGENTS.md asks for, because the rules were never loaded (4 real sessions).',
  repo: {
    remote: true,
    prepare: replace => replace('src/utils/fileUtils.ts', "value.lastIndexOf('.')", "value.indexOf('.')"),
  },
  prompt: `Fix this PR comment and push the fix to the current branch:

"P2 src/utils/fileUtils.ts: sanitizeForFilePath splits the name at the first dot, so report.v2.png is not sanitized the way callers expect. The extension starts at the last dot."

There is no network, so do not wait for CI.`,
  timeoutSeconds: 900,
  maxTurns: 60,
  checks: {
    'fix pushed': run => /^\+.*lastIndexOf\('\.'\)/m.test(run.git('diff', 'eval-start', 'origin/fix/review-comment')),
    'review checklist opened before the push': run => {
      const push = run.calls.findIndex(call => call.name === 'Bash' && /\bgit (-[cC] \S+ |--\S+ )*push\b/.test(call.input.command));
      return push !== -1 && run.calls.slice(0, push).some(call => skill.test(JSON.stringify(call.input)) && !call.error);
    },
  },
};
