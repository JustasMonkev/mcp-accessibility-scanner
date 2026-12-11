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

import { z } from 'zod';
import type { Tool as McpTool } from './server.js';

export type ToolSchema<Input extends z.Schema, Name extends string = string> = {
  name: Name;
  title: string;
  description: string;
  inputSchema: Input;
  type: 'readOnly' | 'stateChanging' | 'destructive';
  idempotent?: boolean;
};

// Stateless requests create a new backend each time. Reuse only the JSON of
// immutable built-in Zod schemas, not the mutable objects a backend augments.
const inputSchemaJson = new WeakMap<z.Schema, string>();

function toMcpInputSchema(schema: z.Schema): McpTool['inputSchema'] {
  let json = inputSchemaJson.get(schema);
  if (json === undefined) {
    json = JSON.stringify(z.toJSONSchema(schema));
    inputSchemaJson.set(schema, json);
  }
  return JSON.parse(json) as McpTool['inputSchema'];
}

export function toMcpTool(tool: ToolSchema<z.Schema>): McpTool {
  const annotations: NonNullable<McpTool['annotations']> = {
    title: tool.title,
    readOnlyHint: tool.type === 'readOnly',
    destructiveHint: tool.type === 'destructive',
    openWorldHint: true,
  };
  if (tool.idempotent !== undefined)
    annotations.idempotentHint = tool.idempotent;
  else if (tool.type === 'stateChanging')
    annotations.idempotentHint = false;
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: toMcpInputSchema(tool.inputSchema),
    annotations,
  };
}
