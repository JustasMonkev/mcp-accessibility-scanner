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
import type * as mcpServer from './server.js';

export type ToolSchema<Input extends z.Schema> = {
  name: string;
  title: string;
  description: string;
  inputSchema: Input;
  type: 'readOnly' | 'stateChanging' | 'destructive';
  idempotent?: boolean;
};

const cachedJsonSchemas = new WeakMap<z.Schema, mcpServer.Tool['inputSchema']>();

function toJsonSchema(schema: z.Schema): mcpServer.Tool['inputSchema'] {
  let cached = cachedJsonSchemas.get(schema);
  if (!cached) {
    cached = z.toJSONSchema(schema) as mcpServer.Tool['inputSchema'];
    cachedJsonSchemas.set(schema, cached);
  }
  return { ...cached };
}

export function toMcpTool(tool: ToolSchema<z.Schema>): mcpServer.Tool {
  const annotations: NonNullable<mcpServer.Tool['annotations']> = {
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
    inputSchema: toJsonSchema(tool.inputSchema),
    annotations,
  };
}
