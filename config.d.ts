/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type * as playwright from 'playwright';

export type ToolCapability =
  | 'core'
  | 'tabs'
  | 'pdf'
  | 'history'
  | 'wait'
  | 'files'
  | 'install'
  | 'testing'
  | 'core-install' // Deprecated alias for 'install'; requires explicit opt-in.
  | 'core-tabs'
  | 'devtools'
  | 'vision'
  | 'verify';

/**
 * In JSON config files, relative filesystem paths resolve from the config file's
 * directory: outputDir; browser.userDataDir, allowedUploadDirs and cdpLaunch.cwd;
 * launchOptions executablePath, downloadsPath, tracesDir and artifactsDir;
 * contextOptions storageState (string only), recordHar.path, recordVideo.dir and
 * clientCertificates certPath, keyPath and pfxPath. Absolute paths and storage
 * state objects are unchanged. CLI, environment and programmatic paths remain
 * relative to the server working directory. CLI > environment > config file.
 */
export type Config = {
  tabGroup?: boolean;

  browser?: {
    browserAgent?: string;

    browserName?: 'chromium' | 'firefox' | 'webkit';

    /**
     * Keep the browser profile in memory, do not save it to disk.
     */
    isolated?: boolean;

    /**
     * Path to a user data directory for browser profile persistence.
     * Temporary directory is created by default.
     */
    userDataDir?: string;

    /**
     * Chrome profile directory name used in extension mode (for example
     * "Default" or "Profile 1"); defaults to the last-used profile that
     * has the extension installed.
     */
    profileDirName?: string;

    /**
     * Launch options passed to
     * @see https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context
     *
     * This is useful for settings options like `channel`, `headless`, `executablePath`, etc.
     */
    launchOptions?: playwright.LaunchOptions;

    /**
     * Context options for the browser context.
     *
     * This is useful for settings options like `viewport`.
     */
    contextOptions?: playwright.BrowserContextOptions;

    /**
     * Chrome DevTools Protocol endpoint to connect to an existing browser instance in case of Chromium family browsers.
     */
    cdpEndpoint?: string;

    /**
     * Additional HTTP headers to send with the CDP connect request. Useful for
     * endpoints that require header-based authentication (for example
     * `{ "Authorization": "Bearer <token>" }`).
     */
    cdpHeaders?: Record<string, string>;

    /**
     * Timeout in milliseconds for connecting to the CDP endpoint. Defaults to 30000 (30 seconds).
     */
    cdpTimeout?: number;

    /**
     * Launch a Chromium-based desktop app with CDP enabled and attach to it.
     * Across the config file, environment and CLI, `command`, `args`, `cwd`
     * and `env` come together from the highest-precedence layer that sets a
     * command; `port` and `startupTimeoutMs` merge field by field, so a config
     * file may set only those (without `command`) for a command given on the
     * CLI or in the environment. Any launch setting, in any layer, fails
     * startup when no layer sets a command.
     */
    cdpLaunch?: {
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      port?: number;
      startupTimeoutMs?: number;
    };

    /**
     * Remote endpoint to connect to an existing Playwright server.
     */
    remoteEndpoint?: string;

    /**
     * Directories that browser_file_upload and browser_drop may read files from.
     * When unset (default), any absolute path is allowed; when set, upload
     * canonical file paths must stay inside these directories. Restricted
     * uploads accept regular files up to 50 MiB total per call. [] denies all;
     * non-empty lists require macOS or Linux with /proc/self/fd available.
     * Roots must exist and are canonicalized once at startup. null is invalid.
     * blank entries are invalid. Also PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS or
     * --allowed-upload-dirs (semicolon-separated; empty string means []).
     */
    allowedUploadDirs?: string[];
  },

  server?: {
    /**
     * The port to listen on for SSE or MCP transport.
     */
    port?: number;

    /**
     * The host to bind the server to. Default is localhost. Use 0.0.0.0 to bind to all interfaces.
     */
    host?: string;

    /**
     * When set, HTTP transport requests must carry `Authorization: Bearer <token>`.
     * Blank or malformed tokens are rejected. Requires a loopback listener;
     * remote access must use a TLS reverse proxy. Also configurable through
     * PLAYWRIGHT_MCP_AUTH_TOKEN.
     */
    authToken?: string;
  },

  capabilities?: ToolCapability[];

  /** Exact tool names enabled in addition to core and capability tools. Not a whitelist. */
  allowedTools?: string[];

  /** Exact tool names hidden and rejected on invocation. Takes precedence over allowedTools. */
  blockedTools?: string[];

  redactUrlParams?: string[];

  vision?: boolean;

  /**
   * Whether to save the Playwright trace of the session into the output directory.
   */
  saveTrace?: boolean;

  saveSession?: boolean;

  outputDir?: string;

  /**
   * Render output paths relative to the server working directory or as absolute paths.
   * Omit to preserve legacy rendering. Does not change file locations or resource URIs.
   */
  filePaths?: 'relative' | 'absolute';

  network?: {
    /**
     * Host patterns to allow for locally launched Chromium HTTP(S) requests and page WebSockets.
     * Default is to allow all; blockedOrigins takes precedence. Worker WebSockets are not filtered.
     * Host patterns match only the request hostname. An entry without a port allows only the scheme's default
     * port; an entry with a port matches the request's effective port by numeric value, including a default
     * port (`example.com:443` matches `https://example.com/`).
     * One trailing dot (`example.com.`) names the same host; several trailing dots do not.
     * Nonempty restrictions reject Firefox/WebKit and external or custom-context connections.
     */
    allowedOrigins?: string[];

    /**
     * Host patterns to block, including HTTP redirect destinations; takes precedence over allowedOrigins.
     * An entry without a port blocks the host on every port; an entry with a port blocks only that effective
     * port, including a default port. Trailing-dot hosts (`example.com.`, and spellings with several dots) also match.
     * Same connection and worker-WebSocket limitations as allowedOrigins.
     */
    blockedOrigins?: string[];
  };

  /**
   * Image response policy. Defaults to "allow"; "auto" is a legacy alias for "allow".
   * "omit" excludes images. "only" omits text from successful responses containing images,
   * but preserves errors, browser lifecycle notices, structured content and resource links. Responses without images keep text.
   */
  imageResponses?: 'allow' | 'omit' | 'auto' | 'only';

  snapshot?: {
    /**
     * Include each element's bounding box as [box=x,y,width,height] in snapshots.
     * Coordinates are viewport-relative CSS pixels.
     */
    boxes?: boolean;

    /**
     * How snapshots that a tool includes after its action are sent. Defaults to "incremental": when this connection
     * was already sent a snapshot of the same document, only changed nodes (with their ancestors) and removed nodes
     * are sent, and on large pages long runs of same-structure siblings are elided, with the complete tree saved to
     * the output directory. "full" always sends the complete tree, and so does "incremental" when blockedTools
     * includes browser_snapshot. browser_snapshot never sends a change list or an automatically elided tree; its
     * explicit compress option still collapses nodes. In both modes, a response whose tab is no longer the current
     * tab, or was closed, when it goes out sends one "omitted" line instead of that tab's tree; the line names
     * browser_tabs and browser_snapshot only when this server lets the client call them. A snapshot counts as sent,
     * and an elided tree's file is kept, when the server serializes the response, whether or not the client reads
     * it; after a cancelled or timed-out call whose result you are not sure you got, call browser_snapshot.
     */
    mode?: 'incremental' | 'full';
  };

  timeouts?: {
    /**
     * Maximum time in milliseconds for page navigation. Defaults to 60000ms (60 seconds).
     */
    navigationTimeout?: number;

    /**
     * Default timeout for all Playwright operations (clicks, fills, etc). Defaults to 5000ms (5 seconds).
     */
    defaultTimeout?: number;

    /**
     * Longest wait after each action for triggered work to settle before responding. Defaults to 500ms.
     * With settleMode "adaptive" or "adaptive-audits", Chromium can end it early after interactive browser_* tools; 0 skips it.
     */
    settle?: number;

    /**
     * How the settle wait and audit waits end. Defaults to "fixed": every wait runs its full length and no probe runs
     * in the page. It runs the same waits in the server as earlier versions, but does not promise that the next call
     * samples the page at the same moment: responses are smaller and reach the client sooner, and each client paces
     * its calls differently. To audit a change that lands late, wait for it first (browser_wait_for) or audit again.
     * "adaptive" is opt-in: in Chromium the post-action wait of the interactive browser_* tools ends early when the
     * page shows no sign of pending work, so an action can return before late page work; audit waits (audit_site's
     * waitAfterNavigationMs, audit_keyboard's settleAfterKeyMs) run in full, and a scan_* or audit_* tool first waits
     * for the unfinished full waits of earlier fast actions on the same tab of the same server. That narrows the gap
     * but does not close it: an audit can still sample earlier than in "fixed" mode and miss a late change after
     * several fast actions in a row, when late work lands after the full wait but before "fixed" mode would have
     * finished building a large response, when another MCP server or client drives the same page, or for work the
     * probe cannot see (see the README). "adaptive-audits" also ends those audit waits early and carries nothing, so
     * an audit can start right after an action.
     */
    settleMode?: 'fixed' | 'adaptive' | 'adaptive-audits';

    /**
     * Release the default browser context after this many idle milliseconds. Zero (the default) disables it.
     * Explicit browser sessions retain their separate idle TTL.
     */
    idle?: number;
  };
};
