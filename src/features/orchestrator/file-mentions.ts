import { useEffect, useMemo, useRef, useState } from 'react';
import type { CodeFileTarget } from '../../../shared/ipc';

export type FileMentionSegment =
  | { kind: 'text'; value: string }
  | { kind: 'file'; value: string; candidate: string; target: CodeFileTarget };

export type AtMentionMatch = {
  start: number;
  end: number;
  query: string;
};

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
    // Skip pure version-like numbers such as 1.2 or 0.5.14 unless prefixed with @ or containing slash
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

export function detectAtMention(text: string, cursorPos: number): AtMentionMatch | null {
  if (!text || cursorPos <= 0 || cursorPos > text.length) return null;
  const before = text.slice(0, cursorPos);
  const match = before.match(/(?:^|[\s([{"'`])@([^\s@"'`<>()[\]{}]*)$/);
  if (!match) return null;
  const query = match[1];
  const atIndex = cursorPos - query.length - 1;
  return { start: atIndex, end: cursorPos, query };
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

export function useResolvedFileMentions(
  project: string | null | undefined,
  candidates: string[],
  debounceMs = 0,
): Record<string, CodeFileTarget> {
  const key = useMemo(() => candidates.join('\0'), [candidates]);
  const [resolved, setResolved] = useState<Record<string, CodeFileTarget>>({});
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!project || !candidates.length) {
      setResolved(previous => (Object.keys(previous).length ? {} : previous));
      return;
    }
    const requestId = ++requestIdRef.current;
    let cancelled = false;
    const run = () => {
      if (!window.arsenal?.resolveWorkspaceFiles) return;
      void window.arsenal.resolveWorkspaceFiles(project, candidates)
        .then(result => {
          if (!cancelled && requestId === requestIdRef.current) {
            setResolved(result || {});
          }
        })
        .catch(() => {
          if (!cancelled && requestId === requestIdRef.current) {
            setResolved({});
          }
        });
    };
    if (debounceMs > 0) {
      const timer = window.setTimeout(run, debounceMs);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }
    run();
    return () => {
      cancelled = true;
    };
  }, [project, key, debounceMs]);

  return resolved;
}
