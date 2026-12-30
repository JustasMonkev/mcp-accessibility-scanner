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

import coreBundle from 'playwright-core/lib/coreBundle';

type OriginPolicy = { allowedOrigins?: string[], blockedOrigins?: string[] };
type Side = 'allow' | 'block';

const defaultPorts: Record<string, string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
const matchesUrlGlob = (url: string, origin: string) => coreBundle.iso.urlMatches(undefined, url, `*://${origin}/**`);
const trimTerminalDots = (host: string, side: Side) => side === 'allow' ? host.replace(/(?<!\.)\.$/, '') : host.replace(/\.+$/, '');

function hostVariants(host: string, side: Side, requireNonWildcard = false): string[] {
  const trimmed = trimTerminalDots(host, side);
  const valid = requireNonWildcard ? /[^*.]/.test(trimmed) : !!trimmed;
  return valid && trimmed !== host ? [host, trimmed] : [host];
}

function matches(url: string, parsed: URL | null, origins: readonly string[], side: Side): boolean {
  if (!parsed?.hostname)
    return origins.some(origin => matchesUrlGlob(url, origin));
  const hosts = hostVariants(parsed.hostname, side);
  const effectivePort = parsed.port || defaultPorts[parsed.protocol];
  return origins.some(origin => {
    if (/^[a-zA-Z0-9._-]+$/.test(origin) && !origin.endsWith('.'))
      return (side === 'block' || !parsed.port) && hosts.includes(origin);
    const portMatch = /:(\d+|\*)$/.exec(origin);
    const host = portMatch ? origin.slice(0, portMatch.index) : origin;
    if (host.replace(/\[[^\]]*\]/g, '').includes(':'))
      return matchesUrlGlob(url, origin);
    const portMatches = portMatch ? portMatch[1] === '*' || String(Number(portMatch[1])) === effectivePort : side === 'block' || !parsed.port;
    return portMatches && hostVariants(host, side, true).some(pattern => hosts.some(candidateHost => matchesUrlGlob(`http://${candidateHost}/`, pattern)));
  });
}

export function isUrlAllowedByOriginPolicy(policy: OriginPolicy | undefined, url: string): boolean {
  if (!policy?.blockedOrigins?.length && !policy?.allowedOrigins?.length)
    return true;
  const parsed = URL.parse(url);
  if (policy.blockedOrigins?.length && matches(url, parsed, policy.blockedOrigins, 'block'))
    return false;
  return !policy.allowedOrigins?.length || matches(url, parsed, policy.allowedOrigins, 'allow');
}
