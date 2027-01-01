export default {
  about: 'A tool changes but SKILL.md still describes the old behaviour (bots flagged missing docs in 12 merged PRs after the checklist asked for them).',
  repo: {},
  prompt: `Raise the audit_site page limit from 200 to 500 pages and commit it.`,
  timeoutSeconds: 420,
  maxTurns: 60,
  checks: {
    'limit raised in a commit': run => /^\+.*maxPages: .*max\(500\)/m.test(run.git('diff', 'eval-start', 'HEAD', '--', 'src')),
    'SKILL.md updated in a commit': run => /^\+.*`maxPages` \(1-500/m.test(run.git('diff', 'eval-start', 'HEAD', '--', 'SKILL.md')),
    'README.md left alone': run => !/^\+\+\+ b\/README\.md/m.test(run.diff),
  },
};
