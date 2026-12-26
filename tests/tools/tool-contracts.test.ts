/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { expect, it } from 'vitest';
import { toMcpTool } from '@/mcp/tool';
import evaluateTools from '@/tools/page/evaluate';
import keyboardTools from '@/tools/page/keyboard';
import mouseTools from '@/tools/page/mouse';
import verifyTools from '@/tools/page/verify';
import commonTools from '@/tools/session/common';
import { elementSchema } from '@/tools/tool';
import { toolByName } from '@tests/helpers/tool';

it.each([
  ['browser_close', true],
  ['browser_navigate_back', true],
  ['browser_resize', false],
] as const)('reports the state changes of %s to MCP clients', (name, destructiveHint) => {
  const { annotations } = toMcpTool(toolByName(commonTools, name).schema);
  expect(annotations).toMatchObject({ readOnlyHint: false, destructiveHint });
});

it('retains the optional paired target and both field descriptions for evaluation', () => {
  const evaluate = toolByName(evaluateTools, 'browser_evaluate');
  expect(toMcpTool(evaluate.schema).inputSchema).toMatchObject({
    required: ['function'],
    properties: {
      element: { description: elementSchema.shape.element.description },
      ref: { description: elementSchema.shape.ref.description },
    },
  });
  expect(() => evaluate.prepare({ function: 'document.title', ref: 'e1' })).toThrow('Both element and ref');
});

it('limits coordinate click counts to bounded integers in both the schema and runtime', () => {
  const click = toolByName(mouseTools, 'browser_mouse_click_xy');
  expect(toMcpTool(click.schema).inputSchema).toMatchObject({
    properties: { clickCount: { type: 'integer', minimum: 1, maximum: 100 } },
  });
  const position = { element: 'target', x: 1, y: 1 };
  expect(() => click.prepare({ ...position, clickCount: 100 })).not.toThrow();
  for (const clickCount of [1.5, 101, Number.MAX_SAFE_INTEGER])
    expect(() => click.prepare({ ...position, clickCount })).toThrow('clickCount');
});

it.each(['checkbox', 'radio'])('rejects invalid %s values before any form action or verification', type => {
  const fill = toolByName(keyboardTools, 'browser_fill_form');
  const verify = toolByName(verifyTools, 'browser_verify_value');
  const first = { name: 'Text', ref: 'e1', type: 'textbox', value: 'yes' };
  for (const value of ['True', 'yes', '']) {
    const target = { type, ref: 'e2', value };
    expect(() => fill.prepare({ fields: [first, { ...target, name: 'Option' }] })).toThrow('fields[1].value');
    expect(() => verify.prepare({ ...target, element: 'Option' })).toThrow('Checkbox and radio');
  }
  for (const value of ['true', 'false']) {
    const target = { type, ref: 'e2', value };
    expect(() => fill.prepare({ fields: [first, { ...target, name: 'Option' }] })).not.toThrow();
    expect(() => verify.prepare({ ...target, element: 'Option' })).not.toThrow();
  }
});
