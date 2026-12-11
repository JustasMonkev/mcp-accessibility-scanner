/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { assert } from 'vitest';
import type { Page } from 'playwright-core';

export function pageListenerCount(page: Page, event: 'framenavigated' | 'popup'): number {
  assert('listenerCount' in page && typeof page.listenerCount === 'function');
  const count: unknown = page.listenerCount(event);
  assert(typeof count === 'number');
  return count;
}
