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

import { isToolBlocked } from './mcp/toolPolicy.js';
import type { ToolPolicy } from './mcp/toolPolicy.js';
import common from './tools/session/common.js';
import console from './tools/page/console.js';
import dialogs from './tools/page/dialogs.js';
import evaluate from './tools/page/evaluate.js';
import files from './tools/page/files.js';
import form from './tools/page/form.js';
import install from './tools/session/install.js';
import keyboard from './tools/page/keyboard.js';
import mouse from './tools/page/mouse.js';
import navigate from './tools/session/navigate.js';
import network from './tools/page/network.js';
import pdf from './tools/page/pdf.js';
import recorder from './tools/session/recorder.js';
import session from './tools/session/session.js';
import snapshot from './tools/page/snapshot.js';
import tabs from './tools/session/tabs.js';
import screenshot from './tools/page/screenshot.js';
import wait from './tools/page/wait.js';
import verify from './tools/page/verify.js';
import auditSite from './tools/audits/auditSite.js';
import { getScanFindings } from './tools/audits/scanFindings.js';
import scanPageMatrix from './tools/audits/scanPageMatrix.js';
import auditKeyboard from './tools/audits/auditKeyboard.js';
import auditScreenReader from './tools/audits/auditScreenReader.js';
import auditTextSpacing from './tools/audits/auditTextSpacing.js';
import auditKeyboardOperation from './tools/audits/interaction/auditKeyboardOperation.js';
import auditFormValidation from './tools/audits/interaction/auditFormValidation.js';

import type { FullConfig } from './config.js';

/** @public */
export const allTools = [
  ...common,
  ...console,
  ...dialogs,
  ...evaluate,
  ...files,
  ...form,
  ...install,
  ...keyboard,
  ...navigate,
  ...network,
  ...mouse,
  ...pdf,
  ...recorder,
  ...screenshot,
  ...session,
  ...snapshot,
  ...tabs,
  ...wait,
  ...verify,
  ...auditSite,
  getScanFindings,
  ...scanPageMatrix,
  ...auditKeyboard,
  ...auditScreenReader,
  ...auditTextSpacing,
  ...auditKeyboardOperation,
  ...auditFormValidation,
];

export type RegisteredTool = (typeof allTools)[number];

type ToolName = RegisteredTool['schema']['name'];
const knownNames = new Set<string>([...allTools.map(tool => tool.schema.name), 'browser_connect']);

export function validateToolPolicy(config: ToolPolicy): void {
  for (const option of ['allowedTools', 'blockedTools'] as const) {
    const names = config[option];
    if (names === undefined)
      continue;
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.trim()))
      throw new Error(`${option} must be an array of non-blank exact tool names. Use [] to clear the list.`);
    for (const name of names) {
      if (knownNames.has(name))
        continue;
      throw new Error(name.startsWith('webmcp_')
        ? `Unknown tool in ${option}: ${name}. Page-registered WebMCP tool names are generated for each server run and registration, so they cannot be configured ahead of time.`
        : `Unknown tool in ${option}: ${name}`);
    }
  }
}

export function filteredTools(config: FullConfig) {
  validateToolPolicy(config);
  return allTools.filter(tool => !isToolBlocked(config, tool.schema.name) && (
    tool.capability.startsWith('core')
    || config.capabilities?.includes(tool.capability)
    || config.allowedTools?.includes(tool.schema.name)
    || (tool.capability === 'install' && config.capabilities?.includes('core-install'))));
}

const auditGuidance: [tool: ToolName, purpose: string][] = [
  ['scan_page', 'to scan the current page for WCAG violations'],
  ['audit_site', 'to crawl and scan multiple pages of a site'],
  ['scan_page_matrix', 'to compare the current page across viewport, color-scheme, reduced-motion and zoom variants'],
  ['audit_keyboard', 'to check keyboard navigation, focus visibility, skip links and possible focus traps'],
  ['audit_screen_reader', 'to check browser accessibility-tree names and visual order versus Playwright ARIA snapshot order'],
  ['audit_text_spacing', 'to check that text survives the WCAG 1.4.12 text spacing overrides without being clipped or overlapping'],
  ['audit_keyboard_operation', 'to exercise caller-defined keyboard steps and check their outcomes'],
  ['audit_form_validation', 'to check caller-defined form errors and DOM/live-region feedback after validation'],
];

const interactionTools: [label: string, tool: ToolName][] = [
  ['click', 'browser_click'],
  ['type', 'browser_type'],
  ['snapshot', 'browser_snapshot'],
  ['screenshot', 'browser_take_screenshot'],
  ['tabs', 'browser_tabs'],
];

const listFormat = new Intl.ListFormat('en');

export function serverInstructions(policy: ToolPolicy): string {
  const usable = (name: string) => !isToolBlocked(policy, name);
  const canNavigate = usable('browser_navigate');
  const audits = auditGuidance.flatMap(([tool, purpose]) => usable(tool) ? [`\`${tool}\` ${purpose}`] : []);
  const interaction = interactionTools.flatMap(([label, tool]) => usable(tool) ? [label] : []);
  const parts = ['This server runs automated web accessibility audits (axe-core / WCAG) and drives a real browser via Playwright.'];
  if (canNavigate)
    parts.push('Use `browser_navigate` to load a page first.');
  if (audits.length) {
    parts.push(`${canNavigate ? 'Then use' : 'Use'} ${listFormat.format(audits)}.`);
    parts.push('Results are returned as markdown with axe-core rule ids, impact levels, failure summaries and remediation links.');
  }
  if (usable('scan_page') && usable('get_scan_findings'))
    parts.push('For all nodes from one observation, set retainFindings on `scan_page` and page through `get_scan_findings`.');
  if (interaction.length)
    parts.push(`Regular browser interaction tools (${interaction.join(', ')}) are also available for navigating to the state you want to audit.`);
  if (usable('browser_session_open')) {
    parts.push('To work with several separate browsers at once, `browser_session_open` returns a browserSessionId that the non-session browser tools accept as an optional argument; omit it to use the default session'
      + (usable('browser_session_close') ? ', and close extra sessions with `browser_session_close` when done.' : '.'));
    parts.push('Modes that share one live browser context (non-isolated CDP attach, extension) reject browser_session_open instead of handing out a session that is not separate.');
  }
  return parts.join(' ');
}
