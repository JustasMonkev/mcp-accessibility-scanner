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

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/client';
import { SKILLS_EXTENSION_ID } from '@modelcontextprotocol/server/ext/skills';

import { createServer } from '../src/mcp/server.js';
import { InProcessTransport } from '../src/mcp/inProcessTransport.js';
import { allTools } from '../src/tools.js';
import { loadBundledSkills } from '../src/skills.js';

import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';

const repoRoot = path.join(import.meta.dirname, '..');
const bundledSkillsRoot = path.join(repoRoot, 'skills');
const skillUri = 'skill://accessibility-audit/SKILL.md';
const anyResult = z.looseObject({});

function stripFencedCodeBlocks(markdown: string): string {
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLength = 0;
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceChar === null) {
      if (match) {
        const marker = match[1];
        const info = match[2];
        if (marker[0] !== '`' || !info.includes('`')) {
          fenceChar = marker[0];
          fenceLength = marker.length;
          continue;
        }
      }
      kept.push(line);
      continue;
    }
    if (match?.[1][0] === fenceChar && match[1].length >= fenceLength && match[2].trim() === '') {
      fenceChar = null;
      fenceLength = 0;
    }
  }
  return kept.join('\n');
}

function createBackend() {
  return {
    listTools: vi.fn(async () => [{ name: 'scan_page', inputSchema: { type: 'object' as const } }]),
    callTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
  };
}

async function connectClient(skills?: SkillsExtension) {
  const backend = createBackend();
  const server = createServer('Test', '1.0.0', backend, false, { skills });
  const client = new Client({ name: 'skills-test', version: '1' });
  await client.connect(new InProcessTransport(server));
  return { client, backend };
}

describe('bundled skills', () => {
  it('ships every skill folder as a valid catalog entry', async () => {
    const catalog = await loadBundledSkills();
    const folders = fs.readdirSync(bundledSkillsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
    expect(catalog.entries.map(skill => skill.uri).sort()).toEqual(folders.map(name => `skill://${name}/SKILL.md`).sort());
    for (const skill of catalog.entries)
      expect(skill.uri).toBe(`skill://${skill.frontmatter.name}/SKILL.md`);
  });

  it('publishes every file a skill links to', async () => {
    const catalog = await loadBundledSkills();
    for (const skill of catalog.entries) {
      expect(Array.isArray(skill.resources)).toBe(true);
      const published = new Set((skill.resources as { uri: string }[]).map(resource => resource.uri));
      const skillDir = path.join(bundledSkillsRoot, String(skill.frontmatter.name));
      const markdownFiles = fs.readdirSync(skillDir, { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.md'));
      for (const relativeFile of markdownFiles) {
        const posixPath = relativeFile.split(path.sep).join('/');
        const baseUri = new URL(posixPath, skill.uri).href;
        const markdown = stripFencedCodeBlocks(fs.readFileSync(path.join(skillDir, relativeFile), 'utf8'));
        for (const [, target] of markdown.matchAll(/\]\(([^)#]+)\)/g)) {
          if (/^[a-z]+:/i.test(target))
            continue;
          expect(published, `${baseUri} links to ${target}`).toContain(new URL(target, baseUri).href);
        }
      }
    }
  });

  it('ships valid, self-contained worked-example evidence matching the checked-in demo fixture', () => {
    const exampleDir = path.join(bundledSkillsRoot, 'accessibility-audit', 'references', 'worked-example');
    const demoFixture = fs.readFileSync(path.join(exampleDir, 'accessibility-demo.html'), 'utf8');
    const docsFixture = fs.readFileSync(path.join(repoRoot, 'docs', 'assets', 'accessibility-demo.html'), 'utf8');
    expect(demoFixture).toBe(docsFixture);

    const pngHeader = fs.readFileSync(path.join(exampleDir, 'scan-page-annotated.png')).subarray(0, 8);
    expect([...pngHeader]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const jsonFiles = ['audit-site.json', 'audit-keyboard.json', 'audit-screen-reader.json', 'audit-text-spacing.json'];
    for (const file of jsonFiles) {
      const raw = fs.readFileSync(path.join(exampleDir, file), 'utf8');
      expect(raw, `${file} must not embed local home paths`).not.toMatch(/\/Users\/|\/home\/|C:\\Users\\/i);
      expect(() => JSON.parse(raw)).not.toThrow();
    }

    const siteReport = JSON.parse(fs.readFileSync(path.join(exampleDir, 'audit-site.json'), 'utf8')) as {
      version: string;
      summary: { violations: { id: string }[]; incomplete: { id: string }[] };
    };
    expect(siteReport.version).toBe('v2');
    expect(siteReport.summary.violations.map(v => v.id).sort()).toEqual(['button-name', 'color-contrast', 'image-alt', 'label']);
    expect(siteReport.summary.incomplete.map(i => i.id)).toEqual(['color-contrast']);

    const keyboardReport = JSON.parse(fs.readFileSync(path.join(exampleDir, 'audit-keyboard.json'), 'utf8')) as {
      version: string;
      skipLink: { found: boolean };
      focusVisibilityIssues: unknown[];
      screenshots: string[];
    };
    expect(keyboardReport.version).toBe('v1');
    expect(keyboardReport.skipLink.found).toBe(false);
    expect(keyboardReport.focusVisibilityIssues.length).toBeGreaterThan(0);
    expect(keyboardReport.screenshots).toEqual([]);

    const srReport = JSON.parse(fs.readFileSync(path.join(exampleDir, 'audit-screen-reader.json'), 'utf8')) as {
      version: string;
      totalFindings: number;
    };
    expect(srReport.version).toBe('v1');
    expect(srReport.totalFindings).toBe(2);

    const tsReport = JSON.parse(fs.readFileSync(path.join(exampleDir, 'audit-text-spacing.json'), 'utf8')) as {
      version: string;
      totalFindings: number;
    };
    expect(tsReport.version).toBe('v1');
    expect(tsReport.totalFindings).toBe(0);
  });

  it('keeps the CLI site recipe scoped as an automated WCAG 2.2 A+AA scan', () => {
    const cliSkill = fs.readFileSync(path.join(repoRoot, 'SKILL.md'), 'utf8');
    expect(cliSkill).not.toMatch(/###\s+Full WCAG 2\.2 AA audit of a site/i);
    expect(cliSkill).toMatch(/###\s+Automated WCAG 2\.2 AA site scan/);
    expect(cliSkill).toContain('"violationsTag":["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22a","wcag22aa"]');
    expect(cliSkill).toMatch(/only one input to a full accessibility review/i);
  });

  it('names only tools the server defines', async () => {
    const toolNames = new Set(allTools.map(tool => tool.schema.name));
    const files = fs.readdirSync(bundledSkillsRoot, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.md'));
    for (const file of files) {
      const text = fs.readFileSync(path.join(bundledSkillsRoot, file), 'utf8');
      for (const [, name] of text.matchAll(/`((?:browser|scan|audit|get)_[a-z_]+)`/g))
        expect(toolNames, `${file} mentions ${name}`).toContain(name);
    }
  });
});

describe('skills over MCP', () => {
  it('declares the skills extension next to tools and serves skills/list, skills/get and resources/read', async () => {
    const { client, backend } = await connectClient(await loadBundledSkills());
    try {
      const capabilities = client.getServerCapabilities();
      expect(capabilities?.tools).toEqual({ listChanged: true });
      expect(capabilities?.resources).toBeDefined();
      expect(capabilities?.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();

      const listed = await client.request({ method: 'skills/list', params: {} }, anyResult) as { skills: { uri: string, frontmatter: { name: string } }[] };
      expect(listed.skills).toEqual(expect.arrayContaining([expect.objectContaining({ uri: skillUri, frontmatter: expect.objectContaining({ name: 'accessibility-audit' }) })]));

      const got = await client.request({ method: 'skills/get', params: { uri: skillUri } }, anyResult) as { skill: { uri: string } };
      expect(got.skill.uri).toBe(skillUri);

      const read = await client.readResource({ uri: skillUri });
      expect(read.contents[0]).toMatchObject({ uri: skillUri, mimeType: 'text/markdown' });
      const skillText = (read.contents[0] as { text: string }).text;
      expect(skillText).toBe(fs.readFileSync(path.join(bundledSkillsRoot, 'accessibility-audit', 'SKILL.md'), 'utf8'));
      expect(skillText).toContain('possible focus traps (repeated focus cycles)');
      expect(skillText).toContain('browser accessibility-tree names');
      expect(skillText).toContain('DOM and live-region signals');
      expect(skillText).toContain('manual verification');
      expect(skillText).not.toContain('check that errors are shown, linked to their fields and announced');
      expect(skillText).not.toContain('screen reader users hear');

      const reference = await client.readResource({ uri: 'skill://accessibility-audit/references/manual-checks.md' });
      const referenceText = (reference.contents[0] as { text: string }).text;
      expect(referenceText).toContain('# Checks automation cannot make');
      expect(referenceText).toContain('possible focus traps');
      expect(referenceText).toContain('DOM and live-region signals');

      const template = await client.readResource({ uri: 'skill://accessibility-audit/references/evidence-report-template.md' });
      expect(template.contents[0]).toMatchObject({ mimeType: 'text/markdown' });
      expect((template.contents[0] as { text: string }).text).toContain('BITV 2.0');

      const workedReport = await client.readResource({ uri: 'skill://accessibility-audit/references/worked-example/evidence-report.md' });
      expect(workedReport.contents[0]).toMatchObject({ mimeType: 'text/markdown' });
      expect((workedReport.contents[0] as { text: string }).text).toContain('scan-page-annotated.png');

      const workedFixture = await client.readResource({ uri: 'skill://accessibility-audit/references/worked-example/accessibility-demo.html' });
      expect(workedFixture.contents[0]).toMatchObject({ mimeType: 'text/html' });

      const workedJson = await client.readResource({ uri: 'skill://accessibility-audit/references/worked-example/audit-site.json' });
      expect(workedJson.contents[0]).toMatchObject({ mimeType: 'application/json' });
      expect(() => JSON.parse((workedJson.contents[0] as { text: string }).text)).not.toThrow();

      const workedPng = await client.readResource({ uri: 'skill://accessibility-audit/references/worked-example/scan-page-annotated.png' });
      expect(workedPng.contents[0]).toMatchObject({ mimeType: 'image/png' });
      expect(typeof (workedPng.contents[0] as { blob?: string }).blob).toBe('string');
      expect(((workedPng.contents[0] as { blob: string }).blob).length).toBeGreaterThan(0);

      const resources = await client.listResources();
      expect(resources.resources.map(resource => resource.uri)).toContain(skillUri);

      // Tools keep going through the backend, not McpServer's own tool registry.
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['scan_page']);
      expect(await client.callTool({ name: 'scan_page', arguments: {} })).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
      expect(backend.callTool).toHaveBeenCalledWith('scan_page', {}, expect.anything());
    } finally {
      await client.close();
    }
  });

  it('rejects an unknown skill with invalid params', async () => {
    const { client } = await connectClient(await loadBundledSkills());
    try {
      await expect(client.request({ method: 'skills/get', params: { uri: 'skill://missing/SKILL.md' } }, anyResult)).rejects.toMatchObject({ code: -32602 });
    } finally {
      await client.close();
    }
  });

  it('declares neither resources nor skills when none are configured', async () => {
    const { client } = await connectClient();
    try {
      const capabilities = client.getServerCapabilities();
      expect(capabilities?.tools).toEqual({ listChanged: true });
      expect(capabilities?.resources).toBeUndefined();
      expect(capabilities?.extensions?.[SKILLS_EXTENSION_ID]).toBeUndefined();
    } finally {
      await client.close();
    }
  });
});
