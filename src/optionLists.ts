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

const splitList = (separator: string) => (value: string | undefined): string[] | undefined =>
  value ? value.split(separator).map(item => item.trim()) : undefined;

export const semicolonSeparatedList = splitList(';');
export const commaSeparatedList = splitList(',');
export const uploadDirectoryList = (value: string | undefined): string[] | undefined =>
  value === '' ? [] : semicolonSeparatedList(value);
export function toolNameList(value: string | undefined): string[] | undefined {
  if (value === undefined)
    return undefined;
  return value.trim() ? commaSeparatedList(value) : [];
}

export const smartSettleUnsupported = 'timeouts.smartSettle (--smart-settle) requires a browser launched by this server. CDP, remote, extension, VS Code and custom-context connections are unsupported.';
