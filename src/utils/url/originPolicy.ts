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

import { domainToUnicode } from 'node:url';
import coreBundle from 'playwright-core/lib/coreBundle';

type OriginPolicy = { allowedOrigins?: string[], blockedOrigins?: string[] };
type Side = 'allow' | 'block';

const defaultPorts: Record<string, string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
const matchesUrlGlob = (url: string, origin: string) => coreBundle.iso.urlMatches(undefined, url, `*://${origin}/**`);
const trimTerminalDots = (host: string, side: Side) => side === 'allow' ? host.replace(/(?<!\.)\.$/, '') : host.replace(/\.+$/, '');

// Spells a character as domainToUnicode spells it inside a host. A "*" or "{" that comes out of this is no wildcard.
function foldCharacter(character: string): string {
  // A right-to-left letter is refused between Latin letters, so it is tried between Hebrew ones.
  const host = domainToUnicode(`a${character}a.x`) || domainToUnicode(`\u05d0${character}\u05d0.x`);
  const folded = /^([a\u05d0])(.*)\1\.x$/u.exec(host)?.[2] ?? character;
  return folded.replace(/[\\*{},]/g, '\\$&');
}

function normalizeEntry(entry: string): string {
  return entry.replace(/^[^/]*/, host => host
      .replace(/(\\[ -~])|\\?([^ -~])/gu, (_match, escaped: string | undefined, character: string) => escaped ?? foldCharacter(character))
      .replace(/[A-Z]+/g, letters => letters.toLowerCase()).normalize('NFC'));
}

function hostVariants(host: string, side: Side, requireNonWildcard = false): string[] {
  const trimmed = trimTerminalDots(host, side);
  const valid = requireNonWildcard ? /[^*.]/.test(trimmed) : !!trimmed;
  return valid && trimmed !== host ? [host, trimmed] : [host];
}

function matches(url: string, parsed: URL | null, origins: readonly string[], side: Side): boolean {
  if (!parsed?.hostname)
    return origins.some(origin => matchesUrlGlob(url, origin));
  const asciiHosts = hostVariants(parsed.hostname, side);
  // Punycode hides the letters that a pattern can name, so an entry with Unicode letters also sees the host in Unicode.
  const unicodeHost = domainToUnicode(parsed.hostname);
  const unicodeUrl = `${parsed.protocol}//${unicodeHost}${parsed.port && `:${parsed.port}`}${parsed.pathname}${parsed.search}`;
  const effectivePort = parsed.port || defaultPorts[parsed.protocol];
  return origins.some(origin => {
    if (/^[a-zA-Z0-9._-]+$/.test(origin) && !origin.endsWith('.'))
      return (side === 'block' || !parsed.port) && asciiHosts.includes(origin);
    const portMatch = /:(\d+|\*)$/.exec(origin);
    const host = portMatch ? origin.slice(0, portMatch.index) : origin;
    const isUnicode = /[^ -~]/.test(host);
    if (host.replace(/\[[^\]]*\]/g, '').includes(':'))
      return matchesUrlGlob(url, origin) || isUnicode && matchesUrlGlob(unicodeUrl, origin);
    const hosts = isUnicode ? [...asciiHosts, ...hostVariants(unicodeHost, side)] : asciiHosts;
    const portMatches = portMatch ? portMatch[1] === '*' || String(Number(portMatch[1])) === effectivePort : side === 'block' || !parsed.port;
    return portMatches && hostVariants(host, side, true).some(pattern => hosts.some(candidateHost => matchesUrlGlob(`http://${candidateHost}/`, pattern)));
  });
}

export function isUrlAllowedByOriginPolicy(policy: OriginPolicy | undefined, url: string): boolean {
  if (!policy?.blockedOrigins?.length && !policy?.allowedOrigins?.length)
    return true;
  const parsed = URL.parse(url);
  if (policy.blockedOrigins?.length && matches(url, parsed, policy.blockedOrigins.map(normalizeEntry), 'block'))
    return false;
  return !policy.allowedOrigins?.length || matches(url, parsed, policy.allowedOrigins.map(normalizeEntry), 'allow');
}
