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

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { isUrlAllowedByOriginPolicy } from '@/utils/url/originPolicy';
type OriginPolicy = Parameters<typeof isUrlAllowedByOriginPolicy>[0];

describe('isUrlAllowedByOriginPolicy', () => {
  it.each<[string, OriginPolicy | undefined, [string, boolean][]]>([
    ['portless blocklist blocks every port/scheme/trailing-dot and leaves lookalikes', { blockedOrigins: ['evil.com'] }, [
      ['http://evil.com/', false], ['https://evil.com/path?q=1', false], ['http://evil.com:8080/', false],
      ['https://evil.com:8443/x', false], ['http://evil.com./', false], ['http://evil.com../', false],
      ['http://evil.com.:8080/', false], ['http://evil.com...:8080/', false], ['ws://evil.com:9000/socket', false],
      ['wss://evil.com./socket', false], ['blob:http://evil.com/uuid', false], ['http://user:pass@evil.com:8080/', false],
      ['http://notevil.com/', true], ['http://evil.com.example/', true], ['http://sub.evil.com/', true],
      ['http://example.com/?next=http://evil.com/', true], ['not a url', true],
    ]],
    ['port-scoped blocklist blocks only that port', { blockedOrigins: ['evil.com:8080'] }, [
      ['http://evil.com:8080/', false], ['http://evil.com.:8080/', false], ['http://evil.com/', true], ['http://evil.com:9090/', true],
    ]],
    ['trailing-dot blocklist (with and without port)', { blockedOrigins: ['evil.com.'] }, [
      ['http://evil.com./', false], ['http://evil.com/', false], ['http://evil.com.:8080/', false], ['http://evil.com:8080/', false],
    ]],
    ['trailing-dot port-scoped blocklist', { blockedOrigins: ['evil.com.:8080'] }, [
      ['http://evil.com:8080/', false], ['http://evil.com.:8080/', false], ['http://evil.com:9090/', true],
    ]],
    ['wildcard blocklist covers trailing-dot and nondefault ports', { blockedOrigins: ['*.evil.com'] }, [
      ['http://sub.evil.com./', false], ['http://sub.evil.com:3000/', false],
    ]],
    ['blocklist wins over allowlist regardless of dots or ports', { allowedOrigins: ['evil.com:8080'], blockedOrigins: ['evil.com.'] }, [
      ['http://evil.com.:8080/', false], ['http://evil.com:8080/', false],
    ]],
    ['blocklist wins over wildcard/port allowlist', { allowedOrigins: ['*.example', 'tracker.example:8080'], blockedOrigins: ['tracker.example'] }, [
      ['https://app.example/', true], ['http://tracker.example:8080/', false], ['http://tracker.example./', false],
    ]],
    ['multi-dot blocklist wins over allowlist', { allowedOrigins: ['evil.com'], blockedOrigins: ['evil.com..'] }, [['http://evil.com/', false]]],
    ['allowlist exact-port, trailing-dot, credentials and unparsable URLs', { allowedOrigins: ['example.com', 'localhost:3000'] }, [
      ['https://example.com/', true], ['https://example.com:443/', true], ['https://example.com./', true],
      ['https://example.com../', false], ['http://example.com:443/', false], ['https://example.com:8443/', false],
      ['http://localhost:3000/', true], ['http://localhost.:3000/', true], ['http://localhost:3001/', false],
      ['http://example.com@evil.com/', false], ['https://evil.com/', false], ['not a url', false],
    ]],
    ['trailing-dot and multi-dot allowlist normalization', { allowedOrigins: ['example.com.'] }, [
      ['https://example.com/', true], ['https://example.com:8443/', false],
    ]],
    ['trailing-dot allowlist with port', { allowedOrigins: ['example.com.:8443'] }, [['https://example.com:8443/', true]]],
    ['multi-dot allowlist entries rejected', { allowedOrigins: ['example.com..', 'example.com..:8443'] }, [
      ['https://example.com/', false], ['https://example.com:8443/', false],
    ]],
    ['dotted wildcard blocklist matches literal dotted hostname on any port', { blockedOrigins: ['*.'] }, [
      ['http://foo./', false], ['http://foo.:8080/', false], ['http://a.b.:9000/', false], ['http://foo/', true], ['http://foo:8080/', true],
    ]],
    ['dotted wildcard allowlist matches only literal dotted hostname on default port', { allowedOrigins: ['*.'] }, [
      ['http://foo./', true], ['https://example.com/', false], ['http://foo/', false], ['http://foo.:8080/', false],
    ]],
    ['host wildcards apply separately to host and configured port', { allowedOrigins: ['*.example.com:8443'] }, [
      ['https://a.example.com:8443/', true], ['https://a.example.com/', false],
    ]],
    ['host wildcard blocklist with/without port', { blockedOrigins: ['example.c*:8443'] }, [
      ['https://example.com:8443/', false], ['https://example.com/', true],
    ]],
    ['any-port allowlist and IPv6 literals', { allowedOrigins: ['example.com:*', '[::1]:8080'] }, [
      ['http://example.com:8080/', true], ['https://example.com/', true], ['http://sub.example.com/', false], ['http://[::1]:8080/', true],
    ]],
    ['any-port blocklist and IPv6 literals', { blockedOrigins: ['example.com:*', '*.example.org:*', '[::1]:*'] }, [
      ['http://example.com:8080/', false], ['https://example.com/', false], ['wss://example.com/socket', false], ['http://example.com./', false],
      ['https://a.example.org/', false], ['https://example.org/', true], ['http://[::1]/', false], ['http://[::1]:8080/', false],
    ]],
    ['undefined policy allows all', undefined, [['http://evil.com/', true]]],
    ['empty policy allows all', {}, [['http://evil.com:8080/', true]]],
  ])('%s', (_name, policy, cases) => {
    for (const [url, allowed] of cases)
      expect(isUrlAllowedByOriginPolicy(policy, url), url).toBe(allowed);
  });

  it('compares the policy port to the effective port, independently of URL serialization', () => {
    const protocol = fc.constantFrom('http', 'https', 'ws', 'wss');
    fc.assert(fc.property(protocol, fc.nat(999), fc.integer({ min: 1024, max: 65535 }),
        fc.boolean(), fc.boolean(), fc.constantFrom('', '0', '00'), (scheme, label, alternate, terminalDot, useDefault, padding) => {
          const defaultPort = ['http', 'ws'].includes(scheme) ? 80 : 443;
          const port = useDefault ? defaultPort : alternate;
          const host = `site-${label}.example`;
          const url = new URL(`${scheme}://${host}${terminalDot ? '.' : ''}:${port}/path`).href;
          const entry = `${host}:${padding}${port}`;
          expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [entry] }, url)).toBe(true);
          expect(isUrlAllowedByOriginPolicy({ blockedOrigins: [entry] }, url)).toBe(false);
          expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [`${host}:${padding}${useDefault ? alternate : defaultPort}`] }, url)).toBe(false);
          expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [`${host}:${padding}${defaultPort === 80 ? 443 : 80}`] }, url)).toBe(false);
          expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [host] }, url)).toBe(useDefault);
          expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [entry], blockedOrigins: [host] }, url)).toBe(false);
          expect(isUrlAllowedByOriginPolicy({ blockedOrigins: [`${host}:${padding}${useDefault ? alternate : defaultPort}`] }, url)).toBe(true);
        }), { examples: [['https', 0, 8443, false, true, '00'], ['ws', 1, 8080, true, false, '0'], ['http', 2, 8443, false, true, '']] });
  });

  it.each([
    ['Example.COM', 'https://example.com/'],
    ['Example.COM.', 'https://example.com/'],
    ['Example.COM:8443', 'https://example.com:8443/'],
    ['*.Example.COM', 'https://a.example.com/'],
    ['Example.COM:84*', 'https://example.com:8443/'],
    ['[2001:DB8::1]', 'http://[2001:db8::1]/'],
    ['*.MÜNCHEN.example', 'https://a.münchen.example/'],
    ['MÜNCHEN.example:8443', 'https://münchen.example:8443/'],
    ['１２３.example', 'https://123.example/'],
    ['ａ＊ｂ.example', 'https://a*b.example/'],
    ['mün＊.example', 'https://mün*.example/'],
    ['x\\｛.example', 'https://x{.example/'],
    ['{münchen,köln}.example', 'https://köln.example/'],
    ['{münchen.foo,bar}cdn.example', 'https://barcdn.example/'],
    ['mün*.example', 'https://münchen.example/'],
    ['m{ü,u}n{ch,}en.example', 'https://münchen.example/'],
    ['MÜN*.example:84*', 'https://münchen.example:8443/'],
    ['mu\u0308nchen.example.', 'https://münchen.example/'],
    ['{münchen,xn--*}.example', 'https://köln.example/'],
    ['ﺏ.example', 'https://ب.example/'],
    ['ΟΔΟΣ-Α.example', 'https://οδοσ-α.example/'],
    ['Example\\.COM', 'https://example.com/'],
    ['Example.COM:8443/Admin', 'https://example.com:8443/Admin/users'],
  ] as const)('entry %s matches %s in both lists whatever its spelling', (entry, url) => {
    expect(isUrlAllowedByOriginPolicy({ blockedOrigins: [entry] }, url)).toBe(false);
    expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [entry] }, url)).toBe(true);
  });

  it('does not read a compatibility character as a wildcard', () => {
    expect(isUrlAllowedByOriginPolicy({ blockedOrigins: ['ａ＊ｂ.example'] }, 'https://axb.example/')).toBe(true);
  });

  it('does not let a pattern without Unicode letters see the Unicode form of a host', () => {
    expect(isUrlAllowedByOriginPolicy({ allowedOrigins: ['m*.example'] }, 'https://münchen.example/')).toBe(false);
  });

  it.each(['abcd?ü.example', 'abcd。x?ü.example', 'abcd／ü.example', 'abcd\\\\ü.example'])('matches no other host for the invalid entry %s', entry => {
    for (const host of ['ab', 'abcd', 'abcdü'])
      expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [entry] }, `https://${host}.example/`), host).toBe(false);
  });

  it('blocks a host that is added to the list after the first check', () => {
    const blockedOrigins = ['other.example'];
    expect(isUrlAllowedByOriginPolicy({ blockedOrigins }, 'https://example.com/')).toBe(true);
    blockedOrigins.push('example.com');
    expect(isUrlAllowedByOriginPolicy({ blockedOrigins }, 'https://example.com/')).toBe(false);
  });

  it('keeps the path of an entry case-sensitive', () => {
    expect(isUrlAllowedByOriginPolicy({ blockedOrigins: ['example.com:8443/Admin'] }, 'https://example.com:8443/admin/users')).toBe(true);
  });

  it.each([
    ['example.c*', 'https://example.com:8443/'],
    ['example.*', 'http://example.com:8080/'],
    ['example.com*', 'http://example.com:8080/'],
    ['*.example.com', 'https://a.example.com:8443/'],
  ] as const)('portless allowlist host pattern %s cannot absorb the port of %s', (entry, url) => {
    expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [entry] }, url)).toBe(false);
    expect(isUrlAllowedByOriginPolicy({ allowedOrigins: [entry] }, url.replace(/:\d+\//, '/'))).toBe(true);
    expect(isUrlAllowedByOriginPolicy({ blockedOrigins: [entry] }, url)).toBe(false);
  });
});
