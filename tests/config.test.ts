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
import { resolveConfig, resolveCLIConfig, outputFile, parseCdpHeaders, resolveOutputDir, uploadDirectoryList } from '../src/config.js';
import type { Config } from '../config.js';
import { contextFactory } from '../src/browserContextFactory.js';

async function writeConfigFile(config: Config): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcp-config-test-'));
  onTestFinished(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  await fs.promises.writeFile(configFile, JSON.stringify(config), 'utf-8');
  return configFile;
}

describe('Config', () => {
  describe('config-file filesystem paths', () => {
    beforeEach(() => {
      for (const name of Object.keys(process.env)) {
        if (name.startsWith('PLAYWRIGHT_MCP_'))
          vi.stubEnv(name, undefined);
      }
    });
    afterEach(() => vi.unstubAllEnvs());

    it.each(['relative', 'absolute'])('resolves supported %s paths without changing other options', async mode => {
      const configFile = await writeConfigFile({});
      const configDir = path.dirname(configFile);
      const stored = (name: string) => mode === 'absolute' ? `${configDir}/./${name}` : `./${name}`;
      const expected = (name: string) => mode === 'absolute' ? stored(name) : path.join(configDir, name);
      await fs.promises.mkdir(path.join(configDir, 'uploads'));
      const fileConfig: Config = {
        outputDir: stored('reports'),
        browser: {
          userDataDir: stored('profile'),
          allowedUploadDirs: [stored('uploads')],
          profileDirName: 'Profile 1',
          cdpEndpoint: 'http://localhost:9222',
          cdpLaunch: { command: './app', args: ['./argument'], cwd: stored('app-cwd') },
          launchOptions: {
            executablePath: stored('browser'), downloadsPath: stored('downloads'),
            tracesDir: stored('traces'), artifactsDir: stored('artifacts'),
            args: ['--load-extension=./extension'], proxy: { server: 'http://proxy.test:3128' },
          },
          contextOptions: {
            storageState: stored('auth.json'),
            recordHar: { path: stored('network.har'), urlFilter: '**/api/**' },
            recordVideo: { dir: stored('videos'), size: { width: 640, height: 480 } },
            clientCertificates: [
              { origin: 'https://example.com', certPath: stored('cert.pem'), keyPath: stored('key.pem') },
              { origin: 'https://other.test', pfxPath: stored('client.pfx'), passphrase: './secret' },
            ],
          },
        },
      };
      await fs.promises.writeFile(configFile, JSON.stringify(fileConfig));
      const config = await resolveCLIConfig({ config: path.relative(process.cwd(), configFile) });
      expect(config).toMatchObject({
        outputDir: expected('reports'),
        browser: {
          userDataDir: expected('profile'),
          allowedUploadDirs: [await fs.promises.realpath(path.join(configDir, 'uploads'))],
          profileDirName: 'Profile 1',
          cdpEndpoint: 'http://localhost:9222',
          cdpLaunch: { command: './app', args: ['./argument'], cwd: expected('app-cwd') },
          launchOptions: {
            executablePath: expected('browser'), downloadsPath: expected('downloads'),
            tracesDir: expected('traces'), artifactsDir: expected('artifacts'),
            args: ['--load-extension=./extension'], proxy: { server: 'http://proxy.test:3128' },
          },
          contextOptions: {
            storageState: expected('auth.json'),
            recordHar: { path: expected('network.har'), urlFilter: '**/api/**' },
            recordVideo: { dir: expected('videos'), size: { width: 640, height: 480 } },
            clientCertificates: [
              { origin: 'https://example.com', certPath: expected('cert.pem'), keyPath: expected('key.pem') },
              { origin: 'https://other.test', pfxPath: expected('client.pfx'), passphrase: './secret' },
            ],
          },
        },
      });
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
        const filePath = `./file/${leaf}`;
        const envPath = `./env/${leaf}`;
        const cliPath = `./cli/${leaf}`;
        await fs.promises.writeFile(file, JSON.stringify({ outputDir: filePath, browser: { contextOptions: { storageState: filePath } } }));
        vi.stubEnv('PLAYWRIGHT_MCP_CONFIG', file);
        vi.stubEnv('PLAYWRIGHT_MCP_OUTPUT_DIR', env ? envPath : undefined);
        vi.stubEnv('PLAYWRIGHT_MCP_STORAGE_STATE', env ? envPath : undefined);
        const options = cli ? { outputDir: cliPath, storageState: cliPath } : {};
        const config = await resolveCLIConfig(options);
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
      const cwd = process.cwd();
      const uploadDir = path.dirname(configFile);
      const relativeUploads = path.relative(cwd, uploadDir);
      vi.stubEnv('PLAYWRIGHT_MCP_USER_DATA_DIR', './env-profile');
      vi.stubEnv('PLAYWRIGHT_MCP_EXECUTABLE_PATH', './env-browser');
      vi.stubEnv('PLAYWRIGHT_MCP_STORAGE_STATE', './env-auth.json');
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS', relativeUploads);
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
      const configFile = await writeConfigFile(input);
      const fromFile = await resolveCLIConfig({ config: configFile });
      expect(fromFile.browser.contextOptions.storageState).toEqual(storageState);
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

  describe('URL parameter redaction configuration', () => {
    beforeEach(() => vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', undefined));
    afterEach(() => vi.unstubAllEnvs());

    it('defaults to unchanged output and accepts trimmed programmatic names', async () => {
      expect((await resolveConfig({})).redactUrlParams).toBeUndefined();
      expect((await resolveConfig({ redactUrlParams: [' token ', 'API Key'] })).redactUrlParams).toEqual(['token', 'API Key']);
      expect((await resolveConfig({ redactUrlParams: [] })).redactUrlParams).toEqual([]);
    });

    it('uses file < environment < CLI precedence and lets empty values clear the list', async () => {
      const config = await writeConfigFile({ redactUrlParams: ['file-secret'] });
      expect((await resolveCLIConfig({ config })).redactUrlParams).toEqual(['file-secret']);
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', ' token , code ');
      expect((await resolveCLIConfig({ config })).redactUrlParams).toEqual(['token', 'code']);
      expect((await resolveCLIConfig({ config, redactUrlParams: ['cli-secret'] })).redactUrlParams).toEqual(['cli-secret']);
      expect((await resolveCLIConfig({ config, redactUrlParams: [] })).redactUrlParams).toEqual([]);
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', '');
      expect((await resolveCLIConfig({ config })).redactUrlParams).toEqual([]);
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', ' ');
      expect((await resolveCLIConfig({ config })).redactUrlParams).toEqual([]);
    });

    it.each(['null', '"token"', '1', 'false', '{}', '[1]', '[""]', '["token", " "]', '[[]]'])('rejects malformed programmatic/file lists: %s', async value => {
      const malformed = JSON.parse(`{"redactUrlParams":${value}}`);
      await expect(resolveConfig(malformed)).rejects.toThrow('redactUrlParams');
      const config = await writeConfigFile(malformed);
      await expect(resolveCLIConfig({ config })).rejects.toThrow('redactUrlParams');
      expect((await resolveCLIConfig({ config, redactUrlParams: [] })).redactUrlParams).toEqual([]);
    });

    it('rejects empty CSV entries only in the winning merged list', async () => {
      vi.stubEnv('PLAYWRIGHT_MCP_REDACT_URL_PARAMS', 'token,,code');
      await expect(resolveCLIConfig({})).rejects.toThrow('non-blank');
      expect((await resolveCLIConfig({ redactUrlParams: [] })).redactUrlParams).toEqual([]);
      await expect(resolveCLIConfig({ redactUrlParams: ['token', ''] })).rejects.toThrow('non-blank');
    });
  });

  describe('tool policy precedence', () => {
    beforeEach(() => {
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_TOOLS', undefined);
      vi.stubEnv('PLAYWRIGHT_MCP_BLOCKED_TOOLS', undefined);
    });
    afterEach(() => vi.unstubAllEnvs());

    it('replaces each array in file < environment < CLI order, including explicit empty lists', async () => {
      const config = await writeConfigFile({ allowedTools: ['browser_pdf_save'], blockedTools: ['browser_navigate'] });
      expect(await resolveCLIConfig({ config })).toMatchObject({ allowedTools: ['browser_pdf_save'], blockedTools: ['browser_navigate'] });
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_TOOLS', 'browser_install, browser_mouse_move_xy');
      vi.stubEnv('PLAYWRIGHT_MCP_BLOCKED_TOOLS', 'browser_evaluate');
      expect(await resolveCLIConfig({ config })).toMatchObject({ allowedTools: ['browser_install', 'browser_mouse_move_xy'], blockedTools: ['browser_evaluate'] });
      expect(await resolveCLIConfig({ config, allowedTools: ['browser_pdf_save'], blockedTools: [] })).toMatchObject({ allowedTools: ['browser_pdf_save'], blockedTools: [] });
      vi.stubEnv('PLAYWRIGHT_MCP_ALLOWED_TOOLS', '');
      vi.stubEnv('PLAYWRIGHT_MCP_BLOCKED_TOOLS', ' ');
      expect(await resolveCLIConfig({ config })).toMatchObject({ allowedTools: [], blockedTools: [] });
    });

    it('rejects malformed lists from environment and JSON, but validates only the winning source', async () => {
      const config = await writeConfigFile({ blockedTools: ['unknown_tool'] });
      await expect(resolveCLIConfig({ config })).rejects.toThrow('Unknown tool');
      vi.stubEnv('PLAYWRIGHT_MCP_BLOCKED_TOOLS', 'browser_navigate,');
      await expect(resolveCLIConfig({ config })).rejects.toThrow('non-blank');
      expect(await resolveCLIConfig({ config, blockedTools: [] })).toMatchObject({ blockedTools: [] });
    });
  });

  describe('client certificate proxy routing', () => {
    const clientCertificates = [{ origin: 'https://fixture.test', certPath: '/fixture.crt', keyPath: '/fixture.key' }];
    const proxy = { server: 'http://proxy.test:3128', username: 'fixture', password: 'disposable' };
    afterEach(() => vi.unstubAllEnvs());

    it.each([false, true])('preserves the launch proxy with certificates (isolated: %s)', async isolated => {
      const config = await resolveConfig({ browser: { isolated, launchOptions: { proxy }, contextOptions: { clientCertificates } } });
      expect(config.browser.contextOptions.proxy).toEqual(proxy);
      expect(config.browser.launchOptions.proxy).toEqual(proxy);
    });

    it('preserves a context proxy override, including an empty bypass overriding launch bypass', async () => {
      const contextProxy = { server: 'http://context-proxy.test:3128', bypass: '' };
      const config = await resolveConfig({ browser: {
        launchOptions: { proxy: { ...proxy, bypass: 'private.test' } },
        contextOptions: { clientCertificates, proxy: contextProxy },
      } });
      expect(config.browser.contextOptions.proxy).toEqual(contextProxy);
    });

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

    it('lowercases certificate proxy bypass entries for the interceptor\'s hostname match', async () => {
      const launchProxy = { ...proxy, bypass: 'Private.TEST,.Internal.Test' };
      const config = await resolveConfig({ browser: { launchOptions: { proxy: launchProxy }, contextOptions: { clientCertificates } } });
      expect(config.browser.contextOptions.proxy).toEqual({ ...proxy, bypass: 'private.test,.internal.test' });
      expect(config.browser.launchOptions.proxy).toEqual(launchProxy);
    });

    it.each(['*.private.test', '<local>', 'private.test:8443', '10.0.0.0/8', '[::1]', 'http://private.test'])('rejects bypass syntax the certificate interceptor ignores: %s', async entry => {
      for (const level of ['launch', 'context']) {
        const options = { proxy: { ...proxy, bypass: `ok.test,${entry}` } };
        await expect(resolveConfig({ browser: {
          launchOptions: level === 'launch' ? options : {},
          contextOptions: level === 'context' ? { clientCertificates, ...options } : { clientCertificates },
        } })).rejects.toThrow(`clientCertificates supports only host and domain entries in proxy.bypass, such as "example.com" or ".example.com"; unsupported: ${JSON.stringify(entry)}.`);
      }
    });

    it('validates the merged CLI, environment and file proxy settings', async () => {
      const config = await writeConfigFile({ browser: { contextOptions: { clientCertificates } } });
      expect((await resolveCLIConfig({ config, proxyServer: proxy.server })).browser.contextOptions.proxy).toEqual({ server: proxy.server });
      expect((await resolveCLIConfig({ config, proxyServer: proxy.server, proxyBypass: 'private.test' })).browser.contextOptions.proxy).toEqual({ server: proxy.server, bypass: 'private.test' });
      await expect(resolveCLIConfig({ config, proxyServer: proxy.server, proxyBypass: '*.private.test' })).rejects.toThrow('proxy.bypass');
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', proxy.server);
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_BYPASS', '<local>');
      await expect(resolveCLIConfig({ config })).rejects.toThrow('proxy.bypass');
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_BYPASS', '');
      expect((await resolveCLIConfig({ config })).browser.contextOptions.proxy).toEqual({ server: proxy.server });
    });

    it.each([undefined, []])('leaves proxy behavior unchanged without client certificates (%j)', async clientCertificates => {
      const config = await resolveConfig({ browser: { launchOptions: { proxy: { ...proxy, bypass: 'private.test' } }, contextOptions: { clientCertificates } } });
      expect(config.browser.contextOptions.proxy).toBeUndefined();
      expect(config.browser.launchOptions.proxy?.bypass).toBe('private.test');
    });

    it.each(['launch', 'context'])('rejects persistent Firefox with certificates and an effective %s proxy before launch', async level => {
      const config = await resolveConfig({ browser: {
        browserName: 'firefox',
        launchOptions: level === 'launch' ? { proxy } : {},
        contextOptions: { clientCertificates, ...(level === 'context' && { proxy }) },
      } });
      expect(() => contextFactory(config)).toThrow('Persistent Firefox does not support clientCertificates together with a proxy');
    });

    it('validates persistent Firefox after merging file, environment and CLI options', async () => {
      const config = await writeConfigFile({ browser: { browserName: 'firefox', contextOptions: { clientCertificates } } });
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', proxy.server);
      const resolved = await resolveCLIConfig({ config });
      expect(() => contextFactory(resolved)).toThrow('Persistent Firefox');
      expect((await resolveCLIConfig({ config, isolated: true })).browser.contextOptions.proxy).toEqual({ server: proxy.server });
    });

    it.each([undefined, []])('allows persistent Firefox proxies without certificates (%j)', async clientCertificates => {
      const config = await resolveConfig({ browser: { browserName: 'firefox', launchOptions: { proxy }, contextOptions: { clientCertificates } } });
      expect(config.browser.launchOptions.proxy).toEqual(proxy);
      expect(() => contextFactory(config)).not.toThrow();
    });

    it('preserves the explicit proxy override for isolated Firefox certificates', async () => {
      const contextProxy = { server: 'http://override.test:3128', bypass: '' };
      const config = await resolveConfig({ browser: {
        browserName: 'firefox', isolated: true,
        launchOptions: { proxy: { ...proxy, bypass: 'private.test' } },
        contextOptions: { clientCertificates, proxy: contextProxy },
      } });
      expect(config.browser.contextOptions.proxy).toEqual(contextProxy);
      expect(() => contextFactory(config)).not.toThrow();
    });

    it.each([
      { remoteEndpoint: 'ws://remote.test' },
      { cdpEndpoint: 'http://127.0.0.1:9222' },
      { cdpLaunch: { command: 'fixture-browser' } },
    ])('does not treat an attached/remote context as a local persistent launch (%j)', async connection => {
      const config = await resolveConfig({ browser: {
        browserName: 'firefox', ...connection,
        launchOptions: { proxy }, contextOptions: { clientCertificates },
      } });
      expect(config.browser.contextOptions.proxy).toEqual(proxy);
      expect(() => contextFactory(config)).not.toThrow();
    });

    it('allows persistent Firefox certificates without a proxy', async () => {
      const config = await resolveConfig({ browser: { browserName: 'firefox', contextOptions: { clientCertificates } } });
      expect(config.browser.contextOptions.clientCertificates).toEqual(clientCertificates);
      expect(config.browser.contextOptions.proxy).toBeUndefined();
      expect(() => contextFactory(config)).not.toThrow();
    });

    it('allows certificates without a configured proxy', async () => {
      const config = await resolveConfig({ browser: { contextOptions: { clientCertificates } } });
      expect(config.browser.contextOptions.proxy).toBeUndefined();
    });
  });

  describe('proxy server credentials', () => {
    beforeEach(() => {
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', '');
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_BYPASS', '');
    });
    afterEach(() => vi.unstubAllEnvs());

    it.each([
      ['http://user:p%40ss@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: 'p@ss' }],
      ['http://user:pa%ss@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: 'pa%ss' }],
      ['http://us%C3%A9r:p%40ss%word@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'usér', password: 'p@ss%word' }],
      ['http://user:%FF%40@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: '%FF%40' }],
      ['user:secret@proxy.test:3128', { server: 'http://proxy.test:3128', username: 'user', password: 'secret' }],
      ['socks5://user@proxy.test:1080', { server: 'socks5://proxy.test:1080', username: 'user', password: '' }],
      ['http://proxy.test:3128', { server: 'http://proxy.test:3128' }],
      ['proxy.test:3128', { server: 'proxy.test:3128' }],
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

    it('moves credentials out of PLAYWRIGHT_MCP_PROXY_SERVER', async () => {
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', 'http://user:secret@proxy.test:3128');
      expect((await resolveCLIConfig({})).browser.launchOptions.proxy).toEqual({ server: 'http://proxy.test:3128', username: 'user', password: 'secret' });
    });
  });

  describe('authenticated proxies', () => {
    beforeEach(() => {
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_SERVER', '');
      vi.stubEnv('PLAYWRIGHT_MCP_PROXY_BYPASS', '');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    const proxy = { server: 'http://private-proxy.test:3128', username: 'private-user', password: 'private-password' };

    // Playwright 1.65 answers only proxy challenges with proxy credentials
    // (microsoft/playwright#43482), so the 1.63 leak warning was removed;
    // tests/proxy-credentials.integration.test.ts checks the real browsers.
    it.each(['launch', 'context', 'both'])('applies %s proxy credentials without a startup warning', async level => {
      const warning = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const config = await resolveConfig({ browser: {
        launchOptions: level === 'context' ? {} : { proxy },
        contextOptions: level === 'launch' ? {} : { proxy },
      } });
      expect(warning).not.toHaveBeenCalled();
      expect(level === 'context' ? config.browser.contextOptions.proxy : config.browser.launchOptions.proxy).toEqual(proxy);
    });
  });

  describe('file paths', () => {
    beforeEach(() => vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', ''));
    afterEach(() => vi.unstubAllEnvs());

    it('preserves the legacy default', async () => {
      expect((await resolveConfig({})).filePaths).toBeUndefined();
      expect((await resolveCLIConfig({})).filePaths).toBeUndefined();
    });

    it.each(['relative', 'absolute'] as const)('resolves %s from every source', async filePaths => {
      expect((await resolveConfig({ filePaths })).filePaths).toBe(filePaths);
      const config = await writeConfigFile({ filePaths });
      expect((await resolveCLIConfig({ config })).filePaths).toBe(filePaths);
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', filePaths);
      expect((await resolveCLIConfig({})).filePaths).toBe(filePaths);
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', '');
      expect((await resolveCLIConfig({ filePaths })).filePaths).toBe(filePaths);
    });

    it.each(['relative', 'absolute'] as const)('applies CLI > env > config precedence for %s', async mode => {
      const other = mode === 'relative' ? 'absolute' : 'relative';
      const config = await writeConfigFile({ filePaths: other });
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', mode);
      expect((await resolveCLIConfig({ config })).filePaths).toBe(mode);
      expect((await resolveCLIConfig({ config, filePaths: other })).filePaths).toBe(other);
    });

    it.each(['relative', 'absolute'] as const)('lets CLI %s override an invalid environment value', async filePaths => {
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', 'invalid');
      expect((await resolveCLIConfig({ filePaths })).filePaths).toBe(filePaths);
    });

    it.each(['invalid', '', null, 0])('rejects invalid config value %j', async filePaths => {
      // SAFETY: deliberately pass invalid runtime input to test configuration validation.
      const config = { filePaths } as Config;
      await expect(resolveConfig(config)).rejects.toThrow('filePaths');
      await expect(resolveCLIConfig({ config: await writeConfigFile(config) })).rejects.toThrow('filePaths');
    });

    it('rejects invalid environment and CLI values', async () => {
      await expect(resolveCLIConfig({ filePaths: 'invalid' })).rejects.toThrow('filePaths');
      vi.stubEnv('PLAYWRIGHT_MCP_FILE_PATHS', 'invalid');
      await expect(resolveCLIConfig({})).rejects.toThrow('filePaths');
    });
  });

  describe('image responses', () => {
    beforeEach(() => vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', ''));
    afterEach(() => vi.unstubAllEnvs());

    it.each(['allow', 'omit', 'auto', 'only'] as const)('resolves %s from config, environment and CLI', async mode => {
      expect((await resolveConfig({ imageResponses: mode })).imageResponses).toBe(mode);
      const configFile = await writeConfigFile({ imageResponses: mode });
      expect((await resolveCLIConfig({ config: configFile })).imageResponses).toBe(mode);
      vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', mode);
      expect((await resolveCLIConfig({})).imageResponses).toBe(mode);
      vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', '');
      expect((await resolveCLIConfig({ imageResponses: mode })).imageResponses).toBe(mode);
    });

    it('applies file, environment and CLI precedence including allow overrides', async () => {
      const configFile = await writeConfigFile({ imageResponses: 'only' });
      vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', 'omit');
      expect((await resolveCLIConfig({ config: configFile })).imageResponses).toBe('omit');
      expect((await resolveCLIConfig({ config: configFile, imageResponses: 'only' })).imageResponses).toBe('only');
      expect((await resolveCLIConfig({ config: configFile, imageResponses: 'allow' })).imageResponses).toBe('allow');
      vi.stubEnv('PLAYWRIGHT_MCP_IMAGE_RESPONSES', 'allow');
      expect((await resolveCLIConfig({ config: configFile })).imageResponses).toBe('allow');
    });
  });

  describe('resolveConfig', () => {
    it('should resolve default config when empty config provided', async () => {
      const config = await resolveConfig({});

      expect(config.browser.browserName).toBe('chromium');
      expect(config.timeouts.navigationTimeout).toBe(60000);
      expect(config.timeouts.defaultTimeout).toBe(5000);
      expect(config.timeouts.settle).toBe(500);
      expect(config.timeouts.idle).toBe(0);
      expect(config.saveTrace).toBe(false);
    });

    it('should merge custom browser config', async () => {
      const customConfig: Config = {
        browser: {
          browserName: 'firefox',
          launchOptions: {
            headless: true,
          },
        },
      };

      const config = await resolveConfig(customConfig);

      expect(config.browser.browserName).toBe('firefox');
      expect(config.browser.launchOptions.headless).toBe(true);
    });

    it('should merge custom timeout config', async () => {
      const customConfig: Config = {
        timeouts: {
          navigationTimeout: 30000,
          defaultTimeout: 10000,
          settle: 250,
        },
      };

      const config = await resolveConfig(customConfig);

      expect(config.timeouts.navigationTimeout).toBe(30000);
      expect(config.timeouts.defaultTimeout).toBe(10000);
      expect(config.timeouts.settle).toBe(250);
    });

    it('should merge network config', async () => {
      const customConfig: Config = {
        network: {
          allowedOrigins: ['example.com'],
          blockedOrigins: ['ads.example.com'],
        },
      };

      const config = await resolveConfig(customConfig);

      expect(config.network.allowedOrigins).toEqual(['example.com']);
      expect(config.network.blockedOrigins).toEqual(['ads.example.com']);
    });

    it('should handle save trace option', async () => {
      const customConfig: Config = {
        saveTrace: true,
      };

      const config = await resolveConfig(customConfig);

      expect(config.saveTrace).toBe(true);
    });

    it('should preserve default values when not overridden', async () => {
      const customConfig: Config = {
        browser: {
          browserName: 'webkit',
        },
      };

      const config = await resolveConfig(customConfig);

      expect(config.browser.browserName).toBe('webkit');
      expect(config.timeouts.navigationTimeout).toBe(60000);
      expect(config.saveTrace).toBe(false);
    });

    it('should reject an invalid browser profile directory name', async () => {
      await expect(resolveConfig({ browser: { profileDirName: 'my-profile' } }))
          .rejects.toThrow(/Invalid browser profile directory name/);
    });
  });

  describe('security-sensitive string configuration', () => {
    const savedAuthToken = process.env.PLAYWRIGHT_MCP_AUTH_TOKEN;
    const savedUploadDirs = process.env.PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS;
    const savedOutputDir = process.env.PLAYWRIGHT_MCP_OUTPUT_DIR;

    afterEach(() => {
      if (savedAuthToken === undefined)
        delete process.env.PLAYWRIGHT_MCP_AUTH_TOKEN;
      else
        process.env.PLAYWRIGHT_MCP_AUTH_TOKEN = savedAuthToken;
      if (savedUploadDirs === undefined)
        delete process.env.PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS;
      else
        process.env.PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS = savedUploadDirs;
      if (savedOutputDir === undefined)
        delete process.env.PLAYWRIGHT_MCP_OUTPUT_DIR;
      else
        process.env.PLAYWRIGHT_MCP_OUTPUT_DIR = savedOutputDir;
    });

    it('rejects blank auth tokens from config, CLI, and environment', async () => {
      await expect(resolveConfig({ server: { authToken: '' } })).rejects.toThrow(/authToken.*blank/i);
      await expect(resolveConfig({ server: { authToken: '   ' } })).rejects.toThrow(/authToken.*blank/i);
      await expect(resolveCLIConfig({ authToken: '   ' })).rejects.toThrow(/authToken.*blank/i);
      const configFile = await writeConfigFile({ server: { authToken: '   ' } });
      await expect(resolveCLIConfig({ config: configFile })).rejects.toThrow(/authToken.*blank/i);

      process.env.PLAYWRIGHT_MCP_AUTH_TOKEN = '   ';
      await expect(resolveCLIConfig({})).rejects.toThrow(/authToken.*blank/i);
    });

    it('keeps an explicitly empty upload directory list as deny-all', async () => {
      expect(uploadDirectoryList('')).toEqual([]);
      process.env.PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS = '';
      expect((await resolveCLIConfig({})).browser.allowedUploadDirs).toEqual([]);

      process.env.PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS = '/safe; ;/also-safe';
      await expect(resolveCLIConfig({})).rejects.toThrow(/allowedUploadDirs.*blank/i);
      await expect(resolveConfig({ browser: { allowedUploadDirs: ['/safe', ' '] } })).rejects.toThrow(/allowedUploadDirs.*blank/i);
    });

    it('rejects a whitespace-only output directory from the environment', async () => {
      process.env.PLAYWRIGHT_MCP_OUTPUT_DIR = '   ';
      await expect(resolveCLIConfig({})).rejects.toThrow(/outputDir.*blank/i);
    });

    it.each(['null', '{}', '"/safe"', '1', 'false', '[1]'])('rejects malformed upload directories from JSON: %s', async value => {
      delete process.env.PLAYWRIGHT_MCP_ALLOWED_UPLOAD_DIRS;
      const malformed = JSON.parse(`{"browser":{"allowedUploadDirs":${value}}}`);
      const configFile = await writeConfigFile(malformed);
      try {
        await expect(resolveConfig(malformed)).rejects.toThrow(/allowedUploadDirs/);
        await expect(resolveCLIConfig({ config: configFile })).rejects.toThrow(/allowedUploadDirs/);
      } finally {
        await fs.promises.rm(path.dirname(configFile), { recursive: true, force: true });
      }
    });
  });

  describe('extension tab groups', () => {
    beforeEach(() => vi.stubEnv('PLAYWRIGHT_MCP_NO_TAB_GROUP', undefined));
    afterEach(() => vi.unstubAllEnvs());

    it('defaults to grouping and preserves explicit programmatic settings', async () => {
      expect((await resolveConfig({})).tabGroup).toBe(true);
      expect((await resolveConfig({ tabGroup: false })).tabGroup).toBe(false);
      expect((await resolveConfig({ tabGroup: true })).tabGroup).toBe(true);
      expect((await resolveCLIConfig({})).tabGroup).toBe(true);
    });

    it('does not let Commander defaults override the config file', async () => {
      const config = await writeConfigFile({ tabGroup: false });
      expect((await resolveCLIConfig({ config, tabGroup: true })).tabGroup).toBe(false);
      expect((await resolveCLIConfig({ tabGroup: false })).tabGroup).toBe(false);
    });

    it.each([
      ['1', false], ['true', false], ['0', true], ['false', true],
    ])('applies NO_TAB_GROUP=%s over the config file', async (value, expected) => {
      const config = await writeConfigFile({ tabGroup: !expected });
      vi.stubEnv('PLAYWRIGHT_MCP_NO_TAB_GROUP', value);
      expect((await resolveCLIConfig({ config, tabGroup: true })).tabGroup).toBe(expected);
      expect((await resolveCLIConfig({ config, tabGroup: false })).tabGroup).toBe(false);
    });

    it.each(['', 'invalid'])('leaves file settings unchanged for env value %j', async value => {
      vi.stubEnv('PLAYWRIGHT_MCP_NO_TAB_GROUP', value);
      const config = await writeConfigFile({ tabGroup: false });
      expect((await resolveCLIConfig({ config })).tabGroup).toBe(false);
    });
  });

  describe('sandbox defaults', () => {
    const savedSandbox = process.env.PLAYWRIGHT_MCP_SANDBOX;

    beforeEach(() => {
      delete process.env.PLAYWRIGHT_MCP_SANDBOX;
    });

    afterEach(() => {
      vi.restoreAllMocks();
      if (savedSandbox === undefined)
        delete process.env.PLAYWRIGHT_MCP_SANDBOX;
      else
        process.env.PLAYWRIGHT_MCP_SANDBOX = savedSandbox;
    });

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

      process.env.PLAYWRIGHT_MCP_SANDBOX = 'true';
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
    try {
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
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reads the settle timeout from the environment and lets CLI override it', async () => {
    const previous = process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE;
    process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE = '250';
    try {
      expect((await resolveCLIConfig({})).timeouts.settle).toBe(250);
      expect((await resolveCLIConfig({ timeoutSettle: 100 })).timeouts.settle).toBe(100);
    } finally {
      if (previous === undefined)
        delete process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE;
      else
        process.env.PLAYWRIGHT_MCP_TIMEOUT_SETTLE = previous;
    }
  });

  it.each(['', '   ', '\t\n'])('ignores blank numeric timeout environment values %j', async value => {
    const config = await writeConfigFile({ timeouts: { settle: 175, navigationTimeout: 9000, defaultTimeout: 1250 } });
    vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_SETTLE', value);
    vi.stubEnv('PLAYWRIGHT_MCP_NAVIGATION_TIMEOUT', value);
    vi.stubEnv('PLAYWRIGHT_MCP_DEFAULT_TIMEOUT', value);
    try {
      expect((await resolveCLIConfig({})).timeouts).toMatchObject({ settle: 500, navigationTimeout: 60000, defaultTimeout: 5000 });
      expect((await resolveCLIConfig({ config })).timeouts).toMatchObject({ settle: 175, navigationTimeout: 9000, defaultTimeout: 1250 });
      expect((await resolveCLIConfig({ config, timeoutSettle: 0 })).timeouts.settle).toBe(0);
      vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_SETTLE', '0');
      expect((await resolveCLIConfig({ config })).timeouts.settle).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('idle timeout', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('merges config, environment, and CLI values and preserves explicit zero', async () => {
      const config = await writeConfigFile({ timeouts: { idle: 1000 } });
      vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_IDLE', '');
      expect((await resolveCLIConfig({ config })).timeouts.idle).toBe(1000);
      vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_IDLE', '  ');
      expect((await resolveCLIConfig({ config })).timeouts.idle).toBe(1000);
      vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_IDLE', '2000');
      expect((await resolveCLIConfig({ config })).timeouts.idle).toBe(2000);
      expect((await resolveCLIConfig({ config, timeoutIdle: 0 })).timeouts.idle).toBe(0);
      expect((await resolveConfig({ timeouts: { idle: 2147483647 } })).timeouts.idle).toBe(2147483647);
    });

    it.each([-1, 0.5, Infinity, NaN, 2147483648])('rejects invalid numeric idle timeout %s before browser setup', async idle => {
      await expect(resolveConfig({ timeouts: { idle } })).rejects.toThrow('timeouts.idle must be an integer');
      await expect(resolveCLIConfig({ timeoutIdle: idle })).rejects.toThrow('timeouts.idle must be an integer');
    });

    it.each(['-1', '1.5', 'NaN', 'Infinity', '123ms', '2147483648'])('rejects invalid environment idle timeout %s', async idle => {
      vi.stubEnv('PLAYWRIGHT_MCP_TIMEOUT_IDLE', idle);
      await expect(resolveCLIConfig({})).rejects.toThrow('timeouts.idle must be an integer');
    });
  });

  describe('numeric settings', () => {
    afterEach(() => vi.unstubAllEnvs());

    const settings = [
      { name: 'browser.cdpLaunch.startupTimeoutMs', env: 'PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', cli: 'cdpLaunchStartupTimeout', file: (value: unknown) => ({ browser: { cdpLaunch: { command: 'app', startupTimeoutMs: value } } }), invalid: [0, -1, 1.5, 2147483648] },
      { name: 'browser.cdpLaunch.port', env: 'PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', cli: 'cdpLaunchPort', file: (value: unknown) => ({ browser: { cdpLaunch: { command: 'app', port: value } } }), invalid: [0, -1, 9222.5, 65536] },
      { name: 'browser.cdpTimeout', env: 'PLAYWRIGHT_MCP_CDP_TIMEOUT', cli: 'cdpTimeout', file: (value: unknown) => ({ browser: { cdpTimeout: value } }), invalid: [-1, 1.5, 2147483648] },
      { name: 'server.port', env: 'PLAYWRIGHT_MCP_PORT', cli: 'port', file: (value: unknown) => ({ server: { port: value } }), invalid: [-1, 80.5, 65536] },
      { name: 'timeouts.navigationTimeout', env: 'PLAYWRIGHT_MCP_NAVIGATION_TIMEOUT', cli: 'navigationTimeout', file: (value: unknown) => ({ timeouts: { navigationTimeout: value } }), invalid: [-1, 1.5, 2147483648] },
      { name: 'timeouts.defaultTimeout', env: 'PLAYWRIGHT_MCP_DEFAULT_TIMEOUT', cli: 'defaultTimeout', file: (value: unknown) => ({ timeouts: { defaultTimeout: value } }), invalid: [-1, 1.5, 2147483648] },
      { name: 'timeouts.settle', env: 'PLAYWRIGHT_MCP_TIMEOUT_SETTLE', cli: 'timeoutSettle', file: (value: unknown) => ({ timeouts: { settle: value } }), invalid: [-1, 1.5, 2147483648] },
    ] as const;

    it.each(settings)('rejects a mistyped $name from the environment, CLI, or config file before launching anything', async ({ name, env, cli, file, invalid }) => {
      // A non-numeric environment value became NaN; a NaN CDP launch deadline
      // never expired, so the attach loop retried forever.
      // cdpLaunch settings apply with the command from the same layer.
      const launch = { cdpLaunchCommand: 'app' };
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', 'app');
      vi.stubEnv(env, '30s');
      await expect(resolveCLIConfig({})).rejects.toThrow(`${name} (`);
      await expect(resolveCLIConfig({})).rejects.toThrow('must be an integer from');
      vi.stubEnv(env, '');
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', '');
      await expect(resolveCLIConfig({ ...launch, [cli]: NaN })).rejects.toThrow(/must be an integer from \d+ to \d+; got NaN\./);
      await expect(resolveCLIConfig({ config: await writeConfigFile(file('30000') as Config) })).rejects.toThrow(`got "30000"`);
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

    it.each(settings)('rejects an explicit JSON null for $name instead of treating it as omitted', async ({ name, file }) => {
      // server.port: null started an HTTP listener on an ephemeral port, and
      // cdpLaunch.port: null allocated a port whose reservation was never released.
      await expect(resolveCLIConfig({ config: await writeConfigFile(file(null) as Config) })).rejects.toThrow(`${name} (`);
      await expect(resolveConfig(file(null) as Config)).rejects.toThrow(/; got null\. Omit the setting to use its default\./);
    });

    it('keeps valid values, explicit zeros where documented, and defaults', async () => {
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
      // Explicitly blank environment values keep the defaults.
      vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', ' ');
      expect((await resolveCLIConfig({})).browser.cdpLaunch?.startupTimeoutMs).toBeUndefined();
    });

    describe('CDP launch settings across layers', () => {
      beforeEach(() => {
        for (const name of Object.keys(process.env)) {
          if (name.startsWith('PLAYWRIGHT_MCP_'))
            vi.stubEnv(name, undefined);
        }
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

      it('validates a startup timeout from the environment against a CLI command', async () => {
        // The CLI launch object replaced the environment's wholesale, so a
        // mistyped environment timeout was dropped instead of rejected.
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', '30s');
        await expect(resolveCLIConfig({ cdpLaunchCommand: 'app' })).rejects.toThrow('browser.cdpLaunch.startupTimeoutMs (');
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', '0');
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', undefined);
        await expect(resolveCLIConfig({ cdpLaunchCommand: 'app' })).rejects.toThrow('browser.cdpLaunch.port (');
      });

      it('applies valid port and timeout from other layers with field-level precedence', async () => {
        const configFile = await writeConfigFile({ browser: { cdpLaunch: { command: 'file-app', args: ['--file-arg'], port: 9001, startupTimeoutMs: 1000 } } });
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_STARTUP_TIMEOUT', '2000');
        expect((await resolveCLIConfig({ config: configFile, cdpLaunchCommand: 'cli-app' })).browser.cdpLaunch)
            .toEqual({ command: 'cli-app', port: 9001, startupTimeoutMs: 2000 });
        expect((await resolveCLIConfig({ config: configFile, cdpLaunchStartupTimeout: 3000 })).browser.cdpLaunch)
            .toEqual({ command: 'file-app', args: ['--file-arg'], port: 9001, startupTimeoutMs: 3000 });
        // A settings-only file applies to a command from the environment.
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND', 'env-app');
        const settingsFile = await writeConfigFile({ browser: { cdpLaunch: { port: 9002 } as any } });
        expect((await resolveCLIConfig({ config: settingsFile })).browser.cdpLaunch).toEqual({ command: 'env-app', port: 9002, startupTimeoutMs: 2000 });
      });

      it('rejects launch arguments that would be separated from their command', async () => {
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_ARGS', '--remote-debugging-port={port}');
        await expect(resolveCLIConfig({ cdpLaunchCommand: 'cli-app' }))
            .rejects.toThrow('browser.cdpLaunch args from the environment would be ignored');
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_ARGS', undefined);
        const configFile = await writeConfigFile({ browser: { cdpLaunch: { command: 'file-app' } } });
        await expect(resolveCLIConfig({ config: configFile, cdpLaunchCwd: './cli-cwd' }))
            .rejects.toThrow('browser.cdpLaunch cwd from the CLI would be ignored');
      });

      it('rejects a config-file launch block without any command', async () => {
        const configFile = await writeConfigFile({ browser: { cdpLaunch: { startupTimeoutMs: 1000 } as any } });
        await expect(resolveCLIConfig({ config: configFile })).rejects.toThrow('browser.cdpLaunch in the config file needs a command');
      });

      it('rejects CLI and environment launch settings without any command instead of dropping them', async () => {
        // Orphaned CLI/environment settings were dropped before numeric
        // validation, so an out-of-range value started the server anyway.
        await expect(resolveCLIConfig({ cdpLaunchStartupTimeout: -1 })).rejects.toThrow('browser.cdpLaunch in the CLI needs a command (found startupTimeoutMs)');
        await expect(resolveCLIConfig({ cdpLaunchArgs: ['x'], cdpLaunchPort: 9222 })).rejects.toThrow('browser.cdpLaunch in the CLI needs a command (found args, port)');
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', '9222');
        await expect(resolveCLIConfig({})).rejects.toThrow('browser.cdpLaunch in the environment needs a command (found port): set browser.cdpLaunch.command, --cdp-launch-command or PLAYWRIGHT_MCP_CDP_LAUNCH_COMMAND');
        // A blank command is no command.
        await expect(resolveCLIConfig({ cdpLaunchCommand: '', cdpLaunchStartupTimeout: 1000 })).rejects.toThrow('browser.cdpLaunch in the environment and the CLI needs a command (found port, startupTimeoutMs)');
        vi.stubEnv('PLAYWRIGHT_MCP_CDP_LAUNCH_PORT', undefined);
        expect((await resolveCLIConfig({})).browser.cdpLaunch).toBeUndefined();
      });
    });
  });

  describe('snapshot boxes', () => {
    const saved = process.env.PLAYWRIGHT_MCP_SNAPSHOT_BOXES;

    afterEach(() => {
      if (saved === undefined)
        delete process.env.PLAYWRIGHT_MCP_SNAPSHOT_BOXES;
      else
        process.env.PLAYWRIGHT_MCP_SNAPSHOT_BOXES = saved;
    });

    it('accepts a default in the config object', async () => {
      expect((await resolveConfig({ snapshot: { boxes: true } })).snapshot?.boxes).toBe(true);
    });

    it('applies config file, environment, and CLI precedence', async () => {
      const configFile = await writeConfigFile({ snapshot: { boxes: true } });
      expect((await resolveCLIConfig({ config: configFile })).snapshot?.boxes).toBe(true);

      process.env.PLAYWRIGHT_MCP_SNAPSHOT_BOXES = '0';
      expect((await resolveCLIConfig({ config: configFile })).snapshot?.boxes).toBe(false);
      expect((await resolveCLIConfig({ config: configFile, snapshotBoxes: true })).snapshot?.boxes).toBe(true);
    });
  });

  describe('snapshot mode', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('applies config file, environment, and CLI precedence without dropping snapshot.boxes from another layer', async () => {
      const configFile = await writeConfigFile({ snapshot: { mode: 'full' } });
      expect((await resolveCLIConfig({ config: configFile, snapshotBoxes: true })).snapshot).toEqual({ mode: 'full', boxes: true });

      vi.stubEnv('PLAYWRIGHT_MCP_SNAPSHOT_MODE', 'incremental');
      expect((await resolveCLIConfig({ config: configFile })).snapshot?.mode).toBe('incremental');
      expect((await resolveCLIConfig({ config: configFile, snapshotMode: 'full' })).snapshot?.mode).toBe('full');
    });

    it('rejects modes other than incremental and full', async () => {
      await expect(resolveCLIConfig({ snapshotMode: 'none' })).rejects.toThrow('snapshot.mode must be "incremental" or "full".');
      await expect(resolveConfig({ snapshot: { mode: 'diff' as 'full' } })).rejects.toThrow('snapshot.mode must be "incremental" or "full".');
    });
  });

  describe('settle mode', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('defaults to adaptive and applies config file, environment, and CLI precedence without dropping the settle delay', async () => {
      expect((await resolveCLIConfig({})).timeouts.settleMode).toBe('adaptive');
      const configFile = await writeConfigFile({ timeouts: { settleMode: 'fixed', settle: 250 } });
      expect((await resolveCLIConfig({ config: configFile })).timeouts).toMatchObject({ settleMode: 'fixed', settle: 250 });

      vi.stubEnv('PLAYWRIGHT_MCP_SETTLE_MODE', 'adaptive');
      expect((await resolveCLIConfig({ config: configFile })).timeouts).toMatchObject({ settleMode: 'adaptive', settle: 250 });
      expect((await resolveCLIConfig({ config: configFile, settleMode: 'fixed' })).timeouts.settleMode).toBe('fixed');
      expect((await resolveCLIConfig({ config: configFile, settleMode: 'adaptive-audits' })).timeouts.settleMode).toBe('adaptive-audits');
      vi.stubEnv('PLAYWRIGHT_MCP_SETTLE_MODE', 'adaptive-audits');
      expect((await resolveCLIConfig({ config: configFile })).timeouts.settleMode).toBe('adaptive-audits');
    });

    it('rejects modes other than adaptive, adaptive-audits and fixed', async () => {
      const message = 'timeouts.settleMode must be "adaptive", "adaptive-audits" or "fixed".';
      await expect(resolveCLIConfig({ settleMode: 'none' })).rejects.toThrow(message);
      await expect(resolveConfig({ timeouts: { settleMode: 'quick' as 'fixed' } })).rejects.toThrow(message);
      vi.stubEnv('PLAYWRIGHT_MCP_SETTLE_MODE', 'audits');
      await expect(resolveCLIConfig({})).rejects.toThrow(message);
    });
  });

  describe('resolveCLIConfig browser.profileDirName', () => {
    const saved = process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME;

    afterEach(() => {
      if (saved === undefined)
        delete process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME;
      else
        process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME = saved;
    });

    it('resolves the profile directory name from the CLI option', async () => {
      expect((await resolveCLIConfig({
        extension: true,
        userDataDir: '/tmp/x',
        profileDirName: 'Profile 7',
      })).browser.profileDirName).toBe('Profile 7');
    });

    it('applies config file, environment, and CLI precedence', async () => {
      const configFile = await writeConfigFile({ browser: { profileDirName: 'Default' } });
      expect((await resolveCLIConfig({ config: configFile })).browser.profileDirName).toBe('Default');

      process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME = 'Profile 1';
      expect((await resolveCLIConfig({ config: configFile })).browser.profileDirName).toBe('Profile 1');
      expect((await resolveCLIConfig({ config: configFile, profileDirName: 'Profile 2' })).browser.profileDirName).toBe('Profile 2');
    });

    it('treats an empty environment value as unset', async () => {
      process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME = '';
      expect((await resolveCLIConfig({})).browser.profileDirName).toBeUndefined();
    });

    it('treats a whitespace-only environment value as unset and keeps the file fallback', async () => {
      const configFile = await writeConfigFile({ browser: { profileDirName: 'Profile 1' } });
      process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME = '   ';
      expect((await resolveCLIConfig({ config: configFile })).browser.profileDirName).toBe('Profile 1');
    });

    it.each(['my-profile', 'Default/../../etc', 'Profile 1 ', ''])('rejects an invalid profile directory name from the CLI: %s', async profileDirName => {
      await expect(resolveCLIConfig({ profileDirName })).rejects.toThrow(/Invalid browser profile directory name/);
    });

    it.each([
      ['["Default"]', 'Invalid browser profile directory name ["Default"]'],
      ['null', 'Invalid browser profile directory name null'],
    ])('rejects a non-string profile directory name from a config file: %s', async (value, message) => {
      const malformed = JSON.parse(`{"browser":{"profileDirName":${value}}}`);
      const configFile = await writeConfigFile(malformed);
      try {
        await expect(resolveConfig(malformed)).rejects.toThrow(message);
        await expect(resolveCLIConfig({ config: configFile })).rejects.toThrow(message);
      } finally {
        await fs.promises.rm(path.dirname(configFile), { recursive: true, force: true });
      }
    });
  });

  describe('parseCdpHeaders', () => {
    it('parses "Name: Value" entries, keeping colons inside the value', () => {
      expect(parseCdpHeaders(['X-Forwarded-Proto: value:with:colons'])).toEqual({
        'X-Forwarded-Proto': 'value:with:colons',
      });
    });

    it('parses multiple header entries', () => {
      expect(parseCdpHeaders(['Authorization: Bearer abc', 'X-Env: prod'])).toEqual({
        'Authorization': 'Bearer abc',
        'X-Env': 'prod',
      });
    });

    it('returns undefined for empty input', () => {
      expect(parseCdpHeaders(undefined)).toBeUndefined();
      expect(parseCdpHeaders([])).toBeUndefined();
    });

    it('throws on entries without a colon separator', () => {
      expect(() => parseCdpHeaders(['NoColonHere'])).toThrow(/expected "Name: Value" format/);
    });

    it('throws when the header name is empty', () => {
      expect(() => parseCdpHeaders([': value'])).toThrow(/header name is empty/);
    });
  });

  describe('resolveCLIConfig CDP headers', () => {
    const envKeys = ['PLAYWRIGHT_MCP_CDP_HEADERS', 'PLAYWRIGHT_MCP_CDP_TIMEOUT'];
    const saved: Record<string, string | undefined> = {};
    for (const key of envKeys)
      saved[key] = process.env[key];

    afterEach(() => {
      for (const key of envKeys) {
        if (saved[key] === undefined)
          delete process.env[key];
        else
          process.env[key] = saved[key];
      }
    });

    it('parses --cdp-header CLI options into a header map', async () => {
      const config = await resolveCLIConfig({
        cdpEndpoint: 'http://127.0.0.1:9222',
        cdpHeader: ['Authorization: Bearer token:with:colons'],
        cdpTimeout: 4321,
      });

      expect(config.browser.cdpHeaders).toEqual({ Authorization: 'Bearer token:with:colons' });
      expect(config.browser.cdpTimeout).toBe(4321);
    });

    it('preserves all colons and commas inside CDP header values, including through environment parsing', async () => {
      const field = fc.stringMatching(/^[a-z]{1,8}$/);
      const value = fc.array(fc.constantFrom('a', 'X', '0', ':', ',', ' '), { maxLength: 16 }).map(chars => chars.join('').trim());
      await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.tuple(field, value), { selector: ([name]) => name, minLength: 1, maxLength: 6 }), async entries => {
        const headers = entries.map(([name, value]) => `X-${name}: ${value}`);
        process.env.PLAYWRIGHT_MCP_CDP_HEADERS = headers.join('\n');
        const expected = Object.fromEntries(entries.map(([name, value]) => [`X-${name}`, value]));
        expect((await resolveCLIConfig({})).browser.cdpHeaders).toEqual(expected);
        expect((await resolveCLIConfig({ cdpHeader: headers })).browser.cdpHeaders).toEqual(expected);
      }), { numRuns: 24, examples: [[[['forward', 'a:b, c']]]] });
    });

    it('reads CDP headers and timeout from environment variables', async () => {
      delete process.env.PLAYWRIGHT_MCP_CDP_HEADERS;
      delete process.env.PLAYWRIGHT_MCP_CDP_TIMEOUT;
      process.env.PLAYWRIGHT_MCP_CDP_HEADERS = 'X-Forwarded-Proto: value:with:colons';
      process.env.PLAYWRIGHT_MCP_CDP_TIMEOUT = '9000';

      const config = await resolveCLIConfig({ cdpEndpoint: 'http://127.0.0.1:9222' });

      expect(config.browser.cdpHeaders).toEqual({ 'X-Forwarded-Proto': 'value:with:colons' });
      expect(config.browser.cdpTimeout).toBe(9000);
    });

    it('preserves commas inside an environment header value', async () => {
      delete process.env.PLAYWRIGHT_MCP_CDP_TIMEOUT;
      process.env.PLAYWRIGHT_MCP_CDP_HEADERS = 'X-Forwarded-For: 203.0.113.1, 10.0.0.1';

      const config = await resolveCLIConfig({ cdpEndpoint: 'http://127.0.0.1:9222' });

      expect(config.browser.cdpHeaders).toEqual({ 'X-Forwarded-For': '203.0.113.1, 10.0.0.1' });
    });

    it('parses newline-separated environment headers', async () => {
      delete process.env.PLAYWRIGHT_MCP_CDP_TIMEOUT;
      process.env.PLAYWRIGHT_MCP_CDP_HEADERS = 'Authorization: Bearer abc\nX-Env: prod\n';

      const config = await resolveCLIConfig({ cdpEndpoint: 'http://127.0.0.1:9222' });

      expect(config.browser.cdpHeaders).toEqual({
        'Authorization': 'Bearer abc',
        'X-Env': 'prod',
      });
    });

    it('lets --cdp-header override the environment value', async () => {
      process.env.PLAYWRIGHT_MCP_CDP_HEADERS = 'X-Env: from-env';

      const config = await resolveCLIConfig({
        cdpEndpoint: 'http://127.0.0.1:9222',
        cdpHeader: ['X-Cli: from-cli'],
      });

      expect(config.browser.cdpHeaders).toEqual({ 'X-Cli': 'from-cli' });
    });
  });

  describe('resolveCLIConfig mobile', () => {
    const envKeys = [
      'PLAYWRIGHT_MCP_CDP_ENDPOINT',
      'PLAYWRIGHT_MCP_DEVICE',
      'PLAYWRIGHT_MCP_MOBILE',
    ];
    const saved: Record<string, string | undefined> = {};
    for (const key of envKeys)
      saved[key] = process.env[key];

    afterEach(() => {
      for (const key of envKeys) {
        if (saved[key] === undefined)
          delete process.env[key];
        else
          process.env[key] = saved[key];
      }
    });

    it('uses a Chromium mobile device by default', async () => {
      const config = await resolveCLIConfig({ mobile: true });

      expect(config.browser.contextOptions.isMobile).toBe(true);
      expect(config.browser.contextOptions.userAgent).toContain('Pixel 10');
    });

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
            if (effective === 'firefox' || provider !== 'local') {
              await expect(resolved).rejects.toThrow(/mobile/i);
            } else {
              const { browser } = await resolved;
              expect(browser.browserName).toBe(effective);
              expect(browser.contextOptions.isMobile).toBe(true);
              expect(browser.contextOptions.userAgent).toContain(effective === 'webkit' ? 'iPhone' : 'Pixel');
            }
          }), { numRuns: 35, examples: [['firefox', 'webkit', 'local'], ['chromium', undefined, 'remoteEndpoint']] });
    });

    it('uses a WebKit mobile device for WebKit', async () => {
      const config = await resolveCLIConfig({ mobile: true, browser: 'webkit' });

      expect(config.browser.contextOptions.isMobile).toBe(true);
      expect(config.browser.contextOptions.viewport).toEqual({ width: 402, height: 681 });
    });

    it('uses the config-file browser when selecting the mobile device', async () => {
      const configFile = await writeConfigFile({ browser: { browserName: 'webkit' } });

      const config = await resolveCLIConfig({ config: configFile, mobile: true });

      expect(config.browser.browserName).toBe('webkit');
      expect(config.browser.contextOptions.isMobile).toBe(true);
      expect(config.browser.contextOptions.userAgent).toContain('iPhone');
    });

    it('leaves the shared Playwright device descriptor untouched when CLI options override it', async () => {
      const { devices } = await import('playwright');
      const descriptor = structuredClone(devices['iPhone 15']);

      const config = await resolveCLIConfig({ device: 'iPhone 15', userAgent: 'custom-agent', viewportSize: '800,600' });

      expect(config.browser.contextOptions.userAgent).toBe('custom-agent');
      expect(config.browser.contextOptions.viewport).toEqual({ width: 800, height: 600 });
      expect(devices['iPhone 15']).toEqual(descriptor);
    });

    it('lets explicit CLI context options override the inferred mobile device', async () => {
      const config = await resolveCLIConfig({ mobile: true, viewportSize: '800,600' });

      expect(config.browser.contextOptions.isMobile).toBe(true);
      expect(config.browser.contextOptions.viewport).toEqual({ width: 800, height: 600 });
    });

    it('reads mobile emulation from the environment', async () => {
      process.env.PLAYWRIGHT_MCP_MOBILE = '1';

      const config = await resolveCLIConfig({});

      expect(config.browser.contextOptions.isMobile).toBe(true);
      expect(config.browser.contextOptions.userAgent).toContain('Pixel 10');
    });

    it('rejects mobile emulation with Firefox', async () => {
      await expect(resolveCLIConfig({ mobile: true, browser: 'firefox' }))
          .rejects.toThrow('--mobile is not supported with the Firefox browser.');
    });

    it('rejects mobile emulation with a config-file Firefox browser', async () => {
      const configFile = await writeConfigFile({ browser: { browserName: 'firefox' } });

      await expect(resolveCLIConfig({ config: configFile, mobile: true }))
          .rejects.toThrow('--mobile is not supported with the Firefox browser.');
    });

    it('rejects unknown device names', async () => {
      delete process.env.PLAYWRIGHT_MCP_DEVICE;
      await expect(resolveCLIConfig({ device: 'Unknown Phone' }))
          .rejects.toThrow('Unknown device "Unknown Phone"');
      await expect(resolveCLIConfig({ device: 'toString' }))
          .rejects.toThrow('Unknown device "toString"');
    });

    it.each(['Unknown Phone', 'toString'])('rejects an unknown environment device: %s', async device => {
      process.env.PLAYWRIGHT_MCP_DEVICE = device;
      await expect(resolveCLIConfig({}))
          .rejects.toThrow(`Unknown device "${device}"`);
    });

    it.each(['Unknown Phone', 'toString'])('lets a valid CLI device override an unknown environment device: %s', async device => {
      process.env.PLAYWRIGHT_MCP_DEVICE = device;
      const config = await resolveCLIConfig({ device: 'iPhone 15' });
      expect(config.browser.contextOptions).toMatchObject({
        screen: { width: 393, height: 852 }, isMobile: true, deviceScaleFactor: 3,
      });
    });

    it('rejects an unknown CLI device even with a valid environment device', async () => {
      process.env.PLAYWRIGHT_MCP_DEVICE = 'iPhone 15';
      await expect(resolveCLIConfig({ device: 'Unknown Phone' }))
          .rejects.toThrow('Unknown device "Unknown Phone"');
    });

    it('does not let an empty CLI device hide an unknown environment device', async () => {
      process.env.PLAYWRIGHT_MCP_DEVICE = 'Unknown Phone';
      await expect(resolveCLIConfig({ device: '' }))
          .rejects.toThrow('Unknown device "Unknown Phone"');
    });

    it('retains the mobile-device conflict after overriding an unknown environment device', async () => {
      process.env.PLAYWRIGHT_MCP_DEVICE = 'Unknown Phone';
      await expect(resolveCLIConfig({ device: 'iPhone 15', mobile: true }))
          .rejects.toThrow('Cannot use --mobile together with --device');
    });

    it('rejects mobile emulation with an explicit device', async () => {
      await expect(resolveCLIConfig({ mobile: true, device: 'iPhone 15' }))
          .rejects.toThrow('Cannot use --mobile together with --device');
    });

    it('rejects mobile emulation with an environment device', async () => {
      process.env.PLAYWRIGHT_MCP_DEVICE = 'iPhone 15';

      await expect(resolveCLIConfig({ mobile: true }))
          .rejects.toThrow('Cannot use --mobile together with --device');
    });

    it('rejects mobile emulation with a merged CDP endpoint', async () => {
      process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT = 'http://127.0.0.1:9222';

      await expect(resolveCLIConfig({ mobile: true }))
          .rejects.toThrow('Mobile emulation is not supported with cdpEndpoint.');
    });

    it('rejects mobile emulation with a config-file remote endpoint', async () => {
      const configFile = await writeConfigFile({ browser: { remoteEndpoint: 'ws://127.0.0.1:3000' } });

      await expect(resolveCLIConfig({ config: configFile, mobile: true }))
          .rejects.toThrow('Mobile emulation is not supported with remoteEndpoint.');
    });

    it('rejects mobile emulation with CDP launch', async () => {
      await expect(resolveCLIConfig({ mobile: true, cdpLaunchCommand: 'echo' }))
          .rejects.toThrow('Mobile emulation is not supported with --cdp-launch-command.');
    });

    it('rejects mobile emulation with extension mode', async () => {
      await expect(resolveCLIConfig({ mobile: true, extension: true }))
          .rejects.toThrow('Mobile emulation is not supported with --extension.');
    });
  });

  describe('outputFile', () => {
    it('should generate output file path with filename', async () => {
      const config = await resolveConfig({});
      const result = await outputFile(config, 'test.txt');

      expect(result).toContain('test.txt');
    });

    it('should use outputDir when specified', async () => {
      const config = await resolveConfig({
        outputDir: '/tmp/custom/output',
      });

      const result = await outputFile(config, 'test.txt');

      expect(result).toContain('/tmp/custom/output');
      expect(result).toContain('test.txt');
    });

    it('should sanitize file paths', async () => {
      const config = await resolveConfig({});

      const result = await outputFile(config, 'test/../../../etc/passwd');

      // Should sanitize to prevent directory traversal
      expect(result).not.toContain('../');
    });

    it('rejects non-portable Windows reserved names on every platform', async () => {
      const outputDir = path.join(os.tmpdir(), `mcp-invalid-output-${Date.now()}-${Math.random()}`);
      const config = await resolveConfig({ outputDir });

      await expect(outputFile(config, 'NUL.png')).rejects.toThrow('portable, non-reserved');
      await expect(outputFile(config, 'report.')).rejects.toThrow('portable, non-reserved');
      await expect(outputFile(config, 'report.json ')).rejects.toThrow('portable, non-reserved');
      await expect(outputFile(config, '   ')).rejects.toThrow('portable, non-reserved');
      expect(fs.existsSync(outputDir)).toBe(false);
    });

    it('atomically refuses to reserve an existing explicit filename', async () => {
      const outputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcp-output-collision-'));
      try {
        const config = await resolveConfig({ outputDir });
        const existing = path.join(outputDir, 'report.json');
        await fs.promises.writeFile(existing, 'keep me');

        await expect(outputFile(config, 'report.json', true)).rejects.toThrow('Output file already exists');
        expect(await fs.promises.readFile(existing, 'utf-8')).toBe('keep me');
      } finally {
        await fs.promises.rm(outputDir, { recursive: true, force: true });
      }
    });

    it('allows only one concurrent reservation for an explicit filename', async () => {
      const outputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcp-output-race-'));
      try {
        const config = await resolveConfig({ outputDir });
        const results = await Promise.allSettled([
          outputFile(config, 'report.json', true),
          outputFile(config, 'report.json', true),
        ]);

        expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(results).toEqual(expect.arrayContaining([
          expect.objectContaining({
            status: 'rejected',
            reason: expect.objectContaining({ message: expect.stringContaining('Output file already exists') }),
          }),
        ]));
      } finally {
        await fs.promises.rm(outputDir, { recursive: true, force: true });
      }
    });

    it('keeps every artifact of one server in one fallback directory', async () => {
      // The timestamped fallback used to be recomputed per call, scattering
      // one audit's screenshots, reports, traces and session logs across a
      // different temp directory per millisecond tick.
      const config = await resolveConfig({});

      const first = await outputFile(config, 'screenshot.png');
      // Cross a millisecond tick so a recomputed timestamp would differ.
      await new Promise(resolve => setTimeout(resolve, 5));
      const second = await outputFile(config, 'report.json');

      expect(path.dirname(second)).toBe(path.dirname(first));
    });

    it('keeps one fallback directory across a config serialization boundary', async () => {
      // The VS Code integration JSON-serializes the config into a spawned
      // provider process (src/vscode/host.ts); the round-trip mints a new
      // object the WeakMap memo has never seen. Materializing the resolved
      // fallback into the serialized copy keeps the child's artifacts in the
      // parent's directory instead of a second temp root.
      const config = await resolveConfig({});
      const parentFile = await outputFile(config, 'parent.txt');

      const childConfig = JSON.parse(JSON.stringify({ ...config, outputDir: resolveOutputDir(config) }));
      await new Promise(resolve => setTimeout(resolve, 5));
      const childFile = await outputFile(childConfig, 'child.txt');

      expect(path.dirname(childFile)).toBe(path.dirname(parentFile));
    });

    it('gives two server configurations distinct fallback directories', async () => {
      // Two servers in one process must not interleave artifacts: the
      // fallback is memoized per resolved config, not process-wide.
      const first = await outputFile(await resolveConfig({}), 'file.txt');
      await new Promise(resolve => setTimeout(resolve, 5));
      const second = await outputFile(await resolveConfig({}), 'file.txt');

      expect(path.dirname(first)).not.toBe(path.dirname(second));
    });

    it('rejects a blank outputDir at resolution instead of redirecting artifacts to a temp directory', async () => {
      // An explicitly-empty outputDir must not be coerced into the omitted
      // default: the user configured a destination, and "" silently falling
      // back to the temp root would strand the artifacts they asked to keep.
      // Rejected at startup — honoring "" would only fail on mkdir('') at
      // the first artifact write, deep into a run.
      await expect(resolveConfig({ outputDir: '' })).rejects.toThrow('outputDir must not be blank');
      await expect(resolveConfig({ outputDir: '   ' })).rejects.toThrow('outputDir must not be blank');
      await expect(resolveCLIConfig({ outputDir: '' })).rejects.toThrow('outputDir must not be blank');
    });

    it('keeps the temp-directory fallback when outputDir is omitted', async () => {
      const config = await resolveConfig({});
      expect(config.outputDir).toBeUndefined();
      const result = await outputFile(config, 'artifact.txt');
      expect(path.dirname(result)).toContain('playwright-mcp-output');
    });

    it('recreates an output directory removed after an earlier artifact', async () => {
      const outputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcp-output-recreate-'));
      try {
        const config = await resolveConfig({ outputDir });
        await outputFile(config, 'first.txt');
        await fs.promises.rm(outputDir, { recursive: true });
        expect(fs.existsSync(outputDir)).toBe(false);

        const recreated = await outputFile(config, 'second.txt');
        expect(recreated).toBe(path.join(outputDir, 'second.txt'));
        expect(fs.existsSync(outputDir)).toBe(true);
      } finally {
        await fs.promises.rm(outputDir, { recursive: true, force: true });
      }
    });
  });
});
