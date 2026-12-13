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

import { AsyncLocalStorage } from 'node:async_hooks';
import { printToStderr } from './terminal.js';

import type { Page } from 'playwright-core';

export type Phase = 'browser.initialize' | 'tool.execute' | 'page.navigate' | 'page.ready' | 'page.scan' | 'variant.scan'
  | 'axe.inject' | 'axe.execute' | 'report.write' | 'screenshot' | 'keyboard.press' | 'spacing.measure' | 'feedback.read' | 'focus.read' | 'screenReader.inspect' | 'response.finish';

export type ObservedPage = Pick<Page, 'url' | 'screenshot' | 'isClosed'>;
export type Findings = { byImpact: Record<string, number>, totalRules: number };

export interface Observation {
  step<T>(phase: Phase, work: () => Promise<T>, detailed?: boolean): Promise<T>;
  page(page: ObservedPage, failed: boolean, findings?: Findings): Promise<void>;
  failure(error: unknown): void;
}

export const observations = new AsyncLocalStorage<Observation>();

export function measure<T>(phase: Phase, work: () => Promise<T>, detailed = false): Promise<T> {
  return observations.getStore()?.step(phase, work, detailed) ?? work();
}

const warned = new Set<string>();

export function warnOnce(reason: string) {
  if (warned.has(reason))
    return;
  warned.add(reason);
  try {
    // Node's console handles asynchronous stream errors (e.g. a closed pipe).
    printToStderr(`[telemetry] ${reason}`);
  } catch {
    // A throwing console must not change the result of a tool call.
  }
}
