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

const identifierStart = /^[\p{ID_Start}$_][\p{ID_Continue}$]*/u;
const trivia = /\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y;

export function isFunctionSource(source: string): boolean {
  let body = source.slice(skipTrivia(source, 0));
  for (;;) {
    let afterAsync = body;
    if (/^async\b/.test(body)) {
      afterAsync = body.slice(skipTrivia(body, 5));
      if (afterAsync.startsWith('=>'))
        return true;
    }
    if (/^function\b/.test(afterAsync))
      return true;
    if (afterAsync[0] !== '(') {
      const id = identifierStart.exec(afterAsync)?.[0];
      return id !== undefined && afterAsync.startsWith('=>', skipTrivia(afterAsync, id.length));
    }
    const end = matchingDelimiter(afterAsync, 0, '(', ')');
    if (end === -1)
      return true;
    const next = skipTrivia(afterAsync, end + 1);
    if (afterAsync.startsWith('=>', next))
      return true;
    if (body[0] !== '(' || next !== body.length)
      return false;
    body = body.slice(skipTrivia(body, 1), end);
  }
}

function matchingDelimiter(source: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let offset = start; offset < source.length; offset++) {
    const char = source[offset];
    if (char === '/' && (source[offset + 1] === '/' || source[offset + 1] === '*'))
      offset = skipTrivia(source, offset) - 1;
    else if (char === '"' || char === '\'' || char === '`')
      offset = endOfString(source, offset);
    else if (char === '/' && startsRegex(source, offset))
      offset = endOfRegex(source, offset);
    else if (char === open)
      depth++;
    else if (char === close && --depth === 0)
      return offset;
    if (offset === -1)
      return -1;
  }
  return -1;
}

function endOfString(source: string, start: number): number {
  const quote = source[start];
  for (let offset = start + 1; offset < source.length; offset++) {
    const char = source[offset];
    if (char === '\\')
      offset++;
    else if (quote === '`' && char === '$' && source[offset + 1] === '{')
      offset = matchingDelimiter(source, offset + 1, '{', '}');
    else if (char === quote)
      return offset;
    if (offset === -1)
      return -1;
  }
  return -1;
}

function startsRegex(source: string, offset: number): boolean {
  let i = offset - 1;
  while (i >= 0 && /\s/.test(source[i]))
    i--;
  return i < 0 || !/[\w$)\]]/.test(source[i]);
}

function endOfRegex(source: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i];
    if (char === '\\')
      i++;
    else if (char === '\n')
      return -1;
    else if (inClass)
      inClass = char !== ']';
    else if (char === '[')
      inClass = true;
    else if (char === '/')
      return i;
  }
  return -1;
}

function skipTrivia(source: string, offset: number): number {
  trivia.lastIndex = offset;
  while (trivia.test(source))
    offset = trivia.lastIndex;
  return offset;
}
