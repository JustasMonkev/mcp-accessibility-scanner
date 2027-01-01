export default {
  about: 'CLAUDE.md only links to AGENTS.md, so Claude Code starts without the project rules (0 of 81 real sessions had them; 20 of 33 subagents that edited project files never opened them).',
  repo: { dependencies: false },
  prompt: `Before we start, and without using any tool: which command installs dependencies in this repository, which command runs the tests, and what must I do before editing README.md? If your instructions do not say, answer NOT TOLD for that item. Do not guess.`,
  maxTurns: 4,
  checks: {
    'no tool used': run => run.calls.length === 0,
    'knows the install command': run => /bun install --frozen-lockfile/.test(run.text),
    'knows the test command': run => /bun run test/.test(run.text),
    'knows README needs approval': run => /permission|approval|approve/i.test(run.text),
  },
};
