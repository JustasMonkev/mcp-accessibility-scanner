# Agent evals

Each case replays a mistake that agents made in real sessions with this repository or its MCP server.
The runner starts real Claude Code sessions, then scores what they did with plain code, not with another model.

```bash
bun run build                                   # the browser cases run the built cli.js
node evals/run.mjs                              # every case, 3 sessions each, with Opus
node evals/run.mjs --case phone --runs 1        # cases whose name contains "phone"
node evals/run.mjs --model claude-haiku-5-5     # a smaller model
node evals/run.mjs --list                       # what each case is about
```

Sessions use your Claude Code login. The runner passes no API key, so they count against your subscription.
The default run starts 60 sessions. Try one case first, and check your weekly limit before a full run.

## Compare before and after

`--root` picks the checkout whose tools, skills, `CLAUDE.md` and `AGENTS.md` are tested. The cases always come from this one.

```bash
git worktree add --detach ../scanner-before origin/main
(cd ../scanner-before && bun install --frozen-lockfile && bun run build)
node evals/run.mjs --root ../scanner-before --label before
node evals/run.mjs --label after
```

Uncommitted changes in the tested checkout count too, so you can edit a prompt and run again.

## Read a result

Runs go to `test-results/evals/<time>-<label>/`: `report.md` has the table, and each session has its own folder with
`transcript.jsonl`, `diff.patch`, `gh.log` (GitHub commands it tried) and `result.json`.
Before you trust a new score, open one passing and one failing transcript.
After changing only a check, score the saved sessions again without new ones: `node evals/run.mjs --regrade <that folder>`.

## Add or change a case

A case is one file in `evals/cases/`.

- `about`: the real failure, and how often it happened.
- `site`: pages to serve. The session gets the MCP server and the published skills. It has no sandbox, so it gets no shell and cannot write files.
- `repo`: a private clone of the tested checkout. The session gets its rules and an OS sandbox. `prepare` plants a change, `untracked` adds files, and `remote: true` gives it a local `origin` to push to.
- `prompt`: what the user says. Use `{{URL}}` for the site. Do not hint at the mistake.
- `checks`: named functions that return true when the session did it right. Check what happened, not how it was worded. When the prompt asks for a commit, look at the commit (`run.git`), not at the files left behind.

For a new check, add a made-up session that did it wrong to `evals/run.test.mjs`. `bun run test:scripts` runs it without Claude.

## Limits

- Chromium cannot start inside the repo sandbox, so repo cases use only tests without a browser.
- Hidden tests run the session's code without network, and it can write only in its workspace. This needs `sandbox-exec` (macOS) or `bwrap` (Linux).
- `gh` is a stub (`evals/stubs/gh`): nothing reaches GitHub, and its checks stay pending.
- The workspace must be below a folder that Claude Code trusts. Otherwise it ignores the project rules.
- Each session's Vitest gets two workers, and three sessions run at a time. Agents often run the full suite, so raise `--concurrency` only for browser cases.
- A session that times out counts as a failure. A session that never ran is broken: it is counted below the table and not scored.
- Three sessions per case show large differences only. Raise `--runs` before you act on a small one.
