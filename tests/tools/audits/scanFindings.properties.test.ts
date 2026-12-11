/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fc from 'fast-check';
import { expect, it } from 'vitest';
import { z } from 'zod';
import type { Context } from '../../../src/browser/context.js';
import { Response } from '../../../src/response.js';
import type { AxeNode, AxeViolation } from '../../../src/tools/audits/axe.js';
import { getScanFindings, stageScanFindings } from '../../../src/tools/audits/scanFindings.js';

function findings(nodes: AxeNode[]): AxeViolation[] {
  return [{ id: 'label', impact: 'serious', description: '', help: '', helpUrl: '', tags: [], nodes }];
}

it('property: the retention boundary counts UTF-8 evidence bytes, and refuses the entire oversized scan', () => {
  const cap = 1024 * 1024;
  const context = { config: {}, takeDownloadErrors: () => [] } as unknown as Context;
  fc.assert(fc.property(fc.constantFrom('🙂', 'é', '界', 'a'), fc.integer({ min: -4, max: 4 }), (unit, margin) => {
    const response = new Response(context, 'scan_page', {});
    const node = { target: ['#field'], html: '', failureSummary: null };
    const index = [{ outcome: 'violation', ruleId: 'label', count: 1 }];
    const overhead = Buffer.byteLength(JSON.stringify(index)) + Buffer.byteLength(JSON.stringify(node));
    const payload = cap + margin - overhead;
    const bytes = Buffer.byteLength(unit);
    node.html = unit.repeat(Math.floor(payload / bytes)) + 'a'.repeat(payload % bytes);
    stageScanFindings(context, response, findings([node]), []);
    const result = response.serialize().structuredContent;
    expect(result).toHaveProperty('rules', index);
    if (margin > 0) {
      expect(result).toHaveProperty('scanId', null);
      expect(result).toHaveProperty('reason', expect.stringContaining('no nodes'));
    } else {
      expect(result).toHaveProperty('scanId', expect.any(String));
    }
  }), { numRuns: 8, examples: [['🙂', 0], ['🙂', 1], ['a', -1]] });
});

it('property: paginated evidence reconstructs both outcomes exactly and only successful publication replaces the session’s scan', async () => {
  const node = fc.record({
    html: fc.string({ maxLength: 20 }), target: fc.constantFrom<AxeNode['target']>(['#field'], ['#frame', ['#owner', 'input']]),
    failureSummary: fc.option(fc.string({ maxLength: 24 }), { nil: null }),
  });
  const example = { html: '<input>', target: ['#field'], failureSummary: null };
  await fc.assert(fc.asyncProperty(fc.array(node, { maxLength: 30 }), fc.array(node, { maxLength: 30 }),
      fc.integer({ min: 1, max: 15 }), fc.boolean(), async (violations, incomplete, limit, failure) => {
        const makeContext = () => ({ config: {}, takeDownloadErrors: () => [] } as unknown as Context);
        const context = makeContext();
        const scan = new Response(context, 'scan_page', {});
        stageScanFindings(context, scan, findings(violations), findings(incomplete));
        const { scanId } = z.object({ scanId: z.string() }).parse(scan.serialize().structuredContent);
        const read = async (session: Context, outcome: 'violation' | 'incomplete', offset: number) => {
          const params = getScanFindings.schema.inputSchema.parse({ scanId, ruleId: 'label', outcome, limit, offset });
          const response = new Response(session, 'get_scan_findings', params);
          await getScanFindings.handle(session, params, response);
          return response.structuredContent()!;
        };
        await expect(read(makeContext(), 'violation', 0)).rejects.toThrow(/Scan unavailable/);

        const next = new Response(context, 'scan_page', {});
        stageScanFindings(context, next, [], []);
        if (failure) {
          next.addError('scan interrupted');
          expect(next.serialize().structuredContent).toBeUndefined();
        }
        for (const [outcome, expected] of [['violation', violations], ['incomplete', incomplete]] as const) {
          const all: AxeNode[] = [];
          // Bounded even if a broken nextOffset repeats or skips backwards.
          for (let offset = 0; offset <= expected.length; offset += limit) {
            const page = await read(context, outcome, offset);
            const end = Math.min(offset + limit, expected.length);
            expect(page).toMatchObject({ total: expected.length, offset, nextOffset: end < expected.length ? end : null });
            expect(page.nodes).toEqual(expected.slice(offset, end));
            all.push(...page.nodes as AxeNode[]);
            if (page.nextOffset === null)
              break;
          }
          expect(all).toEqual(expected);
          await expect(read(context, outcome, expected.length + 1)).rejects.toThrow(/Offset exceeds/);
        }
        if (!failure) {
          next.serialize();
          await expect(read(context, 'violation', 0)).rejects.toThrow(/Scan unavailable/);
        }
      }), { numRuns: 40, examples: [[Array(73).fill(example), [example], 10, true], [[], [], 1, false]] });
});
