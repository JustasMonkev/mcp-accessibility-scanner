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
import type { Tool as McpTool } from '@/mcp/server';

export type ToolSchema<Input extends z.Schema, Name extends string = string> = {
  name: Name;
  title: string;
  description: string;
  inputSchema: Input;
  type: 'readOnly' | 'stateChanging' | 'destructive';
  idempotent?: boolean;
};

// Cache serialized JSON of immutable built-in Zod schemas; return fresh objects for backend augmentation.
const inputSchemaJson = new WeakMap<z.Schema, string>();

export function toMcpTool(tool: ToolSchema<z.Schema>): McpTool {
  let json = inputSchemaJson.get(tool.inputSchema);
  if (json === undefined) {
    json = JSON.stringify(z.toJSONSchema(tool.inputSchema, {
      io: 'input',
      override: ({ zodSchema, jsonSchema }) => {
        // Keep ordinary objects closed to clients even though Zod strips unknown input keys.
        if (zodSchema instanceof z.ZodObject)
          jsonSchema.additionalProperties ??= false;
      },
    }));
    inputSchemaJson.set(tool.inputSchema, json);
  }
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
    inputSchema: JSON.parse(json) as McpTool['inputSchema'],
    annotations,
  };
}
