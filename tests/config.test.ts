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

import fc from 'fast-check';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, onTestFinished, vi } from 'vitest';
import { resolveConfig, resolveCLIConfig, outputFile, parseCdpHeaders, resolveOutputDir } from '@/config';
import { uploadDirectoryList } from '@/optionLists';
import type { Config } from '@root/config';
import { contextFactory } from '@/browser/browserContextFactory';
import { makeTempDir } from '@tests/helpers/fixtures';

async function writeConfigFile(config: Config): Promise<string> {
  const dir = await makeTempDir('mcp-config-test-');
  const configFile = path.join(dir, 'config.json');
  await fs.promises.writeFile(configFile, JSON.stringify(config), 'utf-8');
  return configFile;
}

describe('Config', () => {
  // Start each precedence test without settings inherited from the developer's shell.
  beforeEach(() => {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('PLAYWRIGHT_MCP_'))
        vi.stubEnv(name, undefined);
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  describe('config-file filesystem paths', () => {
    it.each(['relative', 'absolute'])('resolves supported %s paths without changing other options', async mode => {
      const configFile = await writeConfigFile({});
      const configDir = path.dirname(configFile);
      const stored = (name: string) => mode === 'absolute' ? `${configDir}/./${name}` : `./${name}`;
      const expected = (name: string) => mode === 'absolute' ? stored(name) : path.join(configDir, name);
      await fs.promises.mkdir(path.join(configDir, 'uploads'));
      const build = (resolve: (name: string) => string, uploadDirs: string[]) => ({
        outputDir: resolve('reports'),
        browser: {
          userDataDir: resolve('profile'),
          allowedUploadDirs: uploadDirs,
          profileDirName: 'Profile 1',
          cdpLaunch: { command: './app', args: ['./argument'], cwd: resolve('app-cwd') },
          launchOptions: {
            executablePath: resolve('browser'), downloadsPath: resolve('downloads'),
            tracesDir: resolve('traces'), artifactsDir: resolve('artifacts'),
            args: ['--load-extension=./extension'], proxy: { server: 'http://proxy.test:3128' },
          },
          contextOptions: {
            storageState: resolve('auth.json'),
            recordHar: { path: resolve('network.har'), urlFilter: '**/api/**' },
            recordVideo: { dir: resolve('videos'), size: { width: 640, height: 480 } },
            clientCertificates: [
              { origin: 'https://example.com', certPath: resolve('cert.pem'), keyPath: resolve('key.pem') },
              { origin: 'https://other.test', pfxPath: resolve('client.pfx'), passphrase: './secret' },
            ],
          },
        },
      });
      await fs.promises.writeFile(configFile, JSON.stringify(build(stored, [stored('uploads')])));
      const config = await resolveCLIConfig({ config: path.relative(process.cwd(), configFile) });
      expect(config).toMatchObject(build(expected, [await fs.promises.realpath(path.join(configDir, 'uploads'))]));
    });

    it.each(['file', 'env', 'cli'])('writes output physically relative to the %s source and preserves override precedence', async source => {
      const configFile = await writeConfigFile({ outputDir: './reports' });
      const configDir = path.dirname(configFile);
      const originalCwd = process.cwd();
      const launchDir = path.join(configDir, 'client-cwd');
      await fs.promises.mkdir(launchDir);
      try {
        process.chdir(launchDir);
        if (source !== 'file')
          vi.stubEnv('PLAYWRIGHT_MCP_OUTPUT_DIR', './env-reports');
        const config = await resolveCLIConfig({ config: '../config.json', outputDir: source === 'cli' ? './cli-reports' : undefined });
        const report = await outputFile(config, 'proof.txt', true);
        await fs.promises.writeFile(report, 'report contents');
        const expected = source === 'file' ? path.join(configDir, 'reports', 'proof.txt') : path.join(launchDir, `${source}-reports`, 'proof.txt');
        expect(await fs.promises.realpath(report)).toBe(await fs.promises.realpath(expected));
        expect(await fs.promises.readFile(expected, 'utf8')).toBe('report contents');
        expect(fs.existsSync(source === 'file' ? path.join(launchDir, 'reports') : path.join(configDir, 'reports'))).toBe(false);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('anchors paths to their source after file, environment and CLI precedence', async () => {
      const file = await writeConfigFile({});
      const segment = fc.stringMatching(/^[a-z][a-z0-9]{0,12}$/);
      await fc.assert(fc.asyncProperty(segment, fc.boolean(), fc.boolean(), async (leaf, env, cli) => {
        const [filePath, envPath, cliPath] = [`./file/${leaf}`, `./env/${leaf}`, `./cli/${leaf}`];
        await fs.promises.writeFile(file, JSON.stringify({ outputDir: filePath, browser: { contextOptions: { storageState: filePath } } }));
        vi.stubEnv('PLAYWRIGHT_MCP_CONFIG', file);
        vi.stubEnv('PLAYWRIGHT_MCP_OUTPUT_DIR', env ? envPath : undefined);
        vi.stubEnv('PLAYWRIGHT_MCP_STORAGE_STATE', env ? envPath : undefined);
        const config = await resolveCLIConfig(cli ? { outputDir: cliPath, storageState: cliPath } : {});
        const expected = cli ? cliPath : env ? envPath : path.join(path.dirname(file), filePath);
        expect(config.outputDir).toBe(expected);
        expect(config.browser.contextOptions.storageState).toBe(expected);
      }), { numRuns: 16 });
    });

    it('keeps CLI and environment browser paths cwd-relative with CLI taking precedence', async () => {
      const configFile = await writeConfigFile({ browser: {
        userDataDir: './file-profile', allowedUploadDirs: ['./missing-file-uploads'],
        launchOptions: { executablePath: './file-browser' },
        contextOptions: { storageState: './file-auth.json' },
        cdpLaunch: { command: 'file-app', cwd: './file-cwd' },
      } });
      const uploadDir = path.dirname(configFile);
      vi.stubEnv('PLAYWRIGHT_MCP_USER_DATA_DIR', './env-profile');
      vi.stubEnv('PLAYWRIGHT_MCP_EXECUTABLE_PATH', './env-browser');
      vi.stubEnv('PLAYWRIGHT_MCP_STORAGE_STATE', './env-auth.json');
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS', path.relative(process.cwd(), uploadDir));
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', 'env-app');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_CWD', './env-cwd');
      expect((await resolveCLIConfig({ config: configFile })).browser).toMatchObject({
        userDataDir: './env-profile', allowedUploadDirs: [await fs.promises.realpath(uploadDir)],
        launchOptions: { executablePath: './env-browser' }, contextOptions: { storageState: './env-auth.json' },
        cdpLaunch: { command: 'env-app', cwd: './env-cwd' },
      });
      expect((await resolveCLIConfig({ config: configFile, userDataDir: './cli-profile', executablePath: './cli-browser', storageState: './cli-auth.json', allowedUploadDirs: [], cdpLaunchCommand: 'cli-app', cdpLaunchCwd: './cli-cwd' })).browser).toMatchObject({
        userDataDir: './cli-profile', allowedUploadDirs: [],
        launchOptions: { executablePath: './cli-browser' }, contextOptions: { storageState: './cli-auth.json' },
        cdpLaunch: { command: 'cli-app', cwd: './cli-cwd' },
      });
    });

    it('preserves storage state objects and leaves programmatic paths unchanged', async () => {
      const storageState = { cookies: [], origins: [{ origin: 'https://example.com', localStorage: [{ name: 'path', value: './unchanged' }] }] };
      const input: Config = { outputDir: './reports', browser: { userDataDir: './profile', launchOptions: { executablePath: './browser' }, contextOptions: { storageState } } };
      expect((await resolveCLIConfig({ config: await writeConfigFile(input) })).browser.contextOptions.storageState).toEqual(storageState);
      const programmatic = await resolveConfig(input);
      expect(programmatic).toMatchObject({ outputDir: './reports', browser: { userDataDir: './profile', launchOptions: { executablePath: './browser' } } });
      expect(programmatic.browser.contextOptions.storageState).toBe(storageState);
    });

    it.each(['', '   '])('preserves blank file paths for existing validation: %j', async blank => {
      const outputConfig = await writeConfigFile({ outputDir: blank });
      await expect(resolveCLIConfig({ config: outputConfig })).rejects.toThrow('outputDir must not be blank');
      expect((await resolveCLIConfig({ config: outputConfig, outputDir: './override' })).outputDir).toBe('./override');
      const uploadConfig = await writeConfigFile({ browser: { allowedUploadDirs: [blank] } });
      await expect(resolveCLIConfig({ config: uploadConfig })).rejects.toThrow('allowedUploadDirs must not contain blank');
      expect((await resolveCLIConfig({ config: uploadConfig, allowedUploadDirs: [] })).browser.allowedUploadDirs).toEqual([]);
    });
  });

  describe('resolveConfig defaults and merging', () => {
    it('resolves defaults and merges browser, timeout, network and trace options', async () => {
      const defaults = await resolveConfig({});
      expect(defaults).toMatchObject({
        browser: { browserName: 'chromium' },
        timeouts: { navigationTimeout: 60000, defaultTimeout: 5000, settle: 500, smartSettle: false, idle: 0 },
        saveTrace: false,
        tabGroup: true,
        closeTabsOnDisconnect: false,
      });
      expect(defaults.filePaths).toBeUndefined();
      expect(defaults.redactUrlParams).toBeUndefined();

      const custom = await resolveConfig({
        timeouts: { navigationTimeout: 30000, defaultTimeout: 10000, settle: 250, idle: 2147483647 },
        network: { allowedOrigins: ['example.com'], blockedOrigins: ['ads.example.com'] },
        saveTrace: true,
        redactUrlParams: [' token ', 'API Key'],
      });
      expect(custom).toMatchObject({
        timeouts: { navigationTimeout: 30000, defaultTimeout: 10000, settle: 250, idle: 2147483647 },
        network: { allowedOrigins: ['example.com'], blockedOrigins: ['ads.example.com'] },
        saveTrace: true,
        redactUrlParams: ['token', 'API Key'],
      });
      expect((await resolveConfig({ browser: { browserName: 'firefox', launchOptions: { headless: true } } })).browser)
          .toMatchObject({ browserName: 'firefox', launchOptions: { headless: true } });
      expect((await resolveConfig({ redactUrlParams: [] })).redactUrlParams).toEqual([]);
    });
  });

  describe('smart settle', () => {
    it.each<[string, Config['browser']]>([
      ['a CDP endpoint', { cdpEndpoint: 'http://127.0.0.1:9222' }],
      ['a CDP launch command', { cdpLaunch: { command: 'app' } }],
      ['a remote endpoint', { remoteEndpoint: 'ws://127.0.0.1:1' }],
    ])('is rejected with %s', async (_label, browser) => {
      await expect(resolveConfig({ browser, timeouts: { smartSettle: true } })).rejects.toThrow('timeouts.smartSettle (--smart-settle) requires a browser launched by this server');
    });

    it('is rejected when it is not a boolean', async () => {
      await expect(resolveConfig({ timeouts: { smartSettle: 'false' as unknown as boolean } })).rejects.toThrow('timeouts.smartSettle must be a boolean; got "false".');
    });
  });

  describe('option precedence across file, environment and CLI', () => {
    it.each<{
      label: string;
      fileConfig: Config;
      envVar: string;
      envValue: string;
      cliOverrides: Record<string, unknown>;
      blankEnvs?: string[];
      pick: (config: Awaited<ReturnType<typeof resolveConfig>>) => unknown;
      expected: { file: unknown; env: unknown; cli: unknown };
    }>([
      {
        label: 'redactUrlParams',
        fileConfig: { redactUrlParams: ['file-secret'] },
        envVar: 'PLAYWRIGHT_MCP_REDACT_URL_PARAMS', envValue: ' token , code ',
        cliOverrides: { redactUrlParams: ['cli-secret'] },
        pick: c => c.redactUrlParams,
        expected: { file: ['file-secret'], env: ['token', 'code'], cli: ['cli-secret'] },
      },
      {
        label: 'allowedTools',
        fileConfig: { allowedTools: ['browser_pdf_save'] },
        envVar: 'PLAYWRIGHT_MCP_ALLOWED_TOOLS', envValue: 'browser_install, browser_mouse_move_xy',
        cliOverrides: { allowedTools: ['browser_pdf_save'] },
        pick: c => c.allowedTools,
        expected: { file: ['browser_pdf_save'], env: ['browser_install', 'browser_mouse_move_xy'], cli: ['browser_pdf_save'] },
      },
      {
        label: 'blockedTools',
        fileConfig: { blockedTools: ['browser_navigate'] },
        envVar: 'PLAYWRIGHT_MCP_BLOCKED_TOOLS', envValue: 'browser_evaluate',
        cliOverrides: { blockedTools: [] },
        pick: c => c.blockedTools,
        expected: { file: ['browser_navigate'], env: ['browser_evaluate'], cli: [] },
      },
      {
        label: 'filePaths',
        fileConfig: { filePaths: 'absolute' },
        envVar: 'PLAYWRIGHT_MCP_FILE_PATHS', envValue: 'relative',
        cliOverrides: { filePaths: 'absolute' },
        pick: c => c.filePaths,
        expected: { file: 'absolute', env: 'relative', cli: 'absolute' },
      },
      {
        label: 'imageResponses',
        fileConfig: { imageResponses: 'only' },
        envVar: 'PLAYWRIGHT_MCP_IMAGE_RESPONSES', envValue: 'omit',
        cliOverrides: { imageResponses: 'allow' },
        pick: c => c.imageResponses,
        expected: { file: 'only', env: 'omit', cli: 'allow' },
      },
      {
        label: 'closeTabsOnDisconnect',
        fileConfig: { closeTabsOnDisconnect: true },
        envVar: 'PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT', envValue: '0',
        cliOverrides: { closeTabsOnDisconnect: true },
        blankEnvs: ['', '   ', 'invalid'],
        pick: c => c.closeTabsOnDisconnect,
        expected: { file: true, env: false, cli: true },
      },
      {
        label: 'timeouts.idle',
        fileConfig: { timeouts: { idle: 1000 } },
        envVar: 'PLAYWRIGHT_MCP_TIMEOUT_IDLE', envValue: '2000',
        cliOverrides: { timeoutIdle: 0 },
        blankEnvs: ['', '  '],
        pick: c => c.timeouts.idle,
        expected: { file: 1000, env: 2000, cli: 0 },
      },
      {
        label: 'timeouts.smartSettle',
        fileConfig: { timeouts: { smartSettle: true } },
        envVar: 'PLAYWRIGHT_MCP_SMART_SETTLE', envValue: '0',
        cliOverrides: { smartSettle: true },
        pick: c => c.timeouts.smartSettle,
        expected: { file: true, env: false, cli: true },
      },
      {
        label: 'snapshot.boxes',
        fileConfig: { snapshot: { boxes: true } },
        envVar: 'PLAYWRIGHT_MCP_SNAPSHOT_BOXES', envValue: '0',
        cliOverrides: { snapshotBoxes: true },
        pick: c => c.snapshot?.boxes,
        expected: { file: true, env: false, cli: true },
      },
      {
        label: 'browser.profileDirName',
        fileConfig: { browser: { profileDirName: 'Default' } },
        envVar: 'PLAYWRIGHT_MCP_PROFILE_DIR_NAME', envValue: 'Profile 1',
        cliOverrides: { profileDirName: 'Profile 2' },
        blankEnvs: ['', '   '],
        pick: c => c.browser.profileDirName,
        expected: { file: 'Default', env: 'Profile 1', cli: 'Profile 2' },
      },
      {
        label: 'browser.cdpHeaders',
        fileConfig: {},
        envVar: 'PLAYWRIGHT_MCP_CDP_HEADERS', envValue: 'X-Env: from-env',
        cliOverrides: { cdpHeader: ['X-Cli: from-cli'] },
        pick: c => c.browser.cdpHeaders,
        expected: { file: undefined, env: { 'X-Env': 'from-env' }, cli: { 'X-Cli': 'from-cli' } },
      },
    ])('applies file < environment < CLI precedence for $label', async ({ fileConfig, envVar, envValue, cliOverrides, blankEnvs, pick, expected }) => {
      const config = await writeConfigFile(fileConfig);
      expect(pick(await resolveCLIConfig({ config }))).toEqual(expected.file);
      for (const blank of blankEnvs ?? []) {
        vi.stubEnv(envVar, blank);
        expect(pick(await resolveCLIConfig({ config }))).toEqual(expected.file);
      }
      vi.stubEnv(envVar, envValue);
      expect(pick(await resolveCLIConfig({ config }))).toEqual(expected.env);
      expect(pick(await resolveCLIConfig({ config, ...cliOverrides }))).toEqual(expected.cli);
    });

    it('lets empty env/CLI list values clear list options and honors explicit overrides', async () => {
      const config = await writeConfigFile({ redactUrlParams: ['file-secret'], allowedTools: ['browser_pdf_save'], blockedTools: ['browser_navigate'], imageResponses: 'only' });
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', '');
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_TOOLS', '');
      vi.stubEnv('PLAYWRIGHT_MCP_BLOCKED_TOOLS', ' ');
      vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', 'allow');
      expect(await resolveCLIConfig({ config })).toMatchObject({ redactUrlParams: [], allowedTools: [], blockedTools: [], imageResponses: 'allow' });
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', ' ');
      expect((await resolveCLIConfig({ config })).redactUrlParams).toEqual([]);
      expect((await resolveCLIConfig({ config, redactUrlParams: [] })).redactUrlParams).toEqual([]);
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', 'invalid');
      expect((await resolveCLIConfig({ filePaths: 'relative' })).filePaths).toBe('relative');
      expect((await resolveCLIConfig({ filePaths: 'absolute' })).filePaths).toBe('absolute');
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', undefined);
      vi.stubEnv('PLAYWRIGHT_MCP_CLOSE_TABS_ON_DISCONNECT', '1');
      expect((await resolveCLIConfig({})).closeTabsOnDisconnect).toBe(true);
      vi.stubEnv('PLAYWRIGHT_MCP_PROFILE_DIR_NAME', '');
      expect((await resolveCLIConfig({})).browser.profileDirName).toBeUndefined();
      expect((await resolveCLIConfig({ extension: true, userDataDir: '/tmp/x', profileDirName: 'Profile 7' })).browser.profileDirName).toBe('Profile 7');
    });

    it('applies tabGroup defaults, Commander non-override, and NO_TAB_GROUP env values', async () => {
      expect((await resolveConfig({ tabGroup: false })).tabGroup).toBe(false);
      expect((await resolveConfig({ tabGroup: true })).tabGroup).toBe(true);
      const config = await writeConfigFile({ tabGroup: false });
      expect((await resolveCLIConfig({ config, tabGroup: true })).tabGroup).toBe(false);
      expect((await resolveCLIConfig({ tabGroup: false })).tabGroup).toBe(false);
      for (const [value, expected] of [['1', false], ['true', false], ['0', true], ['false', true]] as const) {
        const opposite = await writeConfigFile({ tabGroup: !expected });
        vi.stubEnv('PLAYWRIGHT_MCP_NO_TAB_GROUP', value);
        expect((await resolveCLIConfig({ config: opposite, tabGroup: true })).tabGroup).toBe(expected);
        expect((await resolveCLIConfig({ config: opposite, tabGroup: false })).tabGroup).toBe(false);
      }
      for (const value of ['', 'invalid']) {
        vi.stubEnv('PLAYWRIGHT_MCP_NO_TAB_GROUP', value);
        expect((await resolveCLIConfig({ config })).tabGroup).toBe(false);
      }
    });
  });

  describe('option validation', () => {
    it.each<[string, string, RegExp | string, Record<string, unknown>?]>([
      ['redactUrlParams null', '{"redactUrlParams":null}', 'redactUrlParams', { redactUrlParams: [] }],
      ['redactUrlParams [1]', '{"redactUrlParams":[1]}', 'redactUrlParams', { redactUrlParams: [] }],
      ['redactUrlParams [""]', '{"redactUrlParams":[""]}', 'redactUrlParams', { redactUrlParams: [] }],
      ['redactUrlParams ["token", " "]', '{"redactUrlParams":["token", " "]}', 'redactUrlParams', { redactUrlParams: [] }],
      ['filePaths invalid', '{"filePaths":"invalid"}', 'filePaths'],
      ['filePaths empty', '{"filePaths":""}', 'filePaths'],
      ['filePaths null', '{"filePaths":null}', 'filePaths'],
      ['allowedUploadDirs null', '{"browser":{"allowedUploadDirs":null}}', /allowedUploadDirs/],
      ['allowedUploadDirs string', '{"browser":{"allowedUploadDirs":"/safe"}}', /allowedUploadDirs/],
      ['allowedUploadDirs [1]', '{"browser":{"allowedUploadDirs":[1]}}', /allowedUploadDirs/],
      ['closeTabsOnDisconnect null', '{"closeTabsOnDisconnect":null}', 'closeTabsOnDisconnect must be a boolean; got null'],
      ['closeTabsOnDisconnect string', '{"closeTabsOnDisconnect":"true"}', 'closeTabsOnDisconnect must be a boolean; got "true"'],
      ['profileDirName array', '{"browser":{"profileDirName":["Default"]}}', 'Invalid browser profile directory name ["Default"]'],
      ['profileDirName null', '{"browser":{"profileDirName":null}}', 'Invalid browser profile directory name null'],
    ])('rejects malformed config JSON for %s', async (_label, json, error, override) => {
      const malformed = JSON.parse(json) as Config;
      const configFile = await writeConfigFile(malformed);
      await expect(resolveConfig(malformed)).rejects.toThrow(error);
      await expect(resolveCLIConfig({ config: configFile })).rejects.toThrow(error);
      if (override)
        await expect(resolveCLIConfig({ config: configFile, ...override })).resolves.toBeDefined();
    });

    it('rejects blank security strings, empty CSV entries and invalid CLI/env values', async () => {
      // Blank authToken across config, CLI, file, and env.
      await expect(resolveConfig({ server: { authToken: '' } })).rejects.toThrow(/authToken.*blank/i);
      await expect(resolveConfig({ server: { authToken: '   ' } })).rejects.toThrow(/authToken.*blank/i);
      await expect(resolveCLIConfig({ authToken: '   ' })).rejects.toThrow(/authToken.*blank/i);
      await expect(resolveCLIConfig({ config: await writeConfigFile({ server: { authToken: '   ' } }) })).rejects.toThrow(/authToken.*blank/i);
      vi.stubEnv('PLAYWRIGHT_MCP_AUTH_TOKEN', '   ');
      await expect(resolveCLIConfig({})).rejects.toThrow(/authToken.*blank/i);
      vi.stubEnv('PLAYWRIGHT_MCP_AUTH_TOKEN', undefined);

      // Empty upload list is deny-all; blank entry is rejected.
      expect(uploadDirectoryList('')).toEqual([]);
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS', '');
      expect((await resolveCLIConfig({})).browser.allowedUploadDirs).toEqual([]);
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS', '/safe; ;/also-safe');
      await expect(resolveCLIConfig({})).rejects.toThrow(/allowedUploadDirs.*blank/i);
      await expect(resolveConfig({ browser: { allowedUploadDirs: ['/safe', ' '] } })).rejects.toThrow(/allowedUploadDirs.*blank/i);
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS', undefined);

      // Whitespace-only outputDir from env.
      vi.stubEnv('PLAYWRIGHT_MCP_OUTPUT_DIR', '   ');
      await expect(resolveCLIConfig({})).rejects.toThrow(/outputDir.*blank/i);
      vi.stubEnv('PLAYWRIGHT_MCP_OUTPUT_DIR', undefined);

      // Winning-source CSV validation for redactUrlParams and blockedTools.
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', 'token,,code');
      await expect(resolveCLIConfig({})).rejects.toThrow('non-blank');
      expect((await resolveCLIConfig({ redactUrlParams: [] })).redactUrlParams).toEqual([]);
      await expect(resolveCLIConfig({ redactUrlParams: ['token', ''] })).rejects.toThrow('non-blank');
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', undefined);

      const badTools = await writeConfigFile({ blockedTools: ['unknown_tool'] });
      await expect(resolveCLIConfig({ config: badTools })).rejects.toThrow('Unknown tool');
      vi.stubEnv('PLAYWRIGHT_MCP_BLOCKED_TOOLS', 'browser_navigate,');
      await expect(resolveCLIConfig({ config: badTools })).rejects.toThrow('non-blank');
      expect(await resolveCLIConfig({ config: badTools, blockedTools: [] })).toMatchObject({ blockedTools: [] });
      vi.stubEnv('PLAYWRIGHT_MCP_BLOCKED_TOOLS', undefined);

      // Invalid filePaths, profileDirName, and timeouts.idle from CLI/env.
      await expect(resolveCLIConfig({ filePaths: 'invalid' })).rejects.toThrow('filePaths');
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', 'invalid');
      await expect(resolveCLIConfig({})).rejects.toThrow('filePaths');
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', undefined);

      for (const profileDirName of ['my-profile', 'Default/../../etc', 'Profile 1 ', ''])
        await expect(resolveCLIConfig({ profileDirName })).rejects.toThrow(/Invalid browser profile directory name/);

      for (const idle of [-1, 0.5, Infinity, 2147483648]) {
        await expect(resolveConfig({ timeouts: { idle } })).rejects.toThrow('timeouts.idle must be an integer');
        await expect(resolveCLIConfig({ timeoutIdle: idle })).rejects.toThrow('timeouts.idle must be an integer');
      }
      for (const idle of ['-1', '123ms', '2147483648']) {
        vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_IDLE', idle);
        await expect(resolveCLIConfig({})).rejects.toThrow('timeouts.idle must be an integer');
      }
    });
  });

  describe('client certificate proxy routing', () => {
    const clientCertificates = [{ origin: 'https://fixture.test', certPath: '/fixture.crt', keyPath: '/fixture.key' }];
    const proxy = { server: 'http://proxy.test:3128', username: 'fixture', password: 'disposable' };

    it.each(['launch', 'context'])('applies an effective %s host and domain proxy bypass with certificates', async level => {
      const options = { proxy: { ...proxy, bypass: 'private.test, .internal.test,127.0.0.1,' } };
      const config = await resolveConfig({ browser: {
        launchOptions: level === 'launch' ? options : {},
        contextOptions: level === 'context' ? { clientCertificates, ...options } : { clientCertificates },
      } });
      expect(config.browser.contextOptions.proxy).toEqual(options.proxy);
    });

    it('honors context proxy precedence and canonicalizes certificate bypass hosts only for the interceptor', async () => {
      const host = fc.stringMatching(/^[a-zA-Z]{1,10}$/).map(value => `${value}.test`);
      await fc.assert(fc.asyncProperty(fc.array(host, { minLength: 1, maxLength: 4 }), fc.boolean(), fc.boolean(), async (hosts, override, isolated) => {
        const launch = { ...proxy, bypass: hosts.join(',') };
        const selected = override ? { server: 'http://override.test:3128', bypass: '' } : launch;
        const config = await resolveConfig({ browser: {
          isolated, launchOptions: { proxy: launch },
          contextOptions: { clientCertificates, proxy: override ? selected : undefined },
        } });
        expect(config.browser.launchOptions.proxy).toEqual(launch);
        expect(config.browser.contextOptions.proxy).toEqual({ ...selected, bypass: selected.bypass.toLowerCase() });
        const firefox = await resolveConfig({ browser: {
          browserName: 'firefox', isolated, launchOptions: { proxy: launch }, contextOptions: { clientCertificates },
        } });
        if (isolated)
          expect(() => contextFactory(firefox)).not.toThrow();
        else
          expect(() => contextFactory(firefox)).toThrow(/Firefox/);
      }), { numRuns: 20, examples: [[['Private.TEST', 'Internal.Test'], false, false]] });
    });

    it.each(['*.private.test', '<local>', 'private.test:8443'])('rejects bypass syntax the certificate interceptor ignores: %s', async entry => {
      for (const level of ['launch', 'context']) {
        const options = { proxy: { ...proxy, bypass: `ok.test,${entry}` } };
        await expect(resolveConfig({ browser: {
          launchOptions: level === 'launch' ? options : {},
          contextOptions: level === 'context' ? { clientCertificates, ...options } : { clientCertificates },
        } })).rejects.toThrow(`clientCertificates supports only host and domain entries in proxy.bypass, such as "example.com" or ".example.com"; unsupported: ${JSON.stringify(entry)}.`);
      }
    });

    it('validates merged proxy settings and Firefox persistent-context rules', async () => {
      const config = await writeConfigFile({ browser: { contextOptions: { clientCertificates } } });
      expect((await resolveCLIConfig({ config, proxyServer: proxy.server })).browser.contextOptions.proxy).toEqual({ server: proxy.server });
      expect((await resolveCLIConfig({ config, proxyServer: proxy.server, proxyBypass: 'private.test' })).browser.contextOptions.proxy).toEqual({ server: proxy.server, bypass: 'private.test' });
      await expect(resolveCLIConfig({ config, proxyServer: proxy.server, proxyBypass: '*.private.test' })).rejects.toThrow('proxy.bypass');
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', proxy.server);
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_BYPASS', '<local>');
      await expect(resolveCLIConfig({ config })).rejects.toThrow('proxy.bypass');
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_BYPASS', '');
      expect((await resolveCLIConfig({ config })).browser.contextOptions.proxy).toEqual({ server: proxy.server });

      // Persistent Firefox + certificates + launch/context/merged proxy is rejected.
      for (const level of ['launch', 'context']) {
        const ff = await resolveConfig({ browser: {
          browserName: 'firefox',
          launchOptions: level === 'launch' ? { proxy } : {},
          contextOptions: level === 'context' ? { clientCertificates, proxy } : { clientCertificates },
        } });
        expect(() => contextFactory(ff)).toThrow('Persistent Firefox does not support clientCertificates together with a proxy');
      }
      const ffFile = await writeConfigFile({ browser: { browserName: 'firefox', contextOptions: { clientCertificates } } });
      const ffResolved = await resolveCLIConfig({ config: ffFile });
      expect(() => contextFactory(ffResolved)).toThrow('Persistent Firefox');
      expect((await resolveCLIConfig({ config: ffFile, isolated: true })).browser.contextOptions.proxy).toEqual({ server: proxy.server });

      // Allowed combinations: no certs, isolated override, attached/remote, or certs without proxy.
      for (const certs of [undefined, []]) {
        const noCert = await resolveConfig({ browser: { launchOptions: { proxy: { ...proxy, bypass: 'private.test' } }, contextOptions: { clientCertificates: certs } } });
        expect(noCert.browser.contextOptions.proxy).toBeUndefined();
        const ffNoCert = await resolveConfig({ browser: { browserName: 'firefox', launchOptions: { proxy }, contextOptions: { clientCertificates: certs } } });
        expect(() => contextFactory(ffNoCert)).not.toThrow();
      }
      const contextProxy = { server: 'http://override.test:3128', bypass: '' };
      const isolatedFf = await resolveConfig({ browser: {
        browserName: 'firefox', isolated: true,
        launchOptions: { proxy: { ...proxy, bypass: 'private.test' } },
        contextOptions: { clientCertificates, proxy: contextProxy },
      } });
      expect(isolatedFf.browser.contextOptions.proxy).toEqual(contextProxy);
      expect(() => contextFactory(isolatedFf)).not.toThrow();

      for (const connection of [{ remoteEndpoint: 'ws://remote.test' }, { cdpEndpoint: 'http://127.0.0.1:9222' }, { cdpLaunch: { command: 'fixture-browser' } }]) {
        const attached = await resolveConfig({ browser: { browserName: 'firefox', ...connection, launchOptions: { proxy }, contextOptions: { clientCertificates } } });
        expect(attached.browser.contextOptions.proxy).toEqual(proxy);
        expect(() => contextFactory(attached)).not.toThrow();
      }
      const certsOnly = await resolveConfig({ browser: { browserName: 'firefox', contextOptions: { clientCertificates } } });
      expect(certsOnly.browser.contextOptions.proxy).toBeUndefined();
      expect(() => contextFactory(certsOnly)).not.toThrow();
    });
  });

  describe('proxy server credentials and authenticated proxies', () => {
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ['http://user:p%40ss@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: 'p@ss' }],
      ['http://user:pa%ss@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: 'pa%ss' }],
      ['http://us%C3%A9r:p%40ss%word@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'usér', password: 'p@ss%word' }],
      ['http://user:%FF%40@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: '%FF%40' }],
      ['user:secret@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: 'secret' }],
      ['socks5://user@proxy.test:1080', { server: 'socks5://proxy.test:1080', username: 'user', password: '' }],
      ['http://proxy.test:3128', { server: 'http://proxy.test:3128' }],
    ])('moves credentials out of --proxy-server %s', async (proxyServer, expected) => {
      expect((await resolveCLIConfig({ proxyServer, proxyBypass: 'private.test' })).browser.launchOptions.proxy).toEqual({ ...expected, bypass: 'private.test' });
    });

    it('decodes valid neighboring escapes while preserving a literal percent in proxy credentials', async () => {
      const piece = fc.constantFrom('a', '0', ' ', ':', '@', '/', 'é', '東');
      const part = fc.array(piece, { maxLength: 12 }).map(chars => chars.join(''));
      await fc.assert(fc.asyncProperty(part, part, fc.boolean(), async (left, right, scheme) => {
        const raw = `${encodeURIComponent(left)}%word${encodeURIComponent(right)}`;
        const server = `${scheme ? 'http://' : ''}user:${raw}@proxy.test:3128`;
        const config = await resolveCLIConfig({ proxyServer: server });
        expect(config.browser.launchOptions.proxy).toMatchObject({
          server: 'http://proxy.test:3128', username: 'user', password: `${left}%word${right}`,
        });
      }), { examples: [['p@ss', 'é', true]] });
    });

    it('moves credentials out of PLAYWRIGHT_MCP_PROXY_SERVER and applies credentials silently', async () => {
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', 'http://user:secret@proxy.test:3128');
      expect((await resolveCLIConfig({})).browser.launchOptions.proxy).toEqual({ server: 'http://proxy.test:3128', username: 'user', password: 'secret' });

      const proxy = { server: 'http://private-proxy.test:3128', username: 'private-user', password: 'private-password' };
      const warning = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      for (const level of ['launch', 'context', 'both'] as const) {
        const config = await resolveConfig({ browser: {
          launchOptions: level === 'context' ? {} : { proxy },
          contextOptions: level === 'launch' ? {} : { proxy },
        } });
        expect(warning).not.toHaveBeenCalled();
        expect(level === 'context' ? config.browser.contextOptions.proxy : config.browser.launchOptions.proxy).toEqual(proxy);
      }
    });
  });

  describe('sandbox defaults', () => {
    afterEach(() => vi.restoreAllMocks());

    it('disables only the default sandbox for bundled Chromium on Linux', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('linux');
      expect((await resolveCLIConfig({ browser: 'chromium' })).browser.launchOptions.chromiumSandbox).toBe(false);
      expect((await resolveCLIConfig({ browser: 'chrome' })).browser.launchOptions.chromiumSandbox).toBe(true);
      expect((await resolveCLIConfig({ browser: 'chromium', executablePath: '/usr/bin/chromium' })).browser.launchOptions.chromiumSandbox).toBe(true);
      expect((await resolveConfig({
        browser: { browserName: 'chromium', remoteEndpoint: 'ws://remote.example', launchOptions: { channel: 'chromium' } },
      })).browser.launchOptions.chromiumSandbox).toBeUndefined();
      expect((await resolveConfig({
        browser: { launchOptions: { channel: 'chromium', chromiumSandbox: true } },
      })).browser.launchOptions.chromiumSandbox).toBe(true);
      vi.stubEnv('PLAYWRIGHT_MCP_SANDBOX', 'true');
      expect((await resolveCLIConfig({ browser: 'chromium' })).browser.launchOptions.chromiumSandbox).toBe(true);
    });

    it('uses the local bundle default only when no sandbox policy was requested', async () => {
      const platform = vi.spyOn(os, 'platform');
      await fc.assert(fc.asyncProperty(fc.constantFrom('linux', 'darwin', 'win32'), fc.constantFrom('chromium', 'chrome', 'chrome-for-testing'),
          fc.boolean(), fc.boolean(), fc.option(fc.boolean(), { nil: undefined }), async (host, channel, customBinary, remote, explicit) => {
            platform.mockReturnValue(host);
            const { browser } = await resolveConfig({ browser: {
              browserName: 'chromium', remoteEndpoint: remote ? 'ws://example.test' : undefined,
              launchOptions: { channel, executablePath: customBinary ? '/test/browser' : undefined, chromiumSandbox: explicit },
            } });
            const bundled = channel !== 'chrome' && !customBinary;
            expect(browser.launchOptions.chromiumSandbox).toBe(explicit ?? (remote ? undefined : host !== 'linux' || !bundled));
          }), { examples: [['linux', 'chrome-for-testing', false, false, undefined], ['linux', 'chromium', false, true, undefined]] });
    });
  });

  it('validates the winning file-path policy and preserves zero settle time across layers', async () => {
    const mode = fc.constantFrom('relative', 'absolute', 'invalid');
    const optionalMode = fc.option(mode, { nil: undefined });
    const timeout = fc.option(fc.integer({ min: 0, max: 1000 }), { nil: undefined });
    const config = await writeConfigFile({});
    await fc.assert(fc.asyncProperty(mode, optionalMode, optionalMode, timeout, timeout, timeout,
        async (fileMode, envMode, cliMode, fileTime, envTime, cliTime) => {
          await fs.promises.writeFile(config, JSON.stringify({ filePaths: fileMode, timeouts: { settle: fileTime } }));
          vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', envMode);
          vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_SETTLE', envTime?.toString());
          const resolved = resolveCLIConfig({ config, filePaths: cliMode, timeoutSettle: cliTime });
          const winner = cliMode ?? envMode ?? fileMode;
          if (winner === 'invalid') {
            await expect(resolved).rejects.toThrow('filePaths');
          } else {
            const result = await resolved;
            expect(result.filePaths).toBe(winner);
            expect(result.timeouts.settle).toBe(cliTime ?? envTime ?? fileTime ?? 500);
          }
        }), { numRuns: 30, examples: [['invalid', 'invalid', 'relative', 50, 25, 0], ['absolute', undefined, undefined, 50, 0, undefined]] });
  });

  it.each(['', '\t\n'])('ignores blank numeric timeout environment values %j', async value => {
    const config = await writeConfigFile({ timeouts: { settle: 175, navigationTimeout: 9000, defaultTimeout: 1250 } });
    vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_SETTLE', value);
    vi.stubEnv('PLAYWRIGHT_MCP_NAVIGATION_TIMEOUT', value);
    vi.stubEnv('PLAYWRIGHT_MCP_DEFAULT_TIMEOUT', value);
    expect((await resolveCLIConfig({})).timeouts).toMatchObject({ settle: 500, navigationTimeout: 60000, defaultTimeout: 5000 });
    expect((await resolveCLIConfig({ config })).timeouts).toMatchObject({ settle: 175, navigationTimeout: 9000, defaultTimeout: 1250 });
    expect((await resolveCLIConfig({ config, timeoutSettle: 0 })).timeouts.settle).toBe(0);
    vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_SETTLE', '0');
    expect((await resolveCLIConfig({ config })).timeouts.settle).toBe(0);
  });

  describe('numeric settings and CDP launch layers', () => {
    const settings = [
      { name: 'browser.cdpLaunch.startupTimeoutMs', env: 'PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', cli: 'cdpLaunchStartupTimeout', file: (value: unknown) => ({ browser: { cdpLaunch: { command: 'app', startupTimeoutMs: value } } }), invalid: [0, -1, 1.5, 2147483648] },
      { name: 'browser.cdpLaunch.port', env: 'PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', cli: 'cdpLaunchPort', file: (value: unknown) => ({ browser: { cdpLaunch: { command: 'app', port: value } } }), invalid: [0, -1, 9222.5, 65536] },
      { name: 'browser.cdpTimeout', env: 'PLAYWRIGHT_MCP_CDP_TIMEOUT', cli: 'cdpTimeout', file: (value: unknown) => ({ browser: { cdpTimeout: value } }), invalid: [-1, 1.5, 2147483648] },
      { name: 'server.port', env: 'PLAYWRIGHT_MCP_PORT', cli: 'port', file: (value: unknown) => ({ server: { port: value } }), invalid: [-1, 80.5, 65536] },
      { name: 'timeouts.navigationTimeout', env: 'PLAYWRIGHT_MCP_NAVIGATION_TIMEOUT', cli: 'navigationTimeout', file: (value: unknown) => ({ timeouts: { navigationTimeout: value } }), invalid: [-1, 1.5, 2147483648] },
      { name: 'timeouts.defaultTimeout', env: 'PLAYWRIGHT_MCP_DEFAULT_TIMEOUT', cli: 'defaultTimeout', file: (value: unknown) => ({ timeouts: { defaultTimeout: value } }), invalid: [-1, 1.5, 2147483648] },
      { name: 'timeouts.settle', env: 'PLAYWRIGHT_MCP_TIMEOUT_SETTLE', cli: 'timeoutSettle', file: (value: unknown) => ({ timeouts: { settle: value } }), invalid: [-1, 1.5, 2147483648] },
    ] as const;

    it.each(settings)('rejects mistyped and explicit JSON null values for $name', async ({ name, env, cli, file, invalid }) => {
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', 'app');
      vi.stubEnv(env, '30s');
      const flag = env.slice('PLAYWRIGHT_MCP_'.length).toLowerCase().replaceAll('_', '-');
      await expect(resolveCLIConfig({})).rejects.toThrow(`${name} (--${flag}, ${env}) must be an integer from`);
      vi.stubEnv(env, '');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', '');
      await expect(resolveCLIConfig({ cdpLaunchCommand: 'app', [cli]: NaN })).rejects.toThrow(/must be an integer from \d+ to \d+; got NaN\./);
      await expect(resolveCLIConfig({ config: await writeConfigFile(file('30000') as Config) })).rejects.toThrow(`got "30000"`);
      await expect(resolveCLIConfig({ config: await writeConfigFile(file(null) as Config) })).rejects.toThrow(`${name} (`);
      await expect(resolveConfig(file(null) as Config)).rejects.toThrow(/; got null\. Omit the setting to use its default\./);
      for (const value of [...invalid, Infinity])
        await expect(resolveConfig(file(value) as Config)).rejects.toThrow(`${name} (`);
    });

    it('accepts only in-range JSON integers, not coercible values, for every numeric setting', async () => {
      const value = fc.oneof(fc.integer({ min: -2, max: 65538 }), fc.constantFrom(null, false, '', '30s', 0, 1, 65535, 65536, 2147483647, 2147483648), fc.string(), fc.integer().map(n => n + 0.5));
      await fc.assert(fc.asyncProperty(fc.constantFrom(...settings), value, async (setting, raw) => {
        const max = setting.cli === 'port' || setting.cli === 'cdpLaunchPort' ? 65535 : 2147483647;
        const min = setting.cli === 'cdpLaunchPort' || setting.cli === 'cdpLaunchStartupTimeout' ? 1 : 0;
        const configured = resolveConfig(setting.file(raw) as Config);
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max)
          await expect(configured).rejects.toThrow(setting.name);
        else
          expect(await configured).toHaveProperty(setting.name, raw);
      }), { examples: [[settings[0], null], [settings[1], 65536], [settings[2], 0], [settings[3], '30s']] });
    });

    it('keeps valid numeric values, explicit zeros, and blank env defaults', async () => {
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', 'app');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', '45000');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', '9222');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_TIMEOUT', '0');
      vi.stubEnv('PLAYWRIGHT_MCP_PORT', '0');
      const config = await resolveCLIConfig({ timeoutSettle: 0, navigationTimeout: 0 });
      expect(config.browser.cdpLaunch).toMatchObject({ startupTimeoutMs: 45000, port: 9222 });
      expect(config.browser.cdpTimeout).toBe(0);
      expect(config.server.port).toBe(0);
      expect(config.timeouts).toMatchObject({ settle: 0, navigationTimeout: 0, defaultTimeout: 5000 });
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', ' ');
      expect((await resolveCLIConfig({})).browser.cdpLaunch?.startupTimeoutMs).toBeUndefined();
    });

    it('merges launch ports by source and rejects settings left without a command', async () => {
      const file = await writeConfigFile({});
      const port = fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined });
      const command = fc.option(fc.constantFrom('config file', 'environment', 'CLI'), { nil: undefined });
      await fc.assert(fc.asyncProperty(command, port, port, port, fc.boolean(), async (source, filePort, envPort, cliPort, blankEnv) => {
        const fileLaunch = filePort === undefined && source !== 'config file' ? undefined : { port: filePort, command: source === 'config file' ? 'app' : undefined };
        await fs.promises.writeFile(file, JSON.stringify({ browser: { cdpLaunch: fileLaunch } }));
        vi.stubEnv('PLAYWRIGHT_MCP_CONFIG', file);
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', source === 'environment' ? 'app' : undefined);
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', blankEnv ? ' \t ' : envPort?.toString());
        const resolved = resolveCLIConfig({ cdpLaunchPort: cliPort, cdpLaunchCommand: source === 'CLI' ? 'app' : undefined });
        const winner = cliPort ?? (blankEnv ? undefined : envPort) ?? filePort;
        if (!source && winner !== undefined)
          await expect(resolved).rejects.toThrow(/needs a command/);
        else if (source)
          expect((await resolved).browser.cdpLaunch).toEqual({ command: 'app', port: winner });
        else
          expect((await resolved).browser.cdpLaunch).toBeUndefined();
      }), { numRuns: 45, examples: [['CLI', 9001, 9222, undefined, false], [undefined, undefined, 9222, undefined, false], [undefined, undefined, undefined, undefined, true]] });
    });

    it('enforces CDP launch field-level precedence, cross-layer validation and orphaned settings', async () => {
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', '30s');
      await expect(resolveCLIConfig({ cdpLaunchCommand: 'app' })).rejects.toThrow('browser.cdpLaunch.startupTimeoutMs (');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', '0');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', undefined);
      await expect(resolveCLIConfig({ cdpLaunchCommand: 'app' })).rejects.toThrow('browser.cdpLaunch.port (');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', undefined);

      const configFile = await writeConfigFile({ browser: { cdpLaunch: { command: 'file-app', args: ['--file-arg'], port: 9001, startupTimeoutMs: 1000 } } });
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', '2000');
      expect((await resolveCLIConfig({ config: configFile, cdpLaunchCommand: 'cli-app' })).browser.cdpLaunch)
          .toEqual({ command: 'cli-app', port: 9001, startupTimeoutMs: 2000 });
      expect((await resolveCLIConfig({ config: configFile, cdpLaunchStartupTimeout: 3000 })).browser.cdpLaunch)
          .toEqual({ command: 'file-app', args: ['--file-arg'], port: 9001, startupTimeoutMs: 3000 });
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', 'env-app');
      const settingsFile = await writeConfigFile({ browser: { cdpLaunch: { port: 9002 } as any } });
      expect((await resolveCLIConfig({ config: settingsFile })).browser.cdpLaunch).toEqual({ command: 'env-app', port: 9002, startupTimeoutMs: 2000 });
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', undefined);
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', undefined);

      // Separated args/cwd rejected.
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_ARGS', '--remote-debugging-port={port}');
      await expect(resolveCLIConfig({ cdpLaunchCommand: 'cli-app' })).rejects.toThrow('browser.cdpLaunch args from the environment would be ignored');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_ARGS', undefined);
      await expect(resolveCLIConfig({ config: await writeConfigFile({ browser: { cdpLaunch: { command: 'file-app' } } }), cdpLaunchCwd: './cli-cwd' }))
          .rejects.toThrow('browser.cdpLaunch cwd from the CLI would be ignored');

      // Orphaned settings without a command rejected.
      await expect(resolveCLIConfig({ cdpLaunchStartupTimeout: -1 })).rejects.toThrow('browser.cdpLaunch in the CLI needs a command (found startupTimeoutMs)');
      await expect(resolveCLIConfig({ cdpLaunchArgs: ['x'], cdpLaunchPort: 9222 })).rejects.toThrow('browser.cdpLaunch in the CLI needs a command (found args, port)');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', '9222');
      await expect(resolveCLIConfig({})).rejects.toThrow('browser.cdpLaunch in the environment needs a command (found port): set browser.cdpLaunch.command, --cdp-launch-command or PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND');
      await expect(resolveCLIConfig({ cdpLaunchCommand: '', cdpLaunchStartupTimeout: 1000 })).rejects.toThrow('browser.cdpLaunch in the environment and the CLI needs a command (found port, startupTimeoutMs)');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', undefined);
      expect((await resolveCLIConfig({})).browser.cdpLaunch).toBeUndefined();
    });
  });

  describe('CDP headers', () => {
    it('parses CLI/env headers and rejects malformed entries', async () => {
      expect(parseCdpHeaders(undefined)).toBeUndefined();
      expect(parseCdpHeaders([])).toBeUndefined();
      expect(() => parseCdpHeaders(['NoColonHere'])).toThrow(/expected "Name: Value" format/);
      expect(() => parseCdpHeaders([': value'])).toThrow(/header name is empty/);

      const cli = await resolveCLIConfig({ cdpEndpoint: 'http://127.0.0.1:9222', cdpHeader: ['Authorization: Bearer token:with:colons'], cdpTimeout: 4321 });
      expect(cli.browser.cdpHeaders).toEqual({ Authorization: 'Bearer token:with:colons' });
      expect(cli.browser.cdpTimeout).toBe(4321);

      vi.stubEnv('PLAYWRIGHT_MCP_CDP_HEADERS', 'X-Forwarded-Proto: value:with:colons');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_TIMEOUT', '9000');
      const env = await resolveCLIConfig({ cdpEndpoint: 'http://127.0.0.1:9222' });
      expect(env.browser.cdpHeaders).toEqual({ 'X-Forwarded-Proto': 'value:with:colons' });
      expect(env.browser.cdpTimeout).toBe(9000);
    });

    it('preserves all colons and commas inside CDP header values, including through environment parsing', async () => {
      const field = fc.stringMatching(/^[a-z]{1,8}$/);
      const value = fc.array(fc.constantFrom('a', 'X', '0', ':', ',', ' '), { maxLength: 16 }).map(chars => chars.join('').trim());
      await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.tuple(field, value), { selector: ([name]) => name, minLength: 1, maxLength: 6 }), async entries => {
        const headers = entries.map(([name, value]) => `X-${name}: ${value}`);
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_HEADERS', headers.join('\n'));
        const expected = Object.fromEntries(entries.map(([name, value]) => [`X-${name}`, value]));
        expect((await resolveCLIConfig({})).browser.cdpHeaders).toEqual(expected);
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_HEADERS', 'Env-Only: ignored');
        expect((await resolveCLIConfig({ cdpHeader: headers })).browser.cdpHeaders).toEqual(expected);
      }), { numRuns: 24, examples: [[[['forward', 'a:b, c']]]] });
    });
  });

  describe('resolveCLIConfig mobile and device emulation', () => {
    it('selects mobile emulation from the effective browser and only for local launches', async () => {
      const config = await writeConfigFile({});
      const engine = fc.constantFrom('chromium', 'firefox', 'webkit');
      await fc.assert(fc.asyncProperty(engine, fc.option(engine, { nil: undefined }),
          fc.constantFrom('local', 'remoteEndpoint', 'cdpEndpoint', 'extension', 'cdpLaunch'), async (fileEngine, cliEngine, provider) => {
            await fs.promises.writeFile(config, JSON.stringify({ browser: {
              browserName: fileEngine, remoteEndpoint: provider === 'remoteEndpoint' ? 'ws://example.test' : undefined,
            } }));
            const resolved = resolveCLIConfig({ config, browser: cliEngine, mobile: true,
              extension: provider === 'extension', cdpEndpoint: provider === 'cdpEndpoint' ? 'http://example.test' : undefined,
              cdpLaunchCommand: provider === 'cdpLaunch' ? 'test-browser' : undefined,
            });
            const effective = cliEngine ?? fileEngine;
            const expectedError = provider === 'extension' ? 'Mobile emulation is not supported with --extension.'
              : effective === 'firefox' ? '--mobile is not supported with the Firefox browser.'
              : provider === 'cdpEndpoint' ? 'Mobile emulation is not supported with cdpEndpoint.'
              : provider === 'remoteEndpoint' ? 'Mobile emulation is not supported with remoteEndpoint.'
              : provider === 'cdpLaunch' ? 'Mobile emulation is not supported with --cdp-launch-command.'
              : undefined;
            if (expectedError) {
              await expect(resolved).rejects.toThrow(expectedError);
            } else {
              const { browser } = await resolved;
              expect(browser.browserName).toBe(effective);
              expect(browser.contextOptions.isMobile).toBe(true);
              expect(browser.contextOptions.userAgent).toContain(effective === 'webkit' ? 'iPhone' : 'Pixel 10');
              if (effective === 'webkit')
                expect(browser.contextOptions.viewport).toEqual({ width: 402, height: 681 });
            }
          }), {
        numRuns: 35,
        examples: [
          ['firefox', 'webkit', 'local'], ['webkit', undefined, 'local'],
          ['chromium', 'firefox', 'local'], ['firefox', undefined, 'local'],
          ['chromium', undefined, 'remoteEndpoint'], ['chromium', undefined, 'cdpLaunch'], ['chromium', undefined, 'extension'],
        ],
      });
    });

    it('applies device/mobile overrides from CLI and env without mutating Playwright descriptors', async () => {
      const { devices } = await import('playwright-core');
      const descriptor = structuredClone(devices['iPhone 15']);
      const overridden = await resolveCLIConfig({ device: 'iPhone 15', userAgent: 'custom-agent', viewportSize: '800,600' });
      expect(overridden.browser.contextOptions).toMatchObject({ userAgent: 'custom-agent', viewport: { width: 800, height: 600 } });
      expect(devices['iPhone 15']).toEqual(descriptor);

      expect((await resolveCLIConfig({ mobile: true, viewportSize: '800,600' })).browser.contextOptions).toMatchObject({ isMobile: true, viewport: { width: 800, height: 600 } });

      vi.stubEnv('PLAYWRIGHT_MCP_MOBILE', '1');
      expect((await resolveCLIConfig({})).browser.contextOptions).toMatchObject({ isMobile: true, userAgent: expect.stringContaining('Pixel 10') });
      vi.stubEnv('PLAYWRIGHT_MCP_MOBILE', undefined);

      vi.stubEnv('PLAYWRIGHT_MCP_DEVICE', 'Unknown Phone');
      expect((await resolveCLIConfig({ device: 'iPhone 15' })).browser.contextOptions).toMatchObject({
        screen: { width: 393, height: 852 }, isMobile: true, deviceScaleFactor: 3,
      });
    });

    it.each<{ label: string; env?: Record<string, string>; cli: Record<string, unknown>; error: string }>([
      { label: 'unknown CLI device', cli: { device: 'Unknown Phone' }, error: 'Unknown device "Unknown Phone"' },
      { label: 'prototype property CLI device', cli: { device: 'toString' }, error: 'Unknown device "toString"' },
      { label: 'unknown env device', env: { PLAYWRIGHT_MCP_DEVICE: 'Unknown Phone' }, cli: {}, error: 'Unknown device "Unknown Phone"' },
      { label: 'prototype property env device', env: { PLAYWRIGHT_MCP_DEVICE: 'toString' }, cli: {}, error: 'Unknown device "toString"' },
      { label: 'unknown CLI over valid env device', env: { PLAYWRIGHT_MCP_DEVICE: 'iPhone 15' }, cli: { device: 'Unknown Phone' }, error: 'Unknown device "Unknown Phone"' },
      { label: 'empty CLI does not hide unknown env device', env: { PLAYWRIGHT_MCP_DEVICE: 'Unknown Phone' }, cli: { device: '' }, error: 'Unknown device "Unknown Phone"' },
      { label: 'mobile + CLI device over unknown env device', env: { PLAYWRIGHT_MCP_DEVICE: 'Unknown Phone' }, cli: { device: 'iPhone 15', mobile: true }, error: 'Cannot use --mobile together with --device' },
      { label: 'mobile + explicit device', cli: { mobile: true, device: 'iPhone 15' }, error: 'Cannot use --mobile together with --device' },
      { label: 'mobile + env device', env: { PLAYWRIGHT_MCP_DEVICE: 'iPhone 15' }, cli: { mobile: true }, error: 'Cannot use --mobile together with --device' },
      { label: 'mobile + env CDP endpoint', env: { PLAYWRIGHT_MCP_CDP_ENDPOINT: 'http://127.0.0.1:9222' }, cli: { mobile: true }, error: 'Mobile emulation is not supported with cdpEndpoint.' },
    ])('rejects $label', async ({ env, cli, error }) => {
      for (const [k, v] of Object.entries(env ?? {}))
        vi.stubEnv(k, v);
      await expect(resolveCLIConfig(cli)).rejects.toThrow(error);
    });
  });

  describe('outputFile', () => {
    it('sanitizes traversal, rejects reserved/blank names and keeps temp fallback', async () => {
      const config = await resolveConfig({});
      expect(config.outputDir).toBeUndefined();
      expect(path.dirname(await outputFile(config, 'test/../../../etc/passwd'))).toBe(resolveOutputDir(config));
      expect(path.dirname(await outputFile(config, 'artifact.txt'))).toContain('playwright-mcp-output');

      const unusedDir = path.join(os.tmpdir(), `mcp-invalid-output-${process.pid}-${Math.random()}`);
      const unusedConfig = await resolveConfig({ outputDir: unusedDir });
      for (const name of ['NUL.png', 'report.', 'report.json ', '   '])
        await expect(outputFile(unusedConfig, name)).rejects.toThrow('portable, non-reserved');
      expect(fs.existsSync(unusedDir)).toBe(false);

      await expect(resolveConfig({ outputDir: '' })).rejects.toThrow('outputDir must not be blank');
      await expect(resolveConfig({ outputDir: '   ' })).rejects.toThrow('outputDir must not be blank');
      await expect(resolveCLIConfig({ outputDir: '' })).rejects.toThrow('outputDir must not be blank');
    });

    it('atomically refuses collisions, serializes concurrent reservations and recreates deleted dirs', async () => {
      const outputDir = await makeTempDir('mcp-output-collision-');
      const config = await resolveConfig({ outputDir });
      const existing = path.join(outputDir, 'report.json');
      await fs.promises.writeFile(existing, 'keep me');
      await expect(outputFile(config, 'report.json', true)).rejects.toThrow('Output file already exists');
      expect(await fs.promises.readFile(existing, 'utf-8')).toBe('keep me');

      const raceDir = await makeTempDir('mcp-output-race-');
      const raceConfig = await resolveConfig({ outputDir: raceDir });
      const results = await Promise.allSettled([outputFile(raceConfig, 'report.json', true), outputFile(raceConfig, 'report.json', true)]);
      expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('Output file already exists') }) }),
      ]));

      const recreateDir = await makeTempDir('mcp-output-recreate-');
      const recreateConfig = await resolveConfig({ outputDir: recreateDir });
      await outputFile(recreateConfig, 'first.txt');
      await fs.promises.rm(recreateDir, { recursive: true });
      expect(fs.existsSync(recreateDir)).toBe(false);
      expect(await outputFile(recreateConfig, 'second.txt')).toBe(path.join(recreateDir, 'second.txt'));
      expect(fs.existsSync(recreateDir)).toBe(true);
    });

    it('memoizes fallback directory per server config and preserves it across serialization', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      onTestFinished(() => { vi.useRealTimers(); });
      const config = await resolveConfig({});
      const first = await outputFile(config, 'screenshot.png');
      vi.advanceTimersByTime(5);
      const second = await outputFile(config, 'report.json');
      expect(path.dirname(second)).toBe(path.dirname(first));

      const childConfig = JSON.parse(JSON.stringify({ ...config, outputDir: resolveOutputDir(config) }));
      vi.advanceTimersByTime(5);
      expect(path.dirname(await outputFile(childConfig, 'child.txt'))).toBe(path.dirname(first));

      vi.advanceTimersByTime(5);
      const otherServer = await outputFile(await resolveConfig({}), 'file.txt');
      expect(path.dirname(otherServer)).not.toBe(path.dirname(first));
    });
  });
});
