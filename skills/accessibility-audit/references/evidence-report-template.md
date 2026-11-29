# Accessibility audit evidence template

Copy the Markdown below for a new review. Use your own run and finding IDs to link observations to artifacts. A retained `scanId` is session-scoped: save or quote the original response or retrieved nodes before the session ends. Link JSON or screenshots only if captured; a later scan is a separate run. See the [worked example](worked-example/evidence-report.md) and [manual checklist](manual-checks.md).

```markdown
# Accessibility review: [site or flow]

## Scope and environment

- Requested scope: [routes, flows and states]
- Exclusions: [URLs, selectors, disabled rules and reasons]
- Target standard and edition: [e.g. WCAG 2.2 AA; record BITV 2.0 if applicable]
- Date, scanner, axe-core, Playwright and browser versions: [...]
- Connection mode and relevant configuration: [e.g. isolated Chromium, selected Axe tags]

Recording a target does not supply a BITV mapping or a conformance verdict.

## Runs and coverage

| Run ID | URL and UI state | Viewport, zoom and media | Tool, options and optional scanId | Evidence |
| --- | --- | --- | --- | --- |
| R1 | ... | ... | ... | Quoted result, saved response, or links to captured artifacts |

Coverage limits: [truncation, skipped or failed pages, unmeasured elements or frames].

## Automated findings

Repeat for each observed finding, most severe first:

- Finding ID, tool rule/check ID, impact and applicable criterion: [...]
- Run ID, affected route/state/viewport, selector or snapshot ref and count: [...]
- Observed evidence: [quote the original rule/node or link its saved response; include JSON or screenshot links if captured]
- Likely user impact, suggested fix and remediation reference: [...]

## Incomplete results

[Run ID, rule, target, why the tool could not decide, evidence link, follow-up and disposition. Do not count as a violation or pass.]

## Manual checks and heuristic observations

[Separate the automated signal from any human check. Record method, browser/AT, state, observed result and evidence; mark anything not verified as open.]

## Untested scope

[List untested routes, states, viewports and criteria. Zero findings in tested states do not establish conformance.]
```
