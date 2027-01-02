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

import type { BrowserContextOptions, LaunchOptions } from 'playwright-core';

export type ToolCapability =
  | 'core'
  | 'pdf'
  | 'install'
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
  /** Optional, local-first observability. Screenshots can contain sensitive data. */
  telemetry?: {
    enabled?: boolean;
    detail?: 'standard' | 'detailed';
    screenshots?: 'off' | 'failures' | 'audits' | 'all';
    maxScreenshots?: number;
    maxStorageMb?: number;
    maxTotalStorageMb?: number;
    retentionDays?: number;
  };

  tabGroup?: boolean;

  /**
   * Close all tabs of the session, including user-picked tabs, when the client
   * disconnects in extension mode (`--extension` or `--connect-tool`). Clicking
   * Disconnect in the extension UI leaves tabs open. Requires Playwright
   * Extension > 0.6.0; older extensions ignore the parameter. Rejected outside
   * extension mode.
   */
  closeTabsOnDisconnect?: boolean;

  browser?: {
    browserName?: 'chromium' | 'firefox' | 'webkit';

    /**
     * Keep the browser profile in memory, do not save it to disk.
     */
    isolated?: boolean;

    /**
     * Path to a user data directory for browser profile persistence.
     * By default, ordinary local launches reuse a profile per browser and
     * working directory. Set isolated to true for a fresh in-memory profile.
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
    launchOptions?: LaunchOptions;

    /**
     * Context options for the browser context.
     *
     * This is useful for settings options like `viewport`.
     */
    contextOptions?: BrowserContextOptions;

    /**
     * Chrome DevTools Protocol endpoint to connect to an existing browser instance in case of Chromium family browsers.
     */
    cdpEndpoint?: string;

    /**
     * Whether the CDP-attached or CDP-launched browser is running locally and can read the same files as the server.
     * When true, Playwright passes uploaded files by path instead of sending them over the connection (which has a 50 MB limit).
     * Defaults to `false`.
     */
    cdpIsLocal?: boolean;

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
     * port (`example.com:443` matches `https://example.com/`). `:*` matches every port, including the default port.
     * One trailing dot (`example.com.`) names the same host; several trailing dots do not.
     * Nonempty restrictions reject Firefox/WebKit and external or custom-context connections.
     */
    allowedOrigins?: string[];

    /**
     * Host patterns to block, including HTTP redirect destinations; takes precedence over allowedOrigins.
     * An entry without a port blocks the host on every port; an entry with a port blocks only that effective
     * port, including a default port. `:*` blocks every port. Trailing-dot hosts (`example.com.`, and spellings
     * with several dots) also match.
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
     * How long to wait after each action for triggered work to settle before responding. Defaults to 500ms.
     */
    settle?: number;

    /**
     * End the settle delay early once the page has no pending timers, animations, requests or other tracked work.
     * Adds a tracking script to every page, and requires a browser this server launches. Pages it cannot
     * follow keep the full delay. Defaults to false.
     */
    smartSettle?: boolean;

    /**
     * Release the default browser context after this many idle milliseconds. Zero (the default) disables it.
     * Explicit browser sessions retain their separate idle TTL.
     */
    idle?: number;
  };
};
