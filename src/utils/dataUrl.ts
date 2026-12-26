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

import { SaxesParser } from '@rubensworks/saxes';

const maxDataUrlMetadataLength = 120;
type ConsoleMessageLike = { text: string; toString(): string };
const compactConsoleMessages = new WeakMap<ConsoleMessageLike, string>();

export function formatConsoleMessage(message: ConsoleMessageLike): string {
  const cached = compactConsoleMessages.get(message);
  if (cached !== undefined)
    return cached;
  const raw = message.toString();
  const formatted = truncateDataUrls(raw);
  if (formatted.length < raw.length)
    compactConsoleMessages.set(message, formatted);
  return formatted;
}

export function truncateDataUrls(text: string): string {
  let result = '';
  let offset = 0;
  dataUrlPrefixPattern.lastIndex = 0;
  for (let prefix = dataUrlPrefixPattern.exec(text); prefix; prefix = dataUrlPrefixPattern.exec(text)) {
    if (!isDataUrlStartBoundary(text, prefix.index))
      continue;
    const match = parseDataUrl(text, prefix.index);
    if (!match)
      continue;
    result += text.slice(offset, prefix.index) + match.displayPrefix + '...';
    offset = findDataUrlEnd(text, match);
    dataUrlPrefixPattern.lastIndex = offset;
  }
  return offset ? result + text.slice(offset) : text;
}

type Wrapper = { open: string; close: string };
type DataUrlMatch = {
  payloadStart: number; displayPrefix: string; isBase64: boolean; isEmbeddedQueryValue: boolean;
  quote: '"' | '\'' | undefined; wrapper: Wrapper | undefined;
};

const bracketClosers: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const dataUrlPrefixPattern = /data(?::|%3a)/gi;
const dataUrlDelimiterPattern = /[,\s"'<>()[\]{}&]|%2c/gi;
const base64PayloadEnd = /[\s"'<>)\]}`:&]|%(?:22|27|29|5d|7d|60)/gi;
const base64Alphabet = /[A-Za-z0-9+/=]*/y;
const quotedPayloadBoundary = /["'\r\n]/g;
const quotedFieldSuffix = /[ \t]*(?:\[ref=|,[ \t]*(?:["'{[\d-]|true\b|false\b|null\b)|[}\]]|$)/y;
const rawPayloadBoundary = /[\r\n:&)\]}]|[^\S\r\n]+|%(?:22|27|29|5d|7d|60)/gi;
const svgStart = /<svg(?=[\s/>])/iy;
const svgScanBoundary = /<svg(?=[\s/>])|[>\r\n]/gi;
const sourceLocationSuffix = /\d+(?=\s|$)/y;
const queryParamName = /[^\s=&#"'<>)}`]+=/y;
const queryValueStart = /(?<=[?&][^\s=?&#"'<>)}`]+=)/y;

const testSticky = (pattern: RegExp, text: string, offset: number) => { pattern.lastIndex = offset; return pattern.test(text); };

function parseDataUrl(text: string, start: number): DataUrlMatch | undefined {
  const isEncodedPrefix = text[start + 4] === '%';
  const metadataStart = start + (isEncodedPrefix ? 7 : 5);
  dataUrlDelimiterPattern.lastIndex = metadataStart;
  let delimiter: { start: number; end: number } | undefined;
  for (let match = dataUrlDelimiterPattern.exec(text); match; match = dataUrlDelimiterPattern.exec(text)) {
    if (match[0] === ',' || match[0].length === 3) {
      delimiter = { start: match.index, end: match.index + match[0].length };
      break;
    }
    if (match[0] !== '&' || testSticky(queryParamName, text, match.index + 1))
      return;
  }
  if (!delimiter)
    return;
  const metadata = text.slice(metadataStart, delimiter.start);
  const isEncodedMetadata = isEncodedPrefix || /%[0-9a-f]{2}/i.test(metadata);
  let decodedMetadata = metadata;
  if (isEncodedMetadata)
    try { decodedMetadata = decodeURIComponent(metadata); } catch { decodedMetadata = ''; }
  if (metadata && (!decodedMetadata || /[\r\n]/.test(decodedMetadata)
      || (!decodedMetadata.startsWith(';') && !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:;|$)/.test(decodedMetadata))))
    return;
  const parts = decodedMetadata.split(';');
  const isBase64 = parts.some(part => part.toLowerCase() === 'base64');
  let displayPrefix = text.slice(start, delimiter.end);
  if (metadata.length > maxDataUrlMetadataLength) {
    const compact = (parts[0].includes('/') ? parts[0] : '') + (isBase64 ? ';base64' : '');
    displayPrefix = text.slice(start, metadataStart) + (isEncodedMetadata ? encodeURIComponent(compact) : compact) + text.slice(delimiter.start, delimiter.end);
  }
  const preceding = text[start - 1];
  const quote = preceding === '"' || preceding === '\'' ? preceding : undefined;
  const close = quote ?? bracketClosers[preceding];
  const isEmbeddedQueryValue = preceding === '=' && testSticky(queryValueStart, text, start);
  return { payloadStart: delimiter.end, displayPrefix, isBase64, isEmbeddedQueryValue, quote, wrapper: close ? { open: preceding, close } : undefined };
}

function findSvgBoundary(text: string, start: number, wrapper: Wrapper | undefined): number | undefined {
  if (!testSticky(svgStart, text, start))
    return undefined;
  const parser = new SaxesParser({});
  let depth = 0;
  let completed = false;
  let fieldEnd: { position: number; depth: number } | undefined;
  let textStart = start;
  const endMarkup = () => { textStart = start + parser.position; };
  parser.on('opentag', () => { depth++; endMarkup(); });
  parser.on('closetag', () => { completed = --depth === 0; endMarkup(); });
  for (const ev of ['comment', 'cdata', 'processinginstruction'] as const)
    parser.on(ev, endMarkup);
  const close = wrapper?.close ?? ':';
  const isFieldEnd = (position: number, at: number) => {
    if (!wrapper)
      return testSticky(sourceLocationSuffix, text, position + 1);
    return wrapper.open !== close
      ? isRawPayloadBoundarySuffix(text, position + 1)
      : isQuotedFieldEnd(text, position) || (depth === 1 && at === 0 && /\s/.test(text[position + 1] ?? ''));
  };
  parser.on('text', value => {
    if (fieldEnd !== undefined || !value.includes(close))
      return;
    const raw = text.slice(textStart, start + parser.position - 1);
    for (let at = raw.indexOf(close); at !== -1; at = raw.indexOf(close, at + 1)) {
      if (isFieldEnd(textStart + at, at)) {
        fieldEnd = { position: textStart + at, depth };
        break;
      }
    }
  });
  svgScanBoundary.lastIndex = start + 4;
  let offset = start;
  try {
    for (let end = svgScanBoundary.exec(text); end; end = svgScanBoundary.exec(text)) {
      const next = end[0] === '>' ? end.index + 1 : end.index;
      if (end[0].length > 1) {
        const preceding = text.slice(offset, end.index);
        if (/(?:,|%2c)$/i.test(preceding) && /data(?::|%3a)/i.test(preceding))
          break;
      } else if (end[0] !== '>') {
        break;
      }
      parser.write(text.slice(offset, next));
      offset = next;
      if (completed) {
        if (!fieldEnd)
          return offset;
        const rootEndsValue = wrapper ? text[offset] === wrapper.close : isRawPayloadBoundarySuffix(text, offset);
        return rootEndsValue && (fieldEnd.depth > 1 || (wrapper && wrapperBalance(text, fieldEnd.position + 1, offset + 1, wrapper) !== 0)) ? offset : fieldEnd.position;
      }
    }
  } catch {}
  return fieldEnd?.position ?? start;
}

function wrapperBalance(text: string, from: number, to: number, { open, close }: Wrapper): number {
  let balance = 0;
  for (let pos = from; pos < to; pos++) {
    if (text[pos] === close && !isEscaped(text, pos))
      balance++;
    else if (text[pos] === open)
      balance--;
  }
  return open === close ? balance % 2 : balance;
}

function findDataUrlEnd(text: string, match: DataUrlMatch): number {
  if (match.isBase64) {
    base64Alphabet.lastIndex = match.payloadStart;
    base64Alphabet.test(text);
    base64PayloadEnd.lastIndex = base64Alphabet.lastIndex;
    return base64PayloadEnd.exec(text)?.index ?? text.length;
  }
  const boundary = match.quote ? quotedPayloadBoundary : rawPayloadBoundary;
  const svgBoundary = findSvgBoundary(text, match.payloadStart, match.wrapper);
  boundary.lastIndex = svgBoundary ?? match.payloadStart;
  const markup = text[match.payloadStart] === '<' || text.slice(match.payloadStart, match.payloadStart + 3).toLowerCase() === '%3c';
  for (let candidate = boundary.exec(text); candidate; candidate = boundary.exec(text)) {
    const pos = candidate.index;
    const char = text[pos];
    if (char === '\n' || char === '\r')
      return pos;
    if (match.quote) {
      if (char === match.quote && (!markup || isRawPayloadCompleteBefore(text, match.payloadStart, pos) || (svgBoundary !== undefined && isQuotedFieldEnd(text, pos))))
        return pos;
    } else if (char === '&') {
      if (match.isEmbeddedQueryValue && testSticky(queryParamName, text, pos + 1) && (!markup || isRawPayloadCompleteBefore(text, match.payloadStart, pos)))
        return pos;
    } else if (/\s/.test(char)) {
      if (!markup || isRawPayloadCompleteBefore(text, match.payloadStart, pos))
        return pos;
    } else if (char === ':') {
      if (testSticky(sourceLocationSuffix, text, pos + 1) && (!markup || isRawPayloadCompleteBefore(text, match.payloadStart, pos)))
        return pos;
    } else if (isRawPayloadCompleteBefore(text, match.payloadStart, pos) || isRawPayloadBoundarySuffix(text, pos + (char === '%' ? 3 : 1))) {
      return pos;
    }
  }
  return text.length;
}

const isQuotedFieldEnd = (text: string, pos: number) => testSticky(quotedFieldSuffix, text, pos + 1) && !isEscaped(text, pos);

function isEscaped(text: string, pos: number): boolean {
  let start = pos;
  while (text[start - 1] === '\\')
    start--;
  return (pos - start) % 2 === 1;
}

function isRawPayloadCompleteBefore(text: string, payloadStart: number, end: number): boolean {
  let pos = end - 1;
  while (pos >= payloadStart && /\s/.test(text[pos]))
    pos--;
  return text[pos] === '>' || (pos >= payloadStart + 2 && text.slice(pos - 2, pos + 1).toLowerCase() === '%3e');
}

function isDataUrlStartBoundary(text: string, start: number): boolean {
  if (!start || !/[\w-]/.test(text[start - 1]))
    return true;
  const before = text.slice(Math.max(0, start - 3), start);
  return /^%[0-9a-f]{2}$/i.test(before) && !/[\w-]/.test(String.fromCharCode(parseInt(before.slice(1), 16)));
}

const isRawPayloadBoundarySuffix = (text: string, offset: number): boolean =>
  text[offset] === undefined || /[\s"')\]}`]/.test(text[offset]) || (text[offset] === '&' && testSticky(queryParamName, text, offset + 1));
