# Accessibility Audit Evidence Report Template

Copy this template to record an accessibility audit run with `mcp-accessibility-scanner`. Tie every reported finding back to a route/state, viewport, tool run ID, and artifact link. See [worked-example/evidence-report.md](worked-example/evidence-report.md) for a completed example generated from a checked-in local demo page.

> **Important scope and conformance notice**
>
> - Automated checks detect only a subset of accessibility barriers. Zero automated findings do not establish accessibility or conformance.
> - Recording a target standard and edition below (including WCAG 2.2 AA, EN 301 549, Section 508, or BITV 2.0) documents what the reviewer is evaluating against. It does **not** claim a BITV mapping or a procurement-ready conformance verdict.
> - Never invent a finding the tools did not produce. Keep automated findings, incomplete results, manual/heuristic checks, and untested scope in separate sections, and label any human judgement as a **Reviewer observation**.
> - Keep review scheduling, grading/scoring, and project-specific conformance rules outside this scanner.

---

````markdown
# Accessibility Audit Evidence Report: <Site / Feature / Flow Name>

## 1. Audit Metadata & Scope

### Target Standard & Edition

- **Target standard / edition:** `<e.g., WCAG 2.2 Level AA; optionally note EN 301 549 v3.2.1, Section 508, or BITV 2.0 where applicable>`
- **Axe rule / tag selection:** `<e.g., violationsTag: ["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"], includeIncomplete: true>`
- **Conformance disclaimer:** Automated scan output is only one input to a conformance review. Listing a target standard or edition (including BITV 2.0) does not constitute a BITV mapping, an official certification, or a procurement-ready conformance verdict.

### Requested Scope & Exclusions

- **Asked-for scope:** `<Pages, user flows, site crawl strategy, authentication state, and components requested by the user>`
- **Explicit exclusions:**
  - **Excluded selectors (`excludeSelectors`):** `<None | CSS selectors, e.g. #cookie-banner, iframe.chat-widget>`
  - **Excluded URL patterns (`excludePathPatterns`):** `<None | e.g. logout|signout>`
  - **Disabled rules (`disableRules`):** `<None | Axe rule IDs and reason>`
  - **Out-of-scope areas:** `<Routes, roles, third-party embeds, or environments deliberately excluded from this run>`

### Test Environment & Versions

- **Audit date (UTC):** `<YYYY-MM-DDTHH:MM:SSZ>`
- **Scanner:** `mcp-accessibility-scanner` `<version>`
- **Axe-core:** `<version>`
- **Playwright:** `<version>`
- **Browser engine & version:** `<e.g., Chromium 159.0.8154.6 (headless, isolated context)>`
- **OS / Architecture:** `<e.g., darwin arm64 / linux x64>`
- **Server / connection mode:** `<e.g., stdio MCP (--isolated --headless) | interactive CLI | CDP attach>`

### Coverage Matrix (URLs, States, Viewports, Tool Runs)

> Note: `scan_page` returns inline findings, an optional in-memory `scanId` (when `retainFindings: true`, queried via `get_scan_findings` in the same session), and an optional annotated PNG (`annotateScreenshot: true`); it does not write a JSON file. `audit_site`, `scan_page_matrix`, `audit_keyboard`, `audit_keyboard_operation`, `audit_form_validation`, `audit_screen_reader`, and `audit_text_spacing` write JSON reports.

| Run ID | Tool | URL / Route | UI State | Viewport & Media / Zoom | Tool Run / `scanId` | Evidence Links |
| --- | --- | --- | --- | --- | --- | --- |
| `RUN-01` | `scan_page` | `<URL>` | `<e.g., Initial load>` | `<e.g., 1280x720, default media, 100% zoom>` | `<scan_... (session-scoped) or N/A>` | `[annotated.png](path/to/scan-page-annotated.png)` |
| `RUN-02` | `audit_site` | `<Start URL / provided list>` | `<e.g., Initial load>` | `<e.g., 1280x720>` | `audit-site.json` | `[audit-site.json](path/to/audit-site.json)` |
| `RUN-03` | `audit_keyboard` | `<URL>` | `<e.g., Initial load>` | `<e.g., 1280x720>` | `audit-keyboard.json` | `[audit-keyboard.json](path/to/audit-keyboard.json)` |
| `RUN-04` | `audit_screen_reader` | `<URL>` | `<e.g., Initial load>` | `<e.g., 1280x720>` | `audit-screen-reader.json` | `[audit-screen-reader.json](path/to/audit-screen-reader.json)` |
| `RUN-05` | `audit_text_spacing` | `<URL>` | `<e.g., Initial load>` | `<e.g., 1280x720>` | `audit-text-spacing.json` | `[audit-text-spacing.json](path/to/audit-text-spacing.json)` |

---

## 2. Executive Summary

- **Automated Axe violations:** `<N rules / M nodes>` (`critical`: `<n>`, `serious`: `<n>`, `moderate`: `<n>`, `minor`: `<n>`)
- **Automated Axe incomplete checks (needs manual review):** `<N rules / M nodes>`
- **Heuristic audit findings requiring confirmation:**
  - `audit_keyboard`: `<e.g., focus visibility issues, skip link status, focus traps, target size, focus obscured>`
  - `audit_screen_reader`: `<e.g., missing/uninformative/duplicate names, reading-order mismatches; inspected via accessibility tree, not a real screen reader>`
  - `audit_text_spacing`: `<e.g., text-clipped, text-overlap>`
- **Coverage warnings & limits observed:** `<None | truncated nodes past maxNodesPerViolation, unscannedFrames, sessionLosses, crawlTabRestarts, unmeasuredNames, overridesNotApplied, errored/skipped crawl pages>`

---

## 3. Automated Findings (Ordered by Severity)

Combine duplicates: one finding per rule per component/pattern, listing every affected URL/state and selector under it.

### Findings Index

| Finding ID | Impact | Tool & Rule / Check ID | WCAG SC | URL / State / Viewport | Occurrences | Run ID & Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `F-01` | `critical` | `scan_page` / `<rule-id>` | `<e.g., 4.1.2 (A)>` | `<URL> — <state> (<WxH>)` | `<N nodes>` | `RUN-01`, `RUN-02` ([JSON](path/to/audit-site.json), [screenshot](path/to/scan-page-annotated.png)) |

### Finding Details

#### `F-01` — `<Rule ID>`: `<Short title>` (`<impact>`)

- **Tool & rule ID:** `<scan_page / audit_site>` — `<rule-id>`
- **WCAG success criterion:** `<e.g., 4.1.2 Name, Role, Value (Level A)>`
- **Where it occurs:** `<URL>` — `<UI state>` — `<Viewport>`
- **Occurrences & selectors / refs:** `<N node(s); state if inline output was cut off at maxNodesPerViolation>` — `<CSS selector(s) / snapshot ref(s)>`
- **Tool run ID & evidence links:**
  - Run ID: `<RUN-01 / scanId: scan_...>` (`get_scan_findings` with `ruleId: "<rule-id>"`, `outcome: "violation"` during the session, if retained)
  - JSON artifact: `[audit-site.json](path/to/audit-site.json)` (`summary.violations[id="<rule-id>"]`)
  - Screenshot: `[scan-page-annotated.png](path/to/scan-page-annotated.png)`
- **Observed markup / tool message:**
  ```html
  <!-- Exact HTML snippet returned by the tool -->
  ```
  > `<Key failureSummary or tool message>`
- **User impact:** `<Who is affected and how>`
- **Concrete fix:**
  ```html
  <!-- Corrected HTML/CSS snippet -->
  ```
- **Remediation reference:** `<Exact helpUrl returned by the tool>`

---

## 4. Incomplete Results (Needs Manual Review)

List every Axe `incomplete` result and any inconclusive heuristic check (such as `inconclusiveNames` from `audit_screen_reader` or `targetSizeInconclusive` from `audit_keyboard`). Do not treat incomplete results as passes or confirmed violations until reviewed.

| Item ID | Tool & Rule / Check ID | Impact | URL / State / Viewport | Selector / Markup | Why the Tool Could Not Decide | Run ID & Evidence | Reviewer Disposition |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `INC-01` | `scan_page` / `<rule-id>` | `<impact>` | `<URL> — <state> (<WxH>)` | `<selector>` / `<snippet>` | `<Exact failureSummary / reason>` | `RUN-01`, `RUN-02` ([JSON](path/to/audit-site.json), [screenshot](path/to/scan-page-annotated.png)) | `<Open — needs manual check | Confirmed defect | Not an issue (with rationale)>` |

---

## 5. Manual Checks & Reviewer Observations

Keep heuristic audit outputs and human observations separate from Axe violations. Label anything judged by eye as a **Reviewer observation**.

### Heuristic Tool Checks (Require Human Confirmation)

| Check ID | Tool & Heuristic | WCAG SC (Reference) | URL / State / Viewport | Observed Result | Run ID & Evidence | Reviewer Confirmation |
| --- | --- | --- | --- | --- | --- | --- |
| `MAN-01` | `audit_keyboard` (`no-visible-focus-indicator`) | `2.4.7 Focus Visible (AA)` | `<URL> — <state> (<WxH>)` | `<Exact tool summary, stops/elements>` | `RUN-03` ([audit-keyboard.json](path/to/audit-keyboard.json)) | `<Confirmed | Needs verification | Not applicable>` |
| `MAN-02` | `audit_screen_reader` (`missing-accessible-name`) | `4.1.2 Name, Role, Value (A)` | `<URL> — <state> (<WxH>)` | `<Exact tool summary, refs/selectors; note overlap with Axe if any>` | `RUN-04` ([audit-screen-reader.json](path/to/audit-screen-reader.json)) | `<Confirmed | Needs verification>` |
| `MAN-03` | `audit_text_spacing` (`text-clipped` / `text-overlap`) | `1.4.12 Text Spacing (AA)` | `<URL> — <state> (<WxH>)` | `<Exact measured counts; 0 findings is a heuristic result, not a pass>` | `RUN-05` ([audit-text-spacing.json](path/to/audit-text-spacing.json)) | `<Visual check performed | Not visually verified>` |

### Human Manual Checks & Reviewer Observations

| Area / Criterion | Status | Method / Notes |
| --- | --- | --- |
| `<e.g., 1.1.1 Non-text Content — alt text accuracy>` | `<Pass (manual) | Fail (manual) | Not applicable | Not tested>` | `<Reviewer observation: ...>` |
| `<e.g., 2.1.1 Keyboard — full operation of widgets>` | `<Not tested>` | `<State what was or was not exercised manually>` |
| `<e.g., Assistive technology (NVDA / JAWS / VoiceOver / TalkBack)>` | `<Not tested>` | `<No real screen reader was run in this automated session>` |

---

## 6. Untested Scope & Criteria Not Covered by Automation

### Untested Routes, States, Viewports & Coverage Gaps

- **Routes / pages not tested:** `<List any uncrawled routes, skippedUrls, or erroredPages>`
- **Interactive states not tested:** `<e.g., dialogs, menus, form submission/validation errors, authenticated states>`
- **Viewports, zoom, and user preferences not tested:** `<e.g., 320 CSS px reflow, mobile viewport, 200% zoom, forced-colors, reduced-motion, dark mode>`
- **Frames or nodes not evaluated:** `<None | unscannedFrames, truncated nodes/elements, overridesNotApplied>`

### Criteria Automation Cannot Verify

See [manual-checks.md](manual-checks.md) for the full checklist of WCAG criteria automation cannot establish (including meaningful alt text under 1.1.1, captions/transcripts under 1.2.x, logical heading/table relationships under 1.3.1, sensory characteristics under 1.3.3, use of color under 1.4.1, images of text under 1.4.5, 320 CSS px reflow under 1.4.10, hover/focus content under 1.4.13, full keyboard operability under 2.1.1, timing/moving content under 2.2.x, flashing under 2.3.1, link/heading/label quality under 2.4.4/2.4.6/2.4.9, pointer gestures/cancellation/dragging under 2.5.1/2.5.2/2.5.7, language of parts under 3.1.2, predictable behavior under 3.2.x, error suggestion/prevention/auth under 3.3.x, status announcements under 4.1.3, and real assistive technology testing).

---

## 7. Evidence Artifacts Index

| Artifact | Producer Tool | URL / State / Viewport | Notes |
| --- | --- | --- | --- |
| `[scan-page-annotated.png](path/to/scan-page-annotated.png)` | `scan_page` (`annotateScreenshot: true`) | `<URL> — <state> (<WxH>)` | `<e.g., Marked 4 of 4 violating nodes>` |
| `[audit-site.json](path/to/audit-site.json)` | `audit_site` | `<URL(s)> — <state> (<WxH>)` | `<Aggregated Axe violations and incomplete checks>` |
| `[audit-keyboard.json](path/to/audit-keyboard.json)` | `audit_keyboard` | `<URL> — <state> (<WxH>)` | `<Tab stops, skip link, focus visibility, target size, obscured focus>` |
| `[audit-screen-reader.json](path/to/audit-screen-reader.json)` | `audit_screen_reader` | `<URL> — <state> (<WxH>)` | `<Accessibility tree name quality and reading-order heuristics>` |
| `[audit-text-spacing.json](path/to/audit-text-spacing.json)` | `audit_text_spacing` | `<URL> — <state> (<WxH>)` | `<WCAG 1.4.12 text-spacing override geometry checks>` |
````
