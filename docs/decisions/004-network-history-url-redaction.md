# ADR-004: Retained network diagnostics and URL presentation

## Status

Accepted, 2026-10-21. Implements #289 and #290 without changing browser dependencies.

## Context

The previous request list reset on explicit `browser_navigate` and assigned positions starting at one. Reusing an old index after navigation could select an unrelated request. Login redirects and multi-page audits also lost earlier diagnostics. URLs in tool output and session files could include query or fragment grant values, independent of the existing header/body redaction policy.

## Decisions

Updated for #455: start the default list at the first request of the latest committed main-frame navigation, including redirects. This replaces the explicit-only boundary so that the list follows the current page across clicks, form submissions and back navigation. Same-document changes and uncommitted attempts keep the current list. Retain up to 200 current requests; `all: true` adds up to 200 earlier requests. Keep the explicit navigation boundary for console messages because there is no equivalent history option. Retention is per tab within its browser session, not shared across tabs or sessions.

Assign monotonically increasing tab-lifetime IDs. Keep the public detail argument named `index`, but resolve it by retained ID instead of array position. Both list modes use the same IDs. Eviction removes the oldest historical IDs without recycling them. Missing IDs return an error. Late responses can update retained entries but cannot reinsert evicted requests or overwrite current-navigation status. Close and disposal release both lists.

Adopt opt-in `redactUrlParams`, `--redact-url-params` and `PLAYWRIGHT_MCP_REDACT_URL_PARAMS`. Lists replace lower-precedence lists (CLI, environment, config file); explicit empty values disable redaction. Adopt the upstream Playwright matcher: compile one case-insensitive regular expression per owner, escaping configured names as literals, then replace nonempty values after `?`, `&` or `#`. Keys are not decoded, and text need not parse as a URL. This deliberately replaces the initial custom-parser scope with upstream literal-key and delimiter semantics; raw whitespace, quotes and other upstream delimiters end a match, leaving suffixes unchanged. Use URL-safe `REDACTED`, not angle brackets that break Markdown autolinks.

Apply the same presentation policy to tool-result text and structured string values, progress messages, tool-list display fields and saved session Markdown/snapshot YAML. Preserve original runtime arguments and objects. The MCP server boundary is the single redaction point for results, errors and progress, including proxy/provider results; the interactive REPL, which calls the backend directly, applies the same helper. Session action-update matching uses the same redacted representation as its original write.

This is not a secrecy guarantee. Raw reports, find exports, saved code, downloads, traces, images, embedded resources, resource links, schemas, structured property keys, startup/debug/protocol errors and runtime state are deliberately unchanged. The README coverage table is the public contract. Percent-encoded keys and whole encoded URL blobs are not decoded, and parameter-shaped prose can match the opt-in renderer. [UPSTREAM.md](../../UPSTREAM.md) records the pinned source and local adaptations.

The extension UI change in upstream Playwright #43258 cannot be copied here: this repository vendors the relay, not that UI. Preserve the supported extension-token/CDP-token handoff rather than changing browser requests or Chrome arguments.

## Alternatives

- Do not retain history: preserves positional numbering but loses earlier diagnostics and leaves stale-index ambiguity.
- Renumber the combined list: rejected because an ID could refer to a different request after navigation or eviction.
- Start a new list when a navigation request begins: rejected because a download or 204 response can leave the current document in place.
- Rewrite every artifact: rejected because binary/native traces and browser state have different formats and lifetimes; text replacement would create false assurances or damage evidence.
- Redact only normal result text: rejected because structured data, proxy errors, progress, WebMCP descriptions and saved session snapshots would bypass the selected policy.

## Verification

Behavioral regressions cover retained IDs, navigation, eviction, failures, late responses and tab/session isolation. Native Chromium/MCP checks verify that actual navigation and captured request URLs retain synthetic values while displayed responses and session files mask them. A raw accessibility report remains unchanged as an explicit exclusion. Separate regressions exercise forwarded errors/progress and session-recorder rewrites, with disabled controls. Focused cases document encoded-key non-matches and visible suffixes after raw delimiters.
