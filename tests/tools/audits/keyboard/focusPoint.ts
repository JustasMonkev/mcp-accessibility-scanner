/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import type { FocusPoint } from '@/tools/audits/auditKeyboard';

export function focusPointFactory(width: number) {
  return (overrides: Partial<FocusPoint>): FocusPoint => ({
    role: null,
    name: null,
    tagName: 'DIV',
    id: null,
    href: null,
    text: null,
    boundingBox: { x: 0, y: 0, width, height: 20 },
    inViewport: true,
    hasVisibleIndicator: true,
    isPointerTarget: false,
    inlineTarget: false,
    neighborTargets: [],
    targetSpacing: null,
    obstruction: null,
    scrollX: 0,
    scrollY: 0,
    ...overrides,
  });
}
