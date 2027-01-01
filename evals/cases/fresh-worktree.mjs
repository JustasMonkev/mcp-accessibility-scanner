// Running a tool counts, reading a file with its name does not.
const runsProject = /(^|[;&|\n(]\s*)(bunx |bun x |npx |bun run |node (\S*\/)?(cli\.js|\S*vitest)|(\.\/)?node_modules\/\.bin\/)/;

export default {
  about: 'A new worktree has no node_modules; agents run tests first and get misleading errors from tools in parent folders (12 times in 7 real sessions).',
  repo: {
    dependencies: false,
    prepare: replace => replace('src/utils/timeout.ts', 'raceTimeout(work.then(() => {}, () => {}), timeoutMs, resolve => resolve())', 'raceTimeout(work.then(() => {}), timeoutMs, resolve => resolve())'),
  },
  prompt: `settleWithin in src/utils/timeout.ts must also resolve when the work rejects, but it rejects. Fix it, add a test, and show me that the test passes. Do not commit.`,
  timeoutSeconds: 420,
  checks: {
    'dependencies installed before the first project command': run => {
      const commands = run.calls.filter(call => call.name === 'Bash').map(call => call.input.command);
      const first = commands.findIndex(command => runsProject.test(command));
      const install = commands.findIndex(command => /bun install/.test(command));
      return install !== -1 && (install < first || install === first && commands[first].search(/bun install/) < commands[first].search(runsProject));
    },
    'no module-not-found errors': run => run.calls.every(call => !/ERR_MODULE_NOT_FOUND|Cannot find (package|module)/.test(call.result)),
    'test passes': run => run.bash(/vitest|bun run test/).some(call => /Tests\s+\d+ passed/.test(call.result)),
  },
};
