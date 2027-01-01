---
name: pre-push-review
description: Self-review a code change against the recurring defect patterns that automated PR review (Codex) keeps finding in this repo, and fix them locally before committing or pushing. Use this skill every time you are about to commit, push, or open a PR in this repository — after implementing a feature, fix, refactor, or dependency bump — even if the change looks small or you believe it is already correct. Also use it when asked to "review my changes", "check before pushing", or "make sure Codex won't flag this".
---

# Pre-push review: catch Codex findings before they reach GitHub

Passing tests and a read-through of this list do not count as a review. Agents that only read it still shipped the bugs it names. Try to break the change.

1. Take the whole diff: `git diff origin/main...HEAD` (use the default branch you have), plus the staged, unstaged and untracked files that belong to this change. Leave other files alone. Review code that someone else calls finished the same way.
2. List every section below that the diff touches, and every bullet in it that could apply.
3. For each of those bullets, write down the concrete input that would break this diff, such as a button inside a nested shadow root. Then run them all, in one script or test. Reading the code is not enough.
4. Finish the list before you fix anything. The first bug you find is rarely the only one.
5. Fix the root cause of each failure, not only the one input. Then run every input from step 3 again on the fixed code. Each one now gives the right result, or your report names it as still wrong. If the user called the code finished and asked for a commit, commit their version first and your fixes as a second commit, and say so first in the report. If they asked only for a review, commit nothing. Ask before a fix that rejects input which worked.
6. Review the fix as new code: compare it with the base build for overlapping calls, cancellation, zero timeouts and tab switches. If the same kind of bug comes back twice, stop patching and make the design simpler.
7. Report one line per input: what you tried, and what happened before and after. If you skipped a bullet that applies, say so.

Real examples of each pattern: `references/codex-findings-catalog.md`.

## 1. Options: no silent no-ops

- Follow each new option, setting or env var through every launch mode (persistent, `--isolated`, `remoteEndpoint`, `cdpEndpoint`, `cdpLaunch`, `--extension`, `--vscode`), both transports and the proxy backend. Each path applies it, or rejects it at startup with a clear error.
- Validate the merged config (CLI, config file, env), not just `cliOptions`. Check that a later runtime update, such as `browser_default_timeout`, reaches the code that reads it.
- A blank env var must not become `0` or `{}`. Values with commas or colons must survive parsing.
- What the server advertises must match what it enforces, for example a printed URL that its own Host check rejects.

## 2. Validate before side effects

- Validate every argument before navigating, reloading, emulating or crawling. A `finally` cannot restore form state lost to a reload.
- Reject empty input instead of using a default: an empty `--input-file`, or `withRules: []`.
- Constrain numbers fully (positive and integer), and test the boundaries.
- A bad argument rejects the call. It does not become a per-page error in a finished report.

## 3. Never report success for work not performed

- If every ref went stale, every request failed or every navigation failed, do not answer "0 findings". Fail, retry, or say what was not checked. Look at each `catch` that swallows an error.
- A count that was never collected is `null` or left out, not `0`.
- Before saying that something was marked, saved or downloaded, check that it exists and is visible.
- A missed finding is worse than a slower scan. Anything that ends a wait early is opt-in, or proves that no timer, request, worker, animation, iframe or shadow root is still working.

## 4. Sanitizers, truncators and parsers

- List every output path: snapshot, tab URL and title, console messages, network URLs and query params, dialogs, `browser_find` snippets, downloads.
- Try to bypass it: mixed case, percent-encoding (`data%3A`, `%2C`), quotes, `url(...)`, JSON, nesting in another URL.
- Try to make it damage plain text such as `metadata:text,abc`. Whatever follows the match survives byte for byte, including `[ref=...]`.
- For text you show, sanitize once, then compare, measure and store only the sanitized text. Keep raw URLs for navigation and duplicate checks. Test with `redactUrlParams` set.
- Keep each bypass you find as a test.

## 5. Async, timers and shared state

- Clear every timer that loses a `Promise.race`. `src/utils/timeout.ts` has helpers that do this.
- Race an abort signal against the pending work. Checking it only before or after an `await` leaves the caller waiting. A past abort is not replayed, so also check `signal.aborted` when you attach the listener. `rejectOnAbort` in `src/utils/timeout.ts` does this.
- Do not decide before an `await` and commit after it. Read related page state in one synchronous step. Test it: hold call A at the `await` while call B finishes.
- Clean up on failure too, and never `process.exit()` during cleanup. A child process dies when the setup after it fails.
- Shared state across overlapping calls needs a token per call. "The newest entry" is suspect.
- Before deleting files, ask what is being written now: traces, downloads, sibling sessions, other processes.
- Test a background tab, a history navigation and a rerender after a snapshot.

## 6. Caps and limits

- The last batch respects what is left of the cap. Test a cap that is not a multiple of the batch size, and one item over the cap.
- Filter before spending the cap, so that hidden elements do not use it up.
- When the cap leaves something out, the output says so. A clean result over a cut-off list is a false success.

## 7. Generated code and structured output

- "Ran Playwright code" snippets are valid JavaScript: quote odd keys, keep `(element) =>`.
- Output inside a fence keeps the fence parseable.
- Do not `eval` in the page when Playwright can pass the function: strict CSP blocks it. Tell function from expression by its source, not by `typeof`.

## 8. DOM and accessibility heuristics

Try each one that applies. A false positive is as bad as a miss.

- Shadow roots, including nested ones, and iframes, including one replaced during the check.
- `aria-hidden` in any case and inherited; `visibility: visible` inside hidden; `opacity: 0` on an ancestor.
- Off-canvas or clipped elements, zoom and transforms, overlays, and the top layer (`<dialog>`, popover).
- Controls without text nodes, such as `<input type="submit" value>`, and names that the snapshot puts in quotes.
- `elementFromPoint` is not visual occlusion: transparent overlays win, `pointer-events: none` overlays lose. `closest()` does not cross an iframe. Disabled controls are not pointer targets.
- Relative and absolute `href`s that point to the same place.
- Injected UI: unique IDs, isolated styles, frozen animations.
- Measure what the spec says. "Inline" for target size means inside a sentence.
- If you accept a limit on purpose, document it.

## 9. Refactors, removals and dependency bumps

- Compare behavior, not only code: "refresh all tabs" once became "refresh current tab".
- Before removing a fallback, find which browser or attach mode needs it. Old Chromium is reachable through `--cdp-endpoint`.
- In `bun.lock`, native optional deps keep `os`, `cpu` and `libc`, and none turns into `"none"`. No version splits, no unrelated rewrites.
- Do not change `engines.node`, the package name, tool names or report fields as a side effect.
- Import CommonJS bundles by default import. Search the whole repo for readers of anything you removed or renamed.

## 10. CLI

- `--output json` prints JSON on failure too. `list-tools | head` does not crash on `EPIPE`.
- Variadic Commander options swallow a following subcommand. Use a repeatable single-value option.

## 11. Docs

- Search `README.md`, `SKILL.md` and `skills/` for every flag, field, tool or output line you changed. `README.md` needs the user's approval first (see `AGENTS.md`).
- Describe what the code does, and document new output lines.

## 12. Tests

- No assertion on elapsed real time. Use fake timers or the order of events, and leave room for a slow CI runner.
- Assert the real output format and real tool names.
- Nothing in the default test path needs an uncommitted `lib/`.
- A regex from the user runs on RE2 or with a bound.

## Final gate

Before each commit, run lint and the tests that reach the changed code. A change to comments only needs lint. Before you push or open a PR, run all three once:

```bash
bun run lint    # oxlint --type-aware + tsc --noEmit
bun run test    # vitest on Node.js; `bun test` without `run` is a different runner
bun run build   # tsc + import alias rewrite — required before test:mcp, which runs the built cli.js
```

Run only one full suite at a time on a computer (see `AGENTS.md`). On macOS, run the test line as `lockf -k /tmp/mcp-a11y-full-tests.lock bun run test`, which waits for any other full suite to finish.

When the diff changes only Markdown files and the pull request goes into `main` or `codex/issue-*`, skip the three commands and run just the tests that read them. CI runs the full gate there:

```bash
bun run test tests/tools/readme-tools.test.ts tests/tools/audits/tools-axe.test.ts tests/mcp-skills.test.ts
```

Then read the full diff once more and ask: on which input, mode or timing does it silently do the wrong thing?
