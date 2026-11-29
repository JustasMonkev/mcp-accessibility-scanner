# Accessibility Audit Evidence Report: Weekend Workshop Local Demo (Worked Example)

This is a worked example of [evidence-report-template.md](../evidence-report-template.md) executed against the checked-in local fixture [accessibility-demo.html](accessibility-demo.html). Every finding, count, selector, snapshot ref, JSON artifact, and screenshot linked below comes directly from running `mcp-accessibility-scanner` against that page; no findings were invented or edited by hand.

## 1. Audit Metadata & Scope

### Target Standard & Edition

- **Target standard / edition:** WCAG 2.2 Level AA (example note: reviewers evaluating German public-sector sites may also record `EN 301 549 v3.2.1` or `BITV 2.0` here as the target standard/edition under review)
- **Axe rule / tag selection:** `violationsTag: ["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"]`, `includeIncomplete: true`, `maxNodesPerViolation: 10`
- **Conformance disclaimer:** Automated scan output is only one input to a full accessibility review. Recording WCAG 2.2 Level AA (or EN 301 549 / BITV 2.0) documents the review target only; it does **not** claim a BITV mapping, an official certification, or a procurement-ready conformance verdict.

### Requested Scope & Exclusions

- **Asked-for scope:** Single-page baseline accessibility evidence pass on the local demo page `http://127.0.0.1:8765/accessibility-demo.html` ([accessibility-demo.html](accessibility-demo.html)) in its initial load state at `1000x720` viewport, covering Axe WCAG 2.2 A+AA rules, annotated violation screenshot, keyboard tab/focus heuristics, accessibility-tree name/reading-order heuristics, and WCAG 1.4.12 text-spacing geometry heuristics.
- **Explicit exclusions:**
  - **Excluded selectors (`excludeSelectors`):** None
  - **Excluded URL patterns (`excludePathPatterns`):** Default `logout|signout` (in `audit_site` options; single `provided` URL audited)
  - **Disabled rules (`disableRules`):** None
  - **Out-of-scope areas:** Responsive/mobile viewports, 200% zoom, forced-colors/reduced-motion/dark-mode variants, interactive form submission states (the demo has no submission handler), and real assistive technology sessions (listed under Section 6).

### Test Environment & Versions

- **Audit date (UTC):** `2026-11-29T10:08:52Z` to `2026-11-29T10:08:59Z`
- **Scanner:** `mcp-accessibility-scanner` `5.0.1`
- **Axe-core:** `4.14.0`
- **Playwright:** `1.65.1`
- **Browser engine & version:** Chromium `159.0.8154.6` (`HeadlessChrome/159.0.0.0`, isolated context, headless)
- **OS / Architecture:** `darwin arm64` (Node.js `v26.5.0`)
- **Server / connection mode:** Programmatic MCP server (`createConnection` over in-process transport, `browserName: "chromium"`, `channel: "chromium"`, `isolated: true`, `headless: true`, viewport `1000x720`)

### Reproducing This Run

Serve the checked-in fixture directory locally:

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory skills/accessibility-audit/references/worked-example
```

Then start the scanner at a `1000x720` viewport (for example `npx --allow-scripts=re2 mcp-accessibility-scanner --headless --isolated --viewport-size "1000, 720" --output-dir ./a11y-output interactive`) and run:

```text
browser_navigate {"url":"http://127.0.0.1:8765/accessibility-demo.html"}
browser_snapshot {}
scan_page {"violationsTag":["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"],"includeIncomplete":true,"retainFindings":true,"annotateScreenshot":true}
audit_site {"strategy":"provided","urls":["http://127.0.0.1:8765/accessibility-demo.html"],"violationsTag":["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"],"includeIncomplete":true,"reportFile":"audit-site.json"}
audit_keyboard {"maxTabs":10,"checkSkipLink":true,"checkFocusVisibility":true,"checkFocusTrap":true,"screenshotOnIssue":false,"reportFile":"audit-keyboard.json"}
audit_screen_reader {"reportFile":"audit-screen-reader.json"}
audit_text_spacing {"reportFile":"audit-text-spacing.json"}
```

(The annotated PNG from `scan_page`, originally saved as `scan-page-annotated-2026-11-29T10-08-52-841Z-b3abd202.png`, is checked in here as [scan-page-annotated.png](scan-page-annotated.png).)

### Coverage Matrix (URLs, States, Viewports, Tool Runs)

| Run ID | Tool | URL / Route | UI State | Viewport & Media / Zoom | Tool Run / `scanId` | Evidence Links |
| --- | --- | --- | --- | --- | --- | --- |
| `RUN-01` | `scan_page` | `http://127.0.0.1:8765/accessibility-demo.html` | Initial load | `1000x720`, default media, 100% zoom | `scan_53121f73-9d12-4870-90a9-1b9c84aecc30` (in-memory during session; queried via `get_scan_findings`) | [scan-page-annotated.png](scan-page-annotated.png) |
| `RUN-02` | `audit_site` | `http://127.0.0.1:8765/accessibility-demo.html` | Initial load (`strategy: "provided"`) | `1000x720`, default media, 100% zoom | `audit-site.json` (`v2`, `2026-11-29T10:08:52.879Z`) | [audit-site.json](audit-site.json) |
| `RUN-03` | `audit_keyboard` | `http://127.0.0.1:8765/accessibility-demo.html` | Initial load (`maxTabs: 10`) | `1000x720`, default media, 100% zoom | `audit-keyboard.json` (`v1`, `2026-11-29T10:08:59.412Z`) | [audit-keyboard.json](audit-keyboard.json) |
| `RUN-04` | `audit_screen_reader` | `http://127.0.0.1:8765/accessibility-demo.html` | Initial load | `1000x720`, default media, 100% zoom | `audit-screen-reader.json` (`v1`, `2026-11-29T10:08:59.506Z`) | [audit-screen-reader.json](audit-screen-reader.json) |
| `RUN-05` | `audit_text_spacing` | `http://127.0.0.1:8765/accessibility-demo.html` | Initial load (WCAG 1.4.12 overrides applied and restored) | `1000x720`, default media, 100% zoom | `audit-text-spacing.json` (`v1`, `2026-11-29T10:08:59.528Z`) | [audit-text-spacing.json](audit-text-spacing.json) |

---

## 2. Executive Summary

- **Automated Axe violations (`RUN-01`, `RUN-02`):** 4 rules / 4 nodes (`critical`: 3, `serious`: 1, `moderate`: 0, `minor`: 0). Note: all 3 critical rules (`button-name`, `image-alt`, `label`) are Level A rules that would have been missed if only AA tags had been passed.
- **Automated Axe incomplete checks (`RUN-01`, `RUN-02`):** 1 rule / 1 node (`color-contrast`, `serious`, on `<span aria-hidden="true">→</span>`).
- **Axe passes / inapplicable (`RUN-01`):** 11 passes, 51 inapplicable.
- **Heuristic audit results requiring human confirmation:**
  - `audit_keyboard` (`RUN-03`): 4 unique focus stops across 10 Tab steps; no skip link found; 6 `no-visible-focus-indicator` stop hits across the 2 buttons (`Join the workshop` and `→`); no focus trap, focus jump, target-size, or focus-obscured issues detected.
  - `audit_screen_reader` (`RUN-04`): 18 elements analyzed; 2 `missing-accessible-name` findings (`input#email` ref `e15` and `button.icon` ref `e18`, matching Axe `F-03` and `F-01`); 0 `uninformative-accessible-name`, `filename-as-accessible-name`, `label-in-name-mismatch`, `duplicate-accessible-name`, or `reading-order-mismatch` findings. (Inspects the accessibility tree; no real screen reader was run.)
  - `audit_text_spacing` (`RUN-05`): 10 visible text elements measured across 1 frame; 0 `text-clipped` and 0 `text-overlap` findings. (Heuristic geometry check, not a WCAG 1.4.12 pass.)
- **Coverage warnings & limits observed:** None (`unscannedFrames: []`, `sessionLosses: []`, `crawlTabRestarts: []`, `elements.unresolved: 0`, `elements.unmeasuredNames: 0`, `overridesNotApplied.count: 0`, no node truncation).

![Annotated violation screenshot of the Weekend Workshop demo page generated by scan_page with annotateScreenshot enabled, marking 4 of 4 violating nodes: image-alt, color-contrast, label, and button-name.](scan-page-annotated.png)

---

## 3. Automated Findings (Ordered by Severity)

### Findings Index

| Finding ID | Impact | Tool & Rule ID | WCAG SC | URL / State / Viewport | Occurrences | Run ID & Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `F-01` | `critical` | `scan_page`, `audit_site` / `button-name` | `4.1.2 (A)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | 1 node (`.icon`, ref `e18`) | `RUN-01`, `RUN-02` ([audit-site.json](audit-site.json), [scan-page-annotated.png](scan-page-annotated.png)) |
| `F-02` | `critical` | `scan_page`, `audit_site` / `image-alt` | `1.1.1 (A)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | 1 node (`img`) | `RUN-01`, `RUN-02` ([audit-site.json](audit-site.json), [scan-page-annotated.png](scan-page-annotated.png)) |
| `F-03` | `critical` | `scan_page`, `audit_site` / `label` | `4.1.2 (A)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | 1 node (`#email`, ref `e15`) | `RUN-01`, `RUN-02` ([audit-site.json](audit-site.json), [scan-page-annotated.png](scan-page-annotated.png)) |
| `F-04` | `serious` | `scan_page`, `audit_site` / `color-contrast` | `1.4.3 (AA)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | 1 node (`.muted`, ref `e11`) | `RUN-01`, `RUN-02` ([audit-site.json](audit-site.json), [scan-page-annotated.png](scan-page-annotated.png)) |

### Finding Details

#### `F-01` — `button-name`: Icon-only button has no accessible name (`critical`)

- **Tool & rule ID:** `scan_page`, `audit_site` — `button-name` (also flagged in `RUN-04` by `audit_screen_reader` as `missing-accessible-name`)
- **WCAG success criterion:** 4.1.2 Name, Role, Value (Level A)
- **Where it occurs:** `http://127.0.0.1:8765/accessibility-demo.html` — Initial load — `1000x720`
- **Occurrences & selectors / refs:** 1 node (not truncated) — CSS selector `.icon`, snapshot ref `e18`
- **Tool run ID & evidence links:**
  - `RUN-01` (`scan_page`, `scanId`: `scan_53121f73-9d12-4870-90a9-1b9c84aecc30`, `ruleId: "button-name"`, `outcome: "violation"`)
  - `RUN-02`: [audit-site.json](audit-site.json) (`summary.violations[0]`, `pages[0].violations[0]`)
  - Screenshot: [scan-page-annotated.png](scan-page-annotated.png) (box labelled `button-name`)
- **Observed markup / tool message:**
  ```html
  <button class="icon" type="button"><span aria-hidden="true">→</span></button>
  ```
  > Element does not have inner text that is visible to screen readers; `aria-label` / `aria-labelledby` / `title` are absent.
- **User impact:** Screen reader users hear an unnamed "button" with no indication of what activating it does, and voice-control users cannot target it by name.
- **Concrete fix:**
  ```html
  <button class="icon" type="button" aria-label="Continue to workshop details">
    <span aria-hidden="true">→</span>
  </button>
  ```
- **Remediation reference:** `https://dequeuniversity.com/rules/axe/4.14/button-name?application=playwright`

#### `F-02` — `image-alt`: Workshop illustration image lacks alternative text (`critical`)

- **Tool & rule ID:** `scan_page`, `audit_site` — `image-alt`
- **WCAG success criterion:** 1.1.1 Non-text Content (Level A)
- **Where it occurs:** `http://127.0.0.1:8765/accessibility-demo.html` — Initial load — `1000x720`
- **Occurrences & selectors / refs:** 1 node (not truncated) — CSS selector `img`
- **Tool run ID & evidence links:**
  - `RUN-01` (`scan_page`, `scanId`: `scan_53121f73-9d12-4870-90a9-1b9c84aecc30`, `ruleId: "image-alt"`, `outcome: "violation"`)
  - `RUN-02`: [audit-site.json](audit-site.json) (`summary.violations[1]`, `pages[0].violations[2]`)
  - Screenshot: [scan-page-annotated.png](scan-page-annotated.png) (box labelled `image-alt`)
- **Observed markup / tool message:**
  ```html
  <img src="data:image/svg+xml,%...">
  ```
  > Element does not have an `alt` attribute (and no `aria-label`, `aria-labelledby`, `title`, or `role="presentation"` / `role="none"`).
- **User impact:** Screen reader users are not told what the image conveys (or cannot skip it cleanly if it is purely decorative).
- **Concrete fix:** Provide concise, meaningful `alt` text if the graphic conveys information, or `alt=""` if a reviewer confirms it is purely decorative:
  ```html
  <img src="data:image/svg+xml,..." alt="">
  ```
- **Remediation reference:** `https://dequeuniversity.com/rules/axe/4.14/image-alt?application=playwright`

#### `F-03` — `label`: Email input is not programmatically associated with a label (`critical`)

- **Tool & rule ID:** `scan_page`, `audit_site` — `label` (also flagged in `RUN-04` by `audit_screen_reader` as `missing-accessible-name`)
- **WCAG success criterion:** 4.1.2 Name, Role, Value (Level A)
- **Where it occurs:** `http://127.0.0.1:8765/accessibility-demo.html` — Initial load — `1000x720`
- **Occurrences & selectors / refs:** 1 node (not truncated) — CSS selector `#email`, snapshot ref `e15`
- **Tool run ID & evidence links:**
  - `RUN-01` (`scan_page`, `scanId`: `scan_53121f73-9d12-4870-90a9-1b9c84aecc30`, `ruleId: "label"`, `outcome: "violation"`)
  - `RUN-02`: [audit-site.json](audit-site.json) (`summary.violations[2]`, `pages[0].violations[3]`)
  - Screenshot: [scan-page-annotated.png](scan-page-annotated.png) (box labelled `label`)
- **Observed markup / tool message:**
  ```html
  <input id="email" type="email">
  ```
  > Element does not have an implicit (wrapped) `<label>` or explicit `<label>`, `aria-label`, `aria-labelledby`, `title`, or `placeholder`.
- **User impact:** Screen reader users encounter an unnamed text box and cannot tell what value to enter; clicking the visible "Email address" text does not focus the input.
- **Concrete fix:** Replace `<p class="field-heading">Email address</p>` (adjacent element in [accessibility-demo.html](accessibility-demo.html)) with a `<label>` linked to `#email`:
  ```html
  <label class="field-heading" for="email">Email address</label>
  <input id="email" type="email">
  ```
- **Remediation reference:** `https://dequeuniversity.com/rules/axe/4.14/label?application=playwright`

#### `F-04` — `color-contrast`: Muted body text fails 4.5:1 contrast ratio (`serious`)

- **Tool & rule ID:** `scan_page`, `audit_site` — `color-contrast`
- **WCAG success criterion:** 1.4.3 Contrast (Minimum) (Level AA)
- **Where it occurs:** `http://127.0.0.1:8765/accessibility-demo.html` — Initial load — `1000x720`
- **Occurrences & selectors / refs:** 1 node (not truncated) — CSS selector `.muted`, snapshot ref `e11`
- **Tool run ID & evidence links:**
  - `RUN-01` (`scan_page`, `scanId`: `scan_53121f73-9d12-4870-90a9-1b9c84aecc30`, `ruleId: "color-contrast"`, `outcome: "violation"`)
  - `RUN-02`: [audit-site.json](audit-site.json) (`summary.violations[3]`, `pages[0].violations[1]`)
  - Screenshot: [scan-page-annotated.png](scan-page-annotated.png) (box labelled `color-contrast`)
- **Observed markup / tool message:**
  ```html
  <p class="muted">All materials are included.</p>
  ```
  > Element has insufficient color contrast of 2.09 (foreground color: `#a9b5bd`, background color: `#ffffff`, font size: `13.5pt` (`18px`), font weight: normal). Expected contrast ratio of 4.5:1.
- **User impact:** Users with low vision or viewing in bright light may struggle to read the muted sentence against the white card background.
- **Concrete fix:** Darken `.muted` text color to at least 4.5:1 against `#ffffff` (for example `#4a606e`, ~6.6:1):
  ```css
  .muted { color: #4a606e; margin: 28px 0 0; }
  ```
- **Remediation reference:** `https://dequeuniversity.com/rules/axe/4.14/color-contrast?application=playwright`

---

## 4. Incomplete Results (Needs Manual Review)

| Item ID | Tool & Rule ID | Impact | URL / State / Viewport | Selector / Markup | Why the Tool Could Not Decide | Run ID & Evidence | Reviewer Disposition |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `INC-01` | `scan_page`, `audit_site` / `color-contrast` | `serious` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | `span` / `<span aria-hidden="true">→</span>` | `Element content contains only non-text characters` | `RUN-01` (`get_scan_findings` verified `total: 1`, `nextOffset: null`), `RUN-02` ([audit-site.json](audit-site.json) `summary.incomplete[0]`), [scan-page-annotated.png](scan-page-annotated.png) | **Reviewer observation — Not a contrast defect:** In [accessibility-demo.html](accessibility-demo.html) and [scan-page-annotated.png](scan-page-annotated.png), the `→` glyph renders in white (`#ffffff`) on dark slate (`#172e3c`), which exceeds 4.5:1 / 3:1 contrast thresholds. (The enclosing button still fails `button-name`, tracked in `F-01`.) |

---

## 5. Manual Checks & Reviewer Observations

### Heuristic Tool Checks (Require Human Confirmation)

| Check ID | Tool & Heuristic | WCAG SC (Reference) | URL / State / Viewport | Observed Result | Run ID & Evidence | Reviewer Confirmation |
| --- | --- | --- | --- | --- | --- | --- |
| `MAN-01` | `audit_keyboard` (`no-visible-focus-indicator`) | `2.4.7 Focus Visible (AA)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | 6 focus-visibility hits across 10 Tab steps (`uniqueFocusStops: 4`), affecting both buttons: `button "Join the workshop"` (steps 2, 6, 9) and `button "→"` (steps 3, 7, 10). `input#email` retained a visible focus indicator (`hasVisibleIndicator: true`). | `RUN-03` ([audit-keyboard.json](audit-keyboard.json) `focusVisibilityIssues`) | **Reviewer observation — Confirmed:** [accessibility-demo.html](accessibility-demo.html) sets `button:focus { outline: none; }` with no replacement focus style, removing the visible focus ring from both buttons. |
| `MAN-02` | `audit_keyboard` (`skipLink`) | `2.4.1 Bypass Blocks (A)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | `skipLink.found: false` (no skip link reached within `skipLinkMaxTabs: 3`). `focusTrap.detected: false`, `focusJumpIssues: 0`, `targetSizeIssues: 0`, `targetSizeInconclusive: 0`, `focusObscuredIssues: 0`. | `RUN-03` ([audit-keyboard.json](audit-keyboard.json) `skipLink`) | **Reviewer observation — Context-dependent:** This single-card demo has no repeated navigation links in `<header>`, so 2.4.1 may be non-applicable here; on a multi-page site with header navigation, add a visible-on-focus skip link to `<main>`. |
| `MAN-03` | `audit_screen_reader` (`missing-accessible-name`) | `4.1.2 Name, Role, Value (A)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | 18 elements analyzed; 2 findings: `input#email` (ref `e15`) and `button.icon` (ref `e18`). 0 uninformative names, filename alt texts, label-in-name mismatches, duplicate link names, or reading-order mismatches. | `RUN-04` ([audit-screen-reader.json](audit-screen-reader.json) `findings`) | **Confirmed (overlaps `F-03` and `F-01`):** Accessibility-tree inspection corroborates the two unnamed controls found by Axe. Does not replace testing with a real screen reader. |
| `MAN-04` | `audit_text_spacing` (`text-clipped`, `text-overlap`) | `1.4.12 Text Spacing (AA)` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | 10 visible text elements measured across 1 frame; 0 `text-clipped`, 0 `text-overlap`, 0 `overridesNotApplied`. | `RUN-05` ([audit-text-spacing.json](audit-text-spacing.json)) | **Not visually verified:** Tool returned 0 heuristic findings; a human visual check with spacing overrides applied was not performed in this run. |

### Human Manual Checks & Reviewer Observations

| Area / Criterion | Status | Method / Notes |
| --- | --- | --- |
| `1.3.1 Info and Relationships` — visual label markup | Fail (manual) | **Reviewer observation:** In [accessibility-demo.html](accessibility-demo.html), `"Email address"` is coded as `<p class="field-heading">` rather than a `<label for="email">` (aligned with `F-03`). |
| `1.1.1 Non-text Content` — decorative vs informative graphic decision | Open (needs owner input) | **Reviewer observation:** The inline SVG in [accessibility-demo.html](accessibility-demo.html) shows abstract geometric shapes; the content owner must decide whether it needs descriptive `alt` text or `alt=""` (aligned with `F-02`). |
| `2.1.1 Keyboard` — control activation & custom behavior | Not tested | Automated Tab traversal reached all 3 interactive controls, but Enter/Space activation and any real submission behavior were not manually tested. |
| `1.4.10 Reflow` — 320 CSS px viewport | Not tested | Only the `1000x720` viewport was measured in this run. |
| Assistive technology (NVDA, JAWS, VoiceOver, TalkBack) | Not tested | No real screen reader or speech-input session was conducted. |

---

## 6. Untested Scope & Criteria Not Covered by Automation

### Untested Routes, States, Viewports & Coverage Gaps

- **Routes / pages not tested:** None beyond the single local demo page (no linked pages exist in the fixture).
- **Interactive states not tested:** Typing into `#email`, activating `Join the workshop` or `→`, validation error states, and modal/dialog states (the demo contains no interactive scripts or form submission).
- **Viewports, zoom, and user preferences not tested:** Mobile/narrow viewports (including the `@media (max-width: 700px)` breakpoint and 320 CSS px reflow), 200% zoom, `forced-colors`, `reduced-motion`, and dark mode (`scan_page_matrix` was not run).
- **Frames or nodes not evaluated:** None on the tested page (`unscannedFrames: []`, no truncated nodes or elements).

### Criteria Automation Cannot Verify

Automation did not verify criteria requiring human judgement or real assistive technology, including alt-text accuracy (`1.1.1`), media captions/transcripts (`1.2.x`), visual-vs-semantic structure (`1.3.1`), sensory instructions (`1.3.3`), use of color alone (`1.4.1`), images of text (`1.4.5`), 320 CSS px reflow (`1.4.10`), hover/focus popovers (`1.4.13`), full keyboard operability (`2.1.1`), timing/auto-updates (`2.2.x`), flashing (`2.3.1`), link/heading/label descriptiveness (`2.4.4`, `2.4.6`, `2.4.9`), pointer gestures/cancellation/dragging (`2.5.1`, `2.5.2`, `2.5.7`), language of parts (`3.1.2`), predictability (`3.2.x`), error suggestion/prevention/authentication (`3.3.x`), live-region announcements (`4.1.3`), and real screen reader / voice control testing. See [manual-checks.md](../manual-checks.md).

---

## 7. Evidence Artifacts Index

| Artifact | Producer Tool | URL / State / Viewport | Notes |
| --- | --- | --- | --- |
| [accessibility-demo.html](accessibility-demo.html) | Checked-in local fixture | `http://127.0.0.1:8765/accessibility-demo.html` | Intentionally flawed local HTML demo page with zero external requests |
| [scan-page-annotated.png](scan-page-annotated.png) | `scan_page` (`annotateScreenshot: true`) | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | Full-page annotated screenshot; marked 4 of 4 violating nodes |
| [audit-site.json](audit-site.json) | `audit_site` (`strategy: "provided"`) | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | Report `v2`: 4 Axe violations, 1 Axe incomplete, 0 unscanned frames |
| [audit-keyboard.json](audit-keyboard.json) | `audit_keyboard` (`maxTabs: 10`) | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | Report `v1`: 4 unique focus stops, no skip link, 6 focus-visibility hits on 2 buttons |
| [audit-screen-reader.json](audit-screen-reader.json) | `audit_screen_reader` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | Report `v1`: 18 elements analyzed, 2 `missing-accessible-name` findings (`e15`, `e18`) |
| [audit-text-spacing.json](audit-text-spacing.json) | `audit_text_spacing` | `http://127.0.0.1:8765/accessibility-demo.html` — Initial load (`1000x720`) | Report `v1`: 10 text elements measured, 0 clipping/overlap findings |
