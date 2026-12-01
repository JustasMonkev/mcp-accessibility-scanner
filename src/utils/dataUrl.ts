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

import type { ConsoleMessage } from '../tab.js';

const maxDataUrlMetadataLength = 120;

const compactConsoleMessages = new WeakMap<ConsoleMessage, string>();

export function formatConsoleMessage(message: ConsoleMessage): string {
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
  if (!offset)
    return text;
  return result + text.slice(offset);
}

type DataUrlMatch = {
  payloadStart: number;
  displayPrefix: string;
  isBase64: boolean;
  isEmbeddedQueryValue: boolean;
  quote: '"' | '\'' | undefined;
  wrapper: Wrapper | undefined;
};

type Wrapper = { open: string; close: string };

const bracketClosers: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

const dataUrlPrefixPattern = /data(?::|%3a)/gi;

function parseDataUrl(text: string, start: number): DataUrlMatch | undefined {
  const isEncodedPrefix = text[start + 4] === '%';
  const metadataStart = start + (isEncodedPrefix ? 'data%3a'.length : 'data:'.length);
  const delimiter = findDataUrlDelimiter(text, metadataStart);
  if (!delimiter)
    return;

  const metadata = text.slice(metadataStart, delimiter.start);
  const isEncodedMetadata = isEncodedPrefix || /%[0-9a-f]{2}/i.test(metadata);
  const decodedMetadata = decodeDataUrlMetadata(metadata, isEncodedMetadata);
  if (!isValidDataUrlMetadata(metadata, decodedMetadata))
    return;

  const parts = decodedMetadata.split(';');
  const isBase64 = parts.some(part => part.toLowerCase() === 'base64');
  let displayPrefix = text.slice(start, delimiter.end);
  if (metadata.length > maxDataUrlMetadataLength) {
    const mediaType = parts[0].includes('/') ? parts[0] : '';
    const compact = mediaType + (isBase64 ? ';base64' : '');
    const displayMetadata = isEncodedMetadata ? encodeURIComponent(compact) : compact;
    displayPrefix = text.slice(start, metadataStart) + displayMetadata + text.slice(delimiter.start, delimiter.end);
  }
  const preceding = text[start - 1];
  const quote = preceding === '"' || preceding === "'" ? preceding : undefined;
  const close = quote ?? bracketClosers[preceding];
  return {
    payloadStart: delimiter.end,
    displayPrefix,
    isBase64,
    isEmbeddedQueryValue: preceding === '=',
    quote,
    wrapper: close ? { open: preceding, close } : undefined,
  };
}

const dataUrlDelimiterPattern = /[,\s"'<>()[\]{}&]|%2c/gi;

function findDataUrlDelimiter(text: string, offset: number): { start: number; end: number } | undefined {
  dataUrlDelimiterPattern.lastIndex = offset;
  for (let match = dataUrlDelimiterPattern.exec(text); match; match = dataUrlDelimiterPattern.exec(text)) {
    if (match[0] === ',' || match[0].length === 3)
      return { start: match.index, end: match.index + match[0].length };
    if (match[0] !== '&' || looksLikeQueryParam(text, match.index + 1))
      return;
  }
}

function isValidDataUrlMetadata(metadata: string, decodedMetadata: string): boolean {
  if (!metadata)
    return true;
  if (!decodedMetadata || /[\r\n]/.test(decodedMetadata) || /[\s"'<>()[\]{}]/.test(metadata))
    return false;
  if (decodedMetadata.startsWith(';'))
    return true;

  return /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:;|$)/.test(decodedMetadata);
}

function decodeDataUrlMetadata(metadata: string, isEncoded: boolean): string {
  if (!isEncoded)
    return metadata;
  try {
    return decodeURIComponent(metadata);
  } catch {
    return '';
  }
}

const base64PayloadEnd = /[\s"'<>)\]}`:&]|%(?:22|27|29|5d|7d|60)/gi;
const base64Alphabet = /[A-Za-z0-9+/=]*/y;
const quotedPayloadBoundary = /["'\r\n]/g;
const quotedFieldSuffix = /[ \t]*(?:\[ref=|,[ \t]*(?:["'{[\d-]|true\b|false\b|null\b)|[}\]]|$)/y;
const rawPayloadBoundary = /[\r\n:&)\]}]|[^\S\r\n]+|%(?:22|27|29|5d|7d|60)/gi;

// A delimiter after a child tag is still part of the payload. Let XML decide
// where a literal SVG ends, stopping before the rest of the console/snapshot line.
const svgStart = /<svg(?=[\s/>])/iy;
const svgScanBoundary = /<svg(?=[\s/>])|[>\r\n]/gi;

function findSvgBoundary(text: string, start: number, wrapper: Wrapper | undefined): number | undefined {
  if (text.charCodeAt(start) !== 60)
    return undefined;
  svgStart.lastIndex = start;
  if (!svgStart.test(text))
    return undefined;
  const parser = new SaxesParser({});
  let depth = 0;
  let completed = false;
  let fieldEnd: SvgFieldEnd | undefined;
  let textStart = start;
  const endMarkup = () => { textStart = start + parser.position; };
  parser.on('opentag', () => {
    depth++;
    endMarkup();
  });
  parser.on('closetag', () => {
    completed = --depth === 0;
    endMarkup();
  });
  // Without a wrapper, a source location such as `:19` ends the value.
  const close = wrapper?.close ?? ':';
  const isFieldEnd = (position: number, at: number) => {
    if (!wrapper) {
      sourceLocationSuffix.lastIndex = position + 1;
      return sourceLocationSuffix.test(text);
    }
    if (wrapper.open !== close)
      return isRawPayloadBoundarySuffix(text, position + 1);
    return isQuotedFieldEnd(text, position) || (depth === 1 && at === 0 && /\s/.test(text[position + 1] ?? ''));
  };
  parser.on('comment', endMarkup);
  parser.on('cdata', endMarkup);
  parser.on('processinginstruction', endMarkup);
  parser.on('text', value => {
    if (fieldEnd !== undefined || !value.includes(close))
      return;
    // Saxes reports character data when it consumes the next '<'. Check the
    // source span, not decoded XML entities or delimiters in attributes/CDATA.
    const raw = text.slice(textStart, start + parser.position - 1);
    for (let at = raw.indexOf(close); at !== -1; at = raw.indexOf(close, at + 1)) {
      const position = textStart + at;
      if (isFieldEnd(position, at)) {
        fieldEnd = { position, depth };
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
        // Another raw SVG URL starts a separate candidate, not an invitation
        // to rescan the rest of this line for each unfinished root.
        const preceding = text.slice(offset, end.index);
        if (/(?:,|%2c)$/i.test(preceding) && /data(?::|%3a)/i.test(preceding))
          break;
      } else if (end[0] !== '>') {
        break;
      }
      parser.write(text.slice(offset, next));
      offset = next;
      if (completed)
        return chooseSvgEnd(text, fieldEnd, offset, wrapper);
    }
  } catch {
    // Non-XML markup retains the ordinary URL boundary rules.
  }
  return fieldEnd?.position ?? start;
}

type SvgFieldEnd = { position: number; depth: number };

// A field-like end in the text of a complete root is payload when the root
// itself ends the value and either the end sits inside a child element whose
// close tag follows it, or ending there would leave the rest of the line with a
// different delimiter balance than ending at the root. The two balances differ
// only by the delimiters from the field end through the root's closer, so only
// that span is counted.
function chooseSvgEnd(text: string, fieldEnd: SvgFieldEnd | undefined, rootEnd: number, wrapper: Wrapper | undefined): number {
  if (!fieldEnd)
    return rootEnd;
  const rootEndsValue = wrapper ? text[rootEnd] === wrapper.close : isRawPayloadBoundarySuffix(text, rootEnd);
  if (rootEndsValue && (fieldEnd.depth > 1 || (wrapper && wrapperBalance(text, fieldEnd.position + 1, rootEnd + 1, wrapper) !== 0)))
    return rootEnd;
  return fieldEnd.position;
}

function wrapperBalance(text: string, from: number, to: number, { open, close }: Wrapper): number {
  let balance = 0;
  for (let position = from; position < to; position++) {
    if (text[position] === close && !isEscaped(text, position))
      balance++;
    else if (text[position] === open)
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
    const position = candidate.index;
    const char = text[position];
    if (char === '\n' || char === '\r')
      return position;
    if (match.quote) {
      if (char === match.quote && (!markup || isRawPayloadCompleteBefore(text, match.payloadStart, position) || (svgBoundary !== undefined && isQuotedFieldEnd(text, position))))
        return position;
    } else if (char === '&') {
      if (match.isEmbeddedQueryValue && looksLikeQueryParam(text, position + 1) && isRawPayloadCompleteBefore(text, match.payloadStart, position))
        return position;
    } else if (isRawPayloadSuffixBoundary(text, match, position, markup)) {
      return position;
    }
  }
  return text.length;
}

function isQuotedFieldEnd(text: string, position: number): boolean {
  quotedFieldSuffix.lastIndex = position + 1;
  return quotedFieldSuffix.test(text) && !isEscaped(text, position);
}

function isEscaped(text: string, position: number): boolean {
  let start = position;
  while (text[start - 1] === '\\')
    start--;
  return (position - start) % 2 === 1;
}

function isRawPayloadCompleteBefore(text: string, payloadStart: number, end: number): boolean {
  let position = end - 1;
  while (position >= payloadStart && /\s/.test(text[position]))
    position--;
  return text[position] === '>' || (position >= payloadStart + 2 && text.slice(position - 2, position + 1).toLowerCase() === '%3e');
}

function isRawPayloadSuffixBoundary(text: string, match: DataUrlMatch, position: number, markup: boolean): boolean {
  const char = text[position];
  if (/\s/.test(char))
    return !markup || isRawPayloadCompleteBefore(text, match.payloadStart, position);
  if (char === ':') {
    sourceLocationSuffix.lastIndex = position + 1;
    return sourceLocationSuffix.test(text) && (!markup || isRawPayloadCompleteBefore(text, match.payloadStart, position));
  }
  // The remaining candidates are a raw or percent-encoded closing delimiter.
  const after = position + (char === '%' ? 3 : 1);
  return isRawPayloadCompleteBefore(text, match.payloadStart, position) || isRawPayloadBoundarySuffix(text, after);
}

const sourceLocationSuffix = /\d+(?=\s|$)/y;
const queryParamName = /[^\s=&#"'<>)}`]+=/y;

function looksLikeQueryParam(text: string, offset: number): boolean {
  queryParamName.lastIndex = offset;
  return queryParamName.test(text);
}

function isDataUrlStartBoundary(text: string, start: number): boolean {
  if (!start || !/[\w-]/.test(text[start - 1]))
    return true;
  const before = text.slice(Math.max(0, start - 3), start);
  return /^%[0-9a-f]{2}$/i.test(before) && !/[\w-]/.test(String.fromCharCode(parseInt(before.slice(1), 16)));
}

function isRawPayloadBoundarySuffix(text: string, offset: number): boolean {
  const char = text[offset];
  return char === undefined || /[\s"')\]}`]/.test(char) || (char === '&' && looksLikeQueryParam(text, offset + 1));
}
