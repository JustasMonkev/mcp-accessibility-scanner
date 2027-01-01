---
name: accessibility-audit
description: Run a WCAG accessibility audit of a web page, user flow, or whole site with this server's Axe and Playwright tools, then report the findings by severity with fixes. Use when asked to check, audit, scan, or test a site or page for accessibility, WCAG 2.x / Section 508 conformance, keyboard or screen reader support, color contrast, focus order, text spacing, reflow or zoom, or accessible forms.
---

# Accessibility audit

This skill is a plan for auditing with this MCP server's tools. Each tool's schema lists its full parameters. Some tools may be disabled by the server's tool policy, so use only the tools that are in the tool list.

Automated checks collect browser evidence (DOM, CSS geometry, accessibility tree, and live-region signals) and find only part of the WCAG problems on a page; they do not drive real assistive technology. Report what the tools observed, note coverage warnings or heuristic limits, and say which criteria and assistive-technology behaviors still require manual verification. Do not report a page as "accessible" or "WCAG compliant" just because a scan came back clean.

## 1. Set the scope first

Before you run anything, settle these. Ask the user only when the request does not answer them.

- **Target**: one page, one flow (sign in, checkout, a form), or a site crawl.
- **Standard**: the default Axe tags cover WCAG 2.0, 2.1 and 2.2 at A, AA and AAA, plus Section 508. Most requests mean WCAG 2.2 AA. To report against that, pass `violationsTag: ["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"]` (both Level A and Level AA tags are required for an AA target). If the user is reviewing against another standard or edition (such as EN 301 549 or BITV 2.0), record it in the report's target-standard field without claiming a BITV mapping or a procurement-ready conformance verdict.
- **State**: pages behind a sign-in, a cookie banner or a modal need to be put into the right state with the browser tools before scanning.
- **Session**: on a stateless connection (MCP 2026-07-28 over HTTP, with no `initialize` session), each request can run in a fresh default browser, so a page you navigate to may be gone by the next call. Call `browser_session_open` first and pass its `browserSessionId` to every browser tool call in the audit. If it is rejected, or it is not in the tool list, check whether the page survives: call `browser_navigate`, then `browser_snapshot` as a separate call. If the page is still there (modes that share one live browser, such as `--extension` or CDP attach), continue on the default session. `retainFindings` is unavailable there, so rely on the inline findings and say in the report when a rule was cut off at `maxNodesPerViolation`. If the page is gone (for example `--cdp-launch` without `--isolated`, which closes the launched app after every request), stop. Tell the user the audit needs a stateful connection or a configuration where `browser_session_open` works, rather than reporting scans of a blank page. A stateful connection can use the default session as it is.

## 2. Single page

1. For a phone or another fixed size, call `browser_resize` first. Then `browser_navigate` to the URL and call `browser_snapshot` to confirm the page is the one you meant to load (not an error page, a sign-in wall or a consent screen). A text line without a ref can be `::before` or `::after` content of a hidden element, so check that its element is not hidden with `display: none` or `visibility: hidden` before you report it. Visually hidden text that a screen reader still reads counts.
2. `scan_page`. This is the Axe scan, and its result is the core of the report.
   - If you asked for a size, compare it with the `Viewport` line of the result. Some clients show only the `scanId` of a retained scan: then read `innerWidth` with `browser_evaluate`. When the sizes differ, the connection did not keep the size: say in the report that the size you wanted is untested, and that it needs a stateful connection or `browser_session_open`.
   - Keep `includeIncomplete` on. "Incomplete" results are checks Axe could not decide, such as contrast over an image. Inspect each one yourself with `browser_snapshot` or `browser_take_screenshot` before you report it.
   - Use `excludeSelectors` for third-party widgets the user does not own, such as chat bubbles or ad iframes. Say in the report what you excluded.
   - Only `maxNodesPerViolation` nodes per rule (10 by default) are shown inline. When the report needs every affected node and `get_scan_findings` is in the tool list, set `retainFindings: true` on this first scan. Then page through `get_scan_findings` with the returned `scanId` (follow `nextOffset` until it is `null`). Retention cannot be switched on afterwards: if a scan without it was cut off, scan again with `retainFindings: true`. Without `get_scan_findings`, retained nodes cannot be read back: raise `maxNodesPerViolation` (up to 50) instead, and say in the report which rules were still cut off.
   - Set `annotateScreenshot: true` when the user wants a visual. It costs a full-page screenshot. Full-page images are saved to a file and not attached, so open the file before you describe it.
3. `audit_keyboard` collects heuristic browser evidence for tab order, visible focus rings, possible focus traps (repeated focus cycles), skip links, focus obscured (WCAG 2.4.11) and target size (WCAG 2.5.8) across the tested Tab stops; verify keyboard operability and escape paths manually.
4. `audit_screen_reader` inspects browser accessibility-tree names and compares Playwright ARIA snapshot order against visual layout. It reports heuristic browser evidence only — it does not run a real screen reader or observe speech/announcements, and a clean or truncated run does not prove whole-page coverage; keep coverage warnings visible and verify assistive-technology behavior manually.
5. `audit_text_spacing` checks WCAG 1.4.12: whether text is clipped or overlaps under the required spacing overrides.
6. When responsive or user-preference behavior matters, run `scan_page_matrix`. Its variants cover mobile, desktop, forced colors, reduced motion and 200% zoom, each compared with the baseline.

## 3. User flows and interactive states

Many problems appear only after an interaction: opened menus, dialogs, error states, or content loaded later.

- Drive the page into the state with `browser_click`, `browser_type`, `browser_fill_form`, `browser_press_key` and `browser_select_option`. Then run `scan_page` again. A scan covers only the state on screen: never say that a screen passed when you did not scan it.
- Do not click or type through `browser_evaluate`. It can press a hidden button that no user can reach. For a map or canvas, `browser_click` takes a `position`.
- Use `audit_form_validation` to submit invalid values and inspect DOM and live-region signals: whether expected errors/status messages are exposed, linked to their fields, focused, or updated inside an active live region. It does not observe actual screen-reader announcements — verify announcement timing, speech, and error wording manually. It changes the page and may submit the form, so use it only on test data, or when the user agrees.
- Use `audit_keyboard_operation` to check that a widget works by keyboard. Script the keys (open a menu with Enter, move with the arrow keys, close with Escape) and state the focus, visibility or state you expect after each one. It does not restore the page's state.

## 4. Whole site

Use `audit_site` instead of calling `scan_page` once per URL.

- `strategy: "sitemap"` with `pageSelection: "representative"` gives broad coverage of a large site with few pages: it picks one page per URL template.
- `strategy: "links"` crawls from `startUrl` up to `maxDepth`. `strategy: "provided"` scans the exact `urls` you give it.
- Both `browser_navigate` and `audit_site` wait for `load` by default. For static pages, `waitUntil: "domcontentloaded"` avoids waiting for slow assets. Only use it when the content and links are already present: late content and frames may be missed.
- After navigation, `audit_site` waits up to 250 ms, finishing early when a server-launched crawl tab is idle. Attached browsers keep the full delay. If late content is missing, set a fixed `waitAfterNavigationMs` (250 for the previous behavior, longer if needed).
- Keep `maxPages` small (the default is 25) unless the user asks for more, and leave `excludePathPatterns` excluding logout links.
- Group site-wide results by rule. When one rule fails on every page, it usually comes from a shared template or component, so it needs one fix, not one per page.

## 5. Write the report

Lead with what matters most to users, not with the raw tool output. Start from the reusable evidence template in [references/evidence-report-template.md](references/evidence-report-template.md) (see [references/worked-example/evidence-report.md](references/worked-example/evidence-report.md) for a completed local-demo example with real JSON and screenshot artifacts).

1. **Metadata, scope and summary**: record the asked-for scope and explicit exclusions, the target standard and edition (including BITV 2.0 where applicable, without claiming a BITV mapping or a procurement-ready conformance verdict), tested URLs/states/viewports, scanner/Axe/Playwright/browser versions, tool run IDs (`scanId` or report filenames), coverage warnings, and finding counts by impact level.
2. **Findings**, most severe first (`critical`, `serious`, `moderate`, `minor`). For each finding, give:
   - a report finding ID, the tool and rule id, and the WCAG success criterion;
   - what the browser observed and who may be affected (for example, a button has no accessible name; verify its announcement manually);
   - where it occurs: URL, UI state, viewport, a selector or a snapshot ref, and how many nodes;
   - the run ID and evidence from that state: save or quote the original tool response or retrieved nodes, and link only files actually captured. Attribute a later scan to its own run ID;
   - a concrete fix, ideally as a corrected HTML snippet;
   - the remediation link the tool returned.
3. **Incomplete results (needs manual review)**: keep every Axe `incomplete` result (and any inconclusive heuristic output) in its own section with its evidence link and reviewer disposition rather than folding it into confirmed violations or passes.
4. **Manual checks and reviewer observations**: keep heuristic findings from `audit_keyboard`, `audit_screen_reader`, `audit_text_spacing`, `audit_form_validation` and `audit_keyboard_operation` that require human confirmation — plus any human manual checks — separate from automated Axe violations.
5. **Untested scope and not covered**: list untested routes, UI states, viewports, frames or truncated nodes, and the criteria automation cannot check. See [references/manual-checks.md](references/manual-checks.md).

Combine duplicates: one finding per rule per component, with every place it occurs listed under it. Never invent a finding the tools did not produce. Label anything you only judged by eye as a reviewer observation. Keep review scheduling, grading/scoring and project-specific rules outside the server.

## 6. Finish

- Close extra sessions opened with `browser_session_open` by calling `browser_session_close`.
- When the user asked for files, give them the paths of the report files the tools wrote (`reportFile`, screenshots).
