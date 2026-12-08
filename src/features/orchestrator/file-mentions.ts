import type { CodeFileTarget } from '../../../shared/ipc';

export interface ActiveFileMention {
  start: number;
  end: number;
  query: string;
}

export type MessageSegment =
  | { type: 'text'; value: string }
  | { type: 'mention'; raw: string; path: string };

export type FileMentionSegment =
  | { kind: 'text'; value: string }
  | { kind: 'file'; value: string; candidate: string; target: CodeFileTarget };

const BOUNDARY_BEFORE_AT = /[\s(\[{"',;:]/;
const TOKEN_TERMINATOR = /[\s)\]}",;:]/;
const CLOSING_PUNCTUATION = /^[)\]}.,;:!?]/;
const TRAILING_SENTENCE_PUNCTUATION = /[.,;:!?]+$/;

export function findFileMention(text: string, caret: number): ActiveFileMention | null {
  if (!text || caret < 0 || caret > text.length) return null;

  let index = caret - 1;
  while (index >= 0) {
    const ch = text[index];
    if (ch === '@') {
      if (index > 0 && !BOUNDARY_BEFORE_AT.test(text[index - 1])) {
        return null;
      }
      const query = text.slice(index + 1, caret);
      if (/\s/.test(query) || query.includes('@')) return null;

      let end = caret;
      while (end < text.length && !TOKEN_TERMINATOR.test(text[end])) {
        end++;
      }
      return { start: index, end, query };
    }
    if (/\s/.test(ch)) return null;
    index--;
  }
  return null;
}

export function formatFileMention(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return /\s/.test(normalized) ? `@"${normalized}"` : `@${normalized}`;
}

export function applyFileMention(
  text: string,
  mention: ActiveFileMention,
  filePath: string,
): { text: string; caret: number } {
  const formatted = formatFileMention(filePath);
  const before = text.slice(0, mention.start);
  const after = text.slice(mention.end);
  const nextChar = after[0] ?? '';

  if (nextChar === ' ' || nextChar === '\t') {
    return {
      text: `${before}${formatted}${after}`,
      caret: before.length + formatted.length + 1,
    };
  }
  if (CLOSING_PUNCTUATION.test(nextChar)) {
    return {
      text: `${before}${formatted}${after}`,
      caret: before.length + formatted.length,
    };
  }
  return {
    text: `${before}${formatted} ${after}`,
    caret: before.length + formatted.length + 1,
  };
}

const FILE_MENTION_PATTERN = /@"([^"\r\n]+)"|@((?:[^\s@)\]}",;:]*\/[^\s@)\]}",;:]+)|(?:[^\s@)\]}",;:]+\.[A-Za-z0-9]{1,10}))/g;

export function parseFileMentions(text: string): MessageSegment[] {
  if (!text || !text.includes('@')) return [{ type: 'text', value: text }];

  const segments: MessageSegment[] = [];
  let lastIndex = 0;
  FILE_MENTION_PATTERN.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = FILE_MENTION_PATTERN.exec(text)) !== null) {
    const start = match.index;
    if (start > 0 && !BOUNDARY_BEFORE_AT.test(text[start - 1])) {
      continue;
    }

    const quotedPath = match[1];
    const unquotedRaw = match[2];
    let raw = match[0];
    let filePath = quotedPath ?? unquotedRaw ?? '';

    if (!quotedPath && unquotedRaw) {
      const stripped = unquotedRaw.replace(TRAILING_SENTENCE_PUNCTUATION, '');
      if (!stripped || (!stripped.includes('/') && !/\.[A-Za-z0-9]{1,10}$/.test(stripped))) {
        continue;
      }
      filePath = stripped;
      raw = `@${stripped}`;
    }

    if (start > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, start) });
    }
    segments.push({ type: 'mention', raw, path: filePath });
    lastIndex = start + raw.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments.length ? segments : [{ type: 'text', value: text }];
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/gi;
const QUOTED_AT_PATTERN = /(^|[\s([{"'`])(@(?:"[^"\r\n]+"|'[^'\r\n]+'))/g;
const TOKEN_PATTERN =
  /(^|[\s([{"'`])(file:\/\/[^\s<>"'`)\]]+|@[A-Za-z0-9._\\/:-]+(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?|[A-Za-z]:[\\/][^\s<>"'`)\]]+|(?:\.{1,2}[\\/]|\/|[A-Za-z0-9._-]+[\\/])[A-Za-z0-9._@\\/:-]+(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?|(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+|\.(?:gitignore|gitattributes|editorconfig|env(?:\.[A-Za-z0-9_-]+)?|npmrc|prettierrc|eslintrc(?:\.[a-z]+)?)|Dockerfile|Makefile)(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?)/g;

const TRAILING_PUNCTUATION = /[.,;:!?\])}"'`]+$/;

function trimCandidate(raw: string): string {
  if (raw.startsWith('@"') || raw.startsWith("@'")) return raw;
  let value = raw;
  while (TRAILING_PUNCTUATION.test(value)) {
    const trimmed = value.replace(TRAILING_PUNCTUATION, '');
    if (!trimmed || trimmed === value) break;
    value = trimmed;
  }
  return value;
}

function collectUrlRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function overlapsRange(start: number, end: number, ranges: [number, number][]): boolean {
  for (const [rangeStart, rangeEnd] of ranges) {
    if (start < rangeEnd && end > rangeStart) return true;
  }
  return false;
}

type RawMatch = { start: number; end: number; candidate: string };

function findCandidateMatches(text: string): RawMatch[] {
  if (!text) return [];
  const urlRanges = collectUrlRanges(text);
  const found: RawMatch[] = [];
  const occupied: [number, number][] = [...urlRanges];

  QUOTED_AT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QUOTED_AT_PATTERN.exec(text)) !== null) {
    const prefix = match[1];
    const token = match[2];
    const start = match.index + prefix.length;
    const end = start + token.length;
    if (!overlapsRange(start, end, occupied)) {
      found.push({ start, end, candidate: token });
      occupied.push([start, end]);
    }
  }

  TOKEN_PATTERN.lastIndex = 0;
  while ((match = TOKEN_PATTERN.exec(text)) !== null) {
    const prefix = match[1];
    const rawToken = match[2];
    const token = trimCandidate(rawToken);
    if (!token || token === '@') continue;
    const start = match.index + prefix.length;
    const end = start + token.length;
    if (overlapsRange(start, end, occupied)) continue;
    if (!token.startsWith('@') && !token.includes('/') && !token.includes('\\') && /^v?\d+(?:\.\d+)+$/i.test(token)) {
      continue;
    }
    found.push({ start, end, candidate: token });
    occupied.push([start, end]);
  }

  found.sort((a, b) => a.start - b.start);
  return found;
}

export function extractFileMentionCandidates(text: string): string[] {
  const matches = findCandidateMatches(text);
  const unique = new Set<string>();
  for (const item of matches) {
    unique.add(item.candidate);
  }
  return Array.from(unique);
}

export function segmentFileMentions(
  text: string,
  resolved: Record<string, CodeFileTarget>,
): FileMentionSegment[] {
  if (!text) return [];
  const keys = Object.keys(resolved);
  if (!keys.length) return [{ kind: 'text', value: text }];

  const matches = findCandidateMatches(text).filter(item => Object.hasOwn(resolved, item.candidate));
  if (!matches.length) return [{ kind: 'text', value: text }];

  const segments: FileMentionSegment[] = [];
  let cursor = 0;
  for (const item of matches) {
    if (item.start > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, item.start) });
    }
    segments.push({
      kind: 'file',
      value: text.slice(item.start, item.end),
      candidate: item.candidate,
      target: resolved[item.candidate],
    });
    cursor = item.end;
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', value: text.slice(cursor) });
  }
  return segments;
}

export function formatCodeFileTarget(target: CodeFileTarget): string {
  if (!target.line) return target.path;
  if (target.endLine && target.endLine > target.line) {
    return `${target.path}:${target.line}-${target.endLine}`;
  }
  if (target.column && target.column > 1) {
    return `${target.path}:${target.line}:${target.column}`;
  }
  return `${target.path}:${target.line}`;
}
