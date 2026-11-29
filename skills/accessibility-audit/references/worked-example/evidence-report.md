# Weekend Workshop: automated evidence example

**Scope:** WCAG 2.2 Level AA, initial load of the [local demo](accessibility-demo.html) at `http://127.0.0.1:8765/accessibility-demo.html`, 1000 × 720 CSS pixels. This example covers the two Axe runs below. No selectors or rules were excluded; the single provided URL did not match the default logout/signout exclusion.

**Environment:** 2026-11-29 UTC; scanner 5.0.1, axe-core 4.14.0, Playwright 1.65.1, headless Chromium 159.0.8154.6 on macOS arm64. Both runs used WCAG 2.0, 2.1 and 2.2 A and AA tags with incomplete results included.

| Run | Tool | Evidence |
| --- | --- | --- |
| R1 | `scan_page`, retained scan ID `scan_53121f73-9d12-4870-90a9-1b9c84aecc30` | [Annotated screenshot](scan-page-annotated.png); the scan ID was session-scoped, not a permanent link. |
| R2 | `audit_site`, provided URL, started 10:08:52 UTC | [JSON report](audit-site.json); one page scanned, no reported unscanned frames. |

## Automated findings

Each rule below affected one node. Look up its rule ID and selector under `pages[0].violations` in the [R2 report](audit-site.json); the [R1 screenshot](scan-page-annotated.png) shows the same four locations.

| Finding | Impact | Rule and target | Evidence and suggested fix |
| --- | --- | --- | --- |
| F-01 | Critical | `button-name` · `.icon` | The arrow button has no accessible name. Give it a label that describes its actual action. |
| F-02 | Critical | `image-alt` · `img` | The illustration has no text alternative. Describe its purpose, or use empty alt text if it is decorative. |
| F-03 | Critical | `label` · `#email` | “Email address” is a paragraph, not a label for the input. Associate a `<label for="email">` with the field. |
| F-04 | Serious | `color-contrast` · `.muted` | Axe measured 2.09:1 against white for “All materials are included.” Increase the contrast to at least 4.5:1. |

## Incomplete results

I-01: In R2, Axe could not decide `color-contrast` on the arrow span because its only content was a non-text character. See `pages[0].incomplete` in the [JSON](audit-site.json). This is open for manual review, not a fifth violation or a pass.

## Manual checks

No assistive technology was used in these runs. Verify the button and field names with the target screen reader; ask the content owner whether the illustration conveys information. Neither check is recorded as passed.

## Untested scope

These two runs do not cover form interactions, other viewports, zoom, or a complete WCAG review. The [manual checklist](../manual-checks.md) covers additional questions automation cannot settle.

## Reproduce the two runs

Serve the checked-in fixture directory locally:

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory skills/accessibility-audit/references/worked-example
```

After `npm run build`, start the scanner at a `1000x720` viewport (for example `node cli.js --browser chromium --headless --isolated --viewport-size "1000, 720" --output-dir ./a11y-output interactive`). Enter one call at a time, waiting for the next `>` prompt before continuing:

```text
browser_navigate {"url":"http://127.0.0.1:8765/accessibility-demo.html"}
browser_snapshot {}
scan_page {"violationsTag":["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"],"includeIncomplete":true,"retainFindings":true,"annotateScreenshot":true}
audit_site {"strategy":"provided","urls":["http://127.0.0.1:8765/accessibility-demo.html"],"violationsTag":["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"],"includeIncomplete":true,"reportFile":"audit-site.json"}
```
