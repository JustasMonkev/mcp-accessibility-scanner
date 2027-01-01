## Before you commit

- Before every commit, do the `pre-push-review` skill (`.codex/skills/pre-push-review/SKILL.md`) on your diff. Do it for small changes too, and for code that someone else calls finished. Passing tests do not replace it: most bugs that reviewers found here were in changes with green tests.
- When you change a tool, an option, a limit or an output line, search `SKILL.md`, `skills/` and `README.md` for the old value. Update the first two in the same commit, and tell the user what `README.md` needs.
- Before editing `README.md`, ask the user for permission and wait for explicit approval unless they already requested or approved that edit.
- Do not rename the published package, binary name, or exported tool names unless explicitly requested.
- Prefer editing source files in `src/`; do not hand-edit generated files in `lib/`.
- Keep output and report paths compatible with the current README and CLI expectations.
- Avoid introducing ignored or generated artifacts into version control; `.gitignore` already excludes `lib/`, `coverage/`, Playwright reports, and similar outputs.

## Commands

- Bun 1.5.0 installs dependencies and runs the package scripts; `bun.lock` is the only lockfile. Node.js is still required: the build, the checks and `bun run test` run on it.
- Install dependencies: `bun install --frozen-lockfile`. A new git worktree has none: install and build there before you run anything else.
- Build: `bun run build` (`tsc`, then `scripts/rewrite-import-aliases.mjs` rewrites each alias in `lib/` to the relative `.js` path Node.js loads; never run `tsc` alone to produce `lib/`)
- Lint: `bun run lint`
- Test: `bun run test` (Vitest on Node.js; `bun test` without `run` is Bun's own runner, which this repository does not use)
- Test on Bun: `bun run test:bun`
- Static checks and their tests: `bun run check`, `bun run test:scripts`
- Knip: `bun run knip`
- Coverage: `bun run test:coverage`
- Docker smoke test: `bun run test:docker`
- Tool latency benchmark: `bun run bench` (see the Benchmarking section of `README.md`; build first, and compare revisions with `bun run bench:compare`)
- Run only one full test suite at a time on a computer, across all worktrees and agents. On macOS use `lockf -k /tmp/mcp-a11y-full-tests.lock bun run test`, which waits for its turn. Run it in the background if your shell has a short command timeout.
- For a quiet run on macOS (efficiency cores, one browser suite at a time): `taskpolicy -b bunx vitest run --maxWorkers=1 --maxConcurrency=2 --expect.poll.timeout=10000 <test files>`. It is slower, so pass only the files you need.
- Prefer targeted validation first, then broader checks if needed.
- When touching build, lint, or test behavior, run the relevant package script before finalizing.

## Where things are

- This repository is a Node.js + TypeScript MCP server for automated accessibility scanning and browser automation.
- Runtime entrypoints are `cli.js` for the published CLI and `src/index.ts` / `src/program.ts` for source-level behavior.
- Built output lives in `lib/` and should be treated as generated artifacts.
- `src/tools/`: MCP tool implementations: `audits/` (accessibility scans and audits, with `audits/interaction/` for caller-defined scenarios), `page/` (page interaction and inspection), `session/` (browser, tab, session and install control); `tool.ts` is shared by all of them, and `src/tools.ts` lists them.
- `src/browser/`: browser lifecycle: context factory, browser sessions, context, tabs, session log and input recording.
- `src/webmcp.ts`: discovery and calls of the WebMCP tools a page registers.
- `src/mcp/`: MCP transport/server helpers.
- `src/extension/` and `src/vscode/`: editor/extension integration code.
- `src/utils/`: shared utilities, with `url/` for URL helpers and `crawl/` for the `audit_site` crawl helpers.
- Accessibility behavior centers around Axe + Playwright integrations in `src/tools/audits/axe.ts`, `src/tools/audits/auditSite.ts`, `src/tools/audits/auditKeyboard.ts`, and related helpers.
- `tests/` mirrors `src/`: `tools/`, `browser/` (with `launch/`, `cdp/` and `recording/`), `mcp/`, `webmcp/`, `utils/` (with `url/` and `crawl/`), `vscode/`, `extension/`, `program/` and `networkPolicy/` for the root modules with several test files, `helpers/` for shared test helpers, and `tooling/` for bench and harness scripts.
- `evals/`: real Claude Code sessions that replay past agent mistakes and score them. After changing a tool description, a skill or this file, tell the user which cases it touches and ask before you run them: each run starts real Claude sessions on their subscription (`evals/README.md`).
- Playwright is the `playwright-core` package; there is no `playwright` package here. Its code is bundled, so search `node_modules/playwright-core/lib/coreBundle.js`; `lib/client/` and `lib/server/*.js` sources do not exist. Node looks for the package from the script file's folder, so a scratch script outside the repository needs `createRequire('<repo>/package.json')('playwright-core')`.
- TypeScript config is driven by `tsconfig.json` and `tsconfig.all.json`. Vitest, editors and type-aware lint read the import aliases from these configs. `tests/tsconfig.json` selects `tsconfig.all.json` for the tests.

## Code and tests

- Keep changes focused and minimal; fix root causes instead of layering workarounds.
- Reuse existing helpers before introducing new abstractions.
- Match the existing TypeScript and ESM style already used in `src/`.
- TypeScript files in `src/` and `tests/` import each other through an alias, without a file extension: `@/` is `src/`, `@tests/` is `tests/`, and `@root/` is a declaration file in the repository root (`@root/config` is `config.d.ts`). Lint rejects a relative `.js` or `.ts` import there (`no-restricted-imports`).
- Keep a relative path with its extension for JSON and `.mjs` imports, and in every file Node.js runs as written: `scripts/`, `bench/`, `.codex/`, `tools/oxlint/` and the root `cli.js`, `index.js` and `index.d.ts`.
- Use named Playwright type imports (e.g. `Page`, `Browser`, `Request`, `Response`); never use namespace-qualified Playwright types like `playwright.Page` (enforced by `anti-slop/no-playwright-namespace-types`).
- Use descriptive identifier and callback parameter names in `src/` (e.g. `candidate => ...`, not `c => ...`; enforced by `id-length`).
- Use nearby Vitest coverage when adding or changing behavior that is already tested.
- Never assert elapsed real time in a test: it fails on slow CI. Use fake timers, or assert the order of events.

## Pull requests

- Before opening a PR, run the `/trim-diff` skill (`~/.claude/skills/trim-diff/SKILL.md`) on the whole branch diff against `origin/main`, then commit the cuts that pass its retest. If it is not installed, remove redundant checks, one-use helpers and duplicate tests yourself, then rerun the affected checks.
- Write the body of every new PR with the `/pr` skill (`~/.claude/skills/pr/SKILL.md`). If it is not installed, use its three sections: `## Summary` (a small diagram, diff sketch or tree), `## Evidence` (before and after output) and `## Merge Danger` (one-way or two-way door, and blast radius). When editing the body of an open PR, keep the blocks Greptile and CodeRabbit added.
- Opening a PR does not finish the task. While anything is pending, do not call the PR ready, name the checks and which of the three review bots below have not answered yet, and keep watching it if you have a tool for that. Handle every comment from Codex (`chatgpt-codex-connector`), Greptile (`greptile-apps`) and CodeRabbit (`coderabbitai`) until the user can merge. Include findings that appear only in a review body, a PR comment or the PR description.
- Handle Codex first, then Greptile, then CodeRabbit. If one is unavailable (failed or skipped review, usage or review limit, or no review within 20 minutes of a push), do not wait for it or retrigger it. Continue with the next one and tell the user which bot did not review the final commit.
- Check each bot finding against the current code. If it is right, fix the root cause and add a test when behavior changes. Push the fixes together, because every push starts new reviews. Then reply in each thread with `Fixed in <commit>`, what changed and which test covers it, and resolve the thread. If a finding is wrong or already fixed, reply with the evidence and resolve it. Answer findings without a thread in one PR comment.
- If a correct finding needs a `README.md` edit, work that belongs in a separate PR or a product decision, say so in the thread, leave it open and ask the user. If the bots still report new findings after three rounds of fixes, stop and ask the user whether to continue.
- After each push, wait for the available bots to review the head commit and check again. Codex and CodeRabbit edit their first comment instead of posting a new one. The PR is ready when every bot finding is answered, no bot thread is open, and each check either passes or has a PR comment showing its failure is unrelated. CI does not run on `main`, so show that by reproducing the failure on `origin/main`, or by naming its cause or why the diff cannot reach the failing code. The same failure on another PR supports this but is not enough alone. Then tell the user; do not merge it yourself.
