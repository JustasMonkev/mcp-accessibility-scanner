/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import type { AxeScanResult, AxeViolation } from '../../../src/tools/audits/axe.js';

export function createViolation(id: string, html: string, target: string[] = ['#target']): AxeViolation {
  return {
    id,
    impact: 'serious',
    tags: ['wcag2aa'],
    help: `${id} help`,
    helpUrl: `https://example.com/rules/${id}`,
    description: `${id} description`,
    nodes: [{ target, html, failureSummary: `${id} failure` }],
  };
}

export function createAxeResult(url: string, violations: AxeViolation[], incomplete: AxeViolation[] = []): AxeScanResult {
  return { url, violations, incomplete, passes: [], inapplicable: [], unscannedFrames: [] };
}
