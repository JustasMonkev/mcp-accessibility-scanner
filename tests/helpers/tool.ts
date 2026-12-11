/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import type { Client } from '@modelcontextprotocol/client';
import { z } from 'zod';

type NamedTool = { schema: { name: string } };

// Keep the chosen tool's input schema paired with its handler.
export function toolByName<T extends NamedTool, Name extends T['schema']['name']>(tools: readonly T[], name: Name) {
  const match = tools.find((tool): tool is Extract<T, { schema: { name: Name } }> => tool.schema.name === name);
  if (!match)
    throw new Error(`Missing tool: ${name}`);
  return match;
}

export async function openBrowserSession(client: Client) {
  const { structuredContent } = await client.callTool({ name: 'browser_session_open', arguments: {} });
  return z.object({ browserSessionId: z.string() }).parse(structuredContent).browserSessionId;
}
