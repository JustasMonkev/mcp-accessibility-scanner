# Page-registered WebMCP tools

This integration follows [Playwright #42671](https://github.com/microsoft/playwright/pull/42671) ([upstream implementation](https://github.com/microsoft/playwright/commit/78ff426)), adapted for the scanner's independent tool registry and explicit browser sessions. It lets an agent prepare application state before an accessibility audit; it does not replace the audit itself.

## Discovery and scope

After navigating to a page, request MCP `tools/list`. A supported `document.modelContext` or `navigator.modelContext` API contributes dynamic tools alongside the built-in tools. The server does not install a polyfill, enable browser flags, launch a standalone browser solely to list tools, or upgrade Playwright. Non-isolated CDP requests reconnect to their configured shared browser when listing or calling page tools. Without `PLAYWRIGHT_MCP_EXTENSION_TOKEN`, extension mode attaches only for a tool call, because attaching waits for the user to approve the connection; its page tools are listed once a call has connected the browser in a stateful session. Stateless (handshake-free) extension requests need the token for their listings to include page tools, since each request attaches afresh. Page tools are best-effort in a listing: if the shared browser cannot be reached, the built-in tools are still returned and the failure is logged. Cancelling such a request releases it at once; an attachment still in progress never opens a page for it afterwards and is released with the request's browser context.

Names have the shape `webmcp_<sanitized name>_<identity hash>` and are at most 64 characters. Use the returned name verbatim. The identity is stable across enumeration changes within one browser-session scope and live frame/document, but changes with navigation or registration metadata/schema changes. Identical names in different frames or sessions cannot be substituted for one another. A stale or wrong-scope name fails before invocation.

The default session is selected when routing metadata is absent. For an explicit session, use the handle from `browser_session_open` in request metadata on **both** listing and invocation. The following are method parameters, not complete protocol envelopes; retain any other metadata required by the negotiated MCP revision.

`tools/list` parameters:

```json
{
  "_meta": { "browserSessionId": "bs_your_handle" }
}
```

`tools/call` parameters:

```json
{
  "name": "webmcp_exact_name_returned_by_tools_list",
  "_meta": { "browserSessionId": "bs_your_handle" },
  "arguments": { "browserSessionId": 42, "_meta": "page-owned argument" }
}
```

In that example, `42` and `"page-owned argument"` are passed unchanged to the page. They never select a server session. With `--save-session`, such a call records its handle in a separate `Metadata` block of `session.md`, so the logged arguments stay exactly as the page received them. Discovery does not enumerate session handles, and an unknown handle does not fall back to the default session. Explicit-session identities survive new per-request backends while their shared registry context remains alive. Stateless shared-browser defaults use a factory-scoped identity and a document-local marker, so reconnecting Playwright wrappers preserves names until the document or registration changes.

## Notifications and caching

A stateful backend observes the scope of its last completed `tools/list` request. It checks again one second after a completed refresh and after tool calls, coalesces overlapping reads, and emits `notifications/tools/list_changed` only when the advertised descriptors change. This includes page registrations made between MCP calls. A frame evaluation that exceeds the discovery deadline is not reissued until the original protocol request settles, preventing hung pages from accumulating pending browser requests. Notifications are hints to re-list, not tool definitions themselves.

A stateless response does not retain an observer. Shared stateless provider clients have no persistent notification recipient. Browser and proxy backends do not inherit a factory's old one-hour cache hint; clients should re-list using the conservative zero-TTL result. Both the direct and VS Code proxies forward listing metadata and cancellation. Explicit sessions remain host-routed after VS Code provider switches, while page arguments cannot change the destination. Owned stateful clients forward list-change notifications. A direct-proxy provider switch is announced as a list change without listing either provider's tools, since that would run page discovery nobody requested.

## Trust and bounds

Page names, schemas, descriptions, titles, results and thrown errors remain untrusted. The server advertises page tools with `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false` and `openWorldHint: true`, regardless of page claims. Registration is not permission to perform a consequential action.

Discovery considers at most 32 frames through the existing four-worker pool, with a five-second overall deadline. The 128-tool budget is divided across the enumerated frames before browser serialization (unused per-frame slots are not redistributed). This also bounds the aggregate registrations transferred during each refresh, rather than merely truncating the final list. It caps each schema at 16 KiB, each description at 2,048 characters and each title at 256 characters. Descriptors are checked with the MCP SDK’s tool schema before publication, so malformed `required` or `properties` fields cannot invalidate the complete tool list. Each input schema is also walked at every subschema location, following local `#/…` `$ref` targets, and compiled with the validator that later checks call arguments, so a malformed nested schema is omitted instead of being advertised as an unusable tool. `pattern` and `patternProperties` are rejected wherever they define a subschema, because the server would run the page's regular expressions; the same words inside annotation data such as `default` or `examples` are accepted. Non-local or percent-encoded `$ref`s, `$dynamicRef`, `$recursiveRef` and nested `$id`s are unsupported (JSON Pointer `~0`/`~1` escapes are supported). `format` keywords are advertised unchanged but not checked by the server, since several of the validator's format expressions backtrack on crafted arguments; the page remains responsible for enforcing them. A registration without a schema, or whose schema omits the root `type`, is advertised as an object schema; one that declares any other root type is omitted rather than widened. A page can replace any global that code running inside it uses, so in-page checks only spare the discovery budget and transfer: each frame returns one length-bounded string, discovery failures stay in the page, and the server repeats every check on what arrives. Malformed, oversized, unsupported, detached or timed-out registrations are omitted. A frame's discovery read that outlives one listing's deadline is shared by later listings, each under its own deadline, rather than reissued. Therefore an empty or partial listing is not a completeness claim about the page. Large data-URL payloads in frame labels, titles, descriptions, results and errors are shortened.

Invocation checks the active tab, live frame/document and registration descriptor again before executing. Arguments and results are limited to 256 KiB, and page errors to 2 KiB of UTF-8. Argument validation runs synchronously, and some schemas (`uniqueItems` over objects, combinators over a recursive `$ref`) make it slow for small arguments, so it is interrupted after 500 ms and the call is rejected. The page measures results and errors with operations it cannot override before they cross the browser connection, and the server checks results again. Waiting is bounded by the tab's operation timeout and the MCP request's cancellation signal. Timers and cancellation listeners are removed on completion. A timeout or cancellation only stops the server waiting: a started page action may still finish and is never retried automatically. Until it settles, the same registration cannot be invoked again, including by other clients listing the same shared browser page. The page records its own in-flight calls, so this also holds after a dropped browser connection has ended the server's wait. Schemas are compiled within the five-second discovery deadline, yielding between compilations; registrations left uncompiled are omitted. Schemas using `$async` are omitted. Modal-blocked calls fail rather than reporting a successful no-op.

## Verification

With the repository's dependencies installed:

```bash
bun run test -- tests/webmcp/webmcp.test.ts tests/webmcp/webmcp-backend.test.ts tests/webmcp/webmcp-proxy.test.ts
bun run lint
bun run build
```

For the browser-boundary fixture, install the pinned Chromium build, then run:

```bash
bun x playwright-core install chromium
WEBMCP_BROWSER_TEST=1 bun run test -- tests/webmcp/webmcp-browser.test.ts
```

`WEBMCP_BROWSER_EXECUTABLE_PATH` can select an already-provisioned Chromium executable. `WEBMCP_BROWSER_NO_SANDBOX=1` is only for an isolated test container that requires it; it is not a recommended production browser setting.

The browser suite includes a deterministic API fixture for timeout/cancellation and native Chromium tests using `document.modelContext.registerTool`. Native cases run through the real MCP SDK and browser backend, verifying discovery, object input received exactly once per call, same-name frame isolation, stale-name rejection and fresh external-CDP connections. They explicitly enable Chromium’s `WebMCP` feature for the test; production launch flags remain user-controlled.

On October 20, 2026, paired Playwright `1.63.0` passed all three browser cases on macOS 26.5.2 arm64 / Node `26.5.0` with both bundled Chromium `153.0.8010.12` and externally selected Chromium `156.0.8078.4`. Before the adapter, 156 failed both native invocation cases while the JavaScript fixture passed. Chromium 153 exposes a native two-required-argument method accepting serialized JSON; 156 exposes a native one-required-argument method accepting an object. The bridge selects object input only for that native signature, keeps JSON strings for JavaScript shims and never retries on an invocation error. This does not establish Firefox or exact Chromium 155 conformance, nor require changing the dependency pins.
