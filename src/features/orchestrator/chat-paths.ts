import type { CodeFileTarget } from '../../../shared/ipc';

export interface DisplayPathInfo {
  name: string;
  dir: string;
  compact: string;
  relative: string;
  full: string;
  lineLabel: string;
  isExternal: boolean;
  isAbsolute: boolean;
}

export interface FileMentionDisplay {
  name: string;
  dir: string;
  lineLabel: string;
  compact: string;
  title: string;
}

export interface TextPathMatch {
  start: number;
  end: number;
  raw: string;
}

const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/i;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const WINDOWS_ENCODED_DRIVE_PATTERN = /^[a-zA-Z]:%5c/i;
const POSIX_DEEP_ABS_PATTERN = /^\/(?:Users|home|var|tmp|opt|mnt|root|private|worktrees|etc|usr)\//;
const HASH_LINE_REF = /#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?$/i;
const COLON_LINE_REF = /:(\d+)(?::(\d+))?(?:-(\d+))?$/;
const WORKTREE_ROOT_PATTERN = /(?:^|\/)\.?worktrees\/[^/]+\/[^/]+\/(.+)$/i;
const CODE_ROOT_PATTERN = /(?:^|\/)((?:src|tests|test|electron|shared|docs|scripts|packages|apps|openspec|assets|public)\/.+)$/i;
const NOISE_SEGMENTS = new Set([
  'users', 'home', 'appdata', 'roaming', 'local', 'temp', 'tmp', 'var', 'opt', 'mnt', 'root', 'private',
]);
const TRAILING_PUNCTUATION = /[.,;:!?)\]}"'`]+$/;
const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/gi;
const MARKDOWN_LINK_DEST_PATTERN = /\]\(([^)\s]+)\)/g;
const RAW_PATH_CORE_PATTERN =
  /(file:\/\/[^\s<>"'`)\]]+|[A-Za-z]:[\\/][^\s<>"'`)\]]+|\/(?:Users|home|var|tmp|opt|mnt|root|private)\/[^\s<>"'`)\]]+)/g;

function safeDecode(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSlashes(value: string): string {
  let normalized = value.replace(/\\/g, '/');
  if (/^\/[a-zA-Z]:\//.test(normalized)) {
    normalized = normalized.slice(1);
  }
  const isUnc = normalized.startsWith('//');
  normalized = normalized.replace(/\/{2,}/g, '/');
  return isUnc ? '/' + normalized : normalized;
}

function formatLineLabel(line?: number, column?: number, endLine?: number): string {
  if (!line || line <= 0) return '';
  if (endLine && endLine > line) return `:${line}-${endLine}`;
  if (column && column > 0) return `:${line}:${column}`;
  return `:${line}`;
}

function extractLineSuffix(value: string): { pathPart: string; lineLabel: string } {
  const hashMatch = value.match(HASH_LINE_REF);
  if (hashMatch && hashMatch.index !== undefined) {
    const line = Number(hashMatch[1]);
    const column = hashMatch[2] ? Number(hashMatch[2]) : undefined;
    const endLine = hashMatch[3] ? Number(hashMatch[3]) : undefined;
    return {
      pathPart: value.slice(0, hashMatch.index),
      lineLabel: formatLineLabel(line, column, endLine),
    };
  }
  const colonMatch = value.match(COLON_LINE_REF);
  if (colonMatch && colonMatch.index !== undefined && colonMatch.index > 2) {
    const line = Number(colonMatch[1]);
    const column = colonMatch[2] ? Number(colonMatch[2]) : undefined;
    const endLine = colonMatch[3] ? Number(colonMatch[3]) : undefined;
    return {
      pathPart: value.slice(0, colonMatch.index),
      lineLabel: formatLineLabel(line, column, endLine),
    };
  }
  return { pathPart: value, lineLabel: '' };
}

function parseRawPath(rawPath: string): { pathPart: string; lineLabel: string } {
  let trimmed = rawPath.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const hashRef = parsed.hash ? extractLineSuffix(parsed.hash).lineLabel : '';
      let pathname = safeDecode(parsed.pathname || '');
      if (parsed.host && parsed.host.toLowerCase() !== 'localhost') {
        pathname = /^[a-zA-Z]:$/.test(parsed.host) ? `${parsed.host}${pathname}` : `//${parsed.host}${pathname}`;
      }
      const normalized = normalizeSlashes(pathname);
      const fromPath = extractLineSuffix(normalized);
      return {
        pathPart: fromPath.pathPart,
        lineLabel: hashRef || fromPath.lineLabel,
      };
    } catch {
      const strippedScheme = trimmed.replace(/^file:\/\//i, '');
      return extractLineSuffix(normalizeSlashes(safeDecode(strippedScheme)));
    }
  }
  return extractLineSuffix(normalizeSlashes(safeDecode(trimmed)));
}

function normalizeProjectRoot(project?: string): string {
  if (!project) return '';
  let normalized = normalizeSlashes(project.trim());
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isAbsoluteNormalized(pathValue: string): boolean {
  return /^[a-zA-Z]:\//.test(pathValue) || pathValue.startsWith('/');
}

function splitSegments(pathValue: string): string[] {
  const withoutDrive = pathValue.replace(/^[a-zA-Z]:\//, '');
  return withoutDrive.split('/').filter(Boolean);
}

function shortenExternalPath(pathWithoutLine: string): { shortened: string; name: string; dir: string } {
  const clean = pathWithoutLine.length > 1 && pathWithoutLine.endsWith('/')
    ? pathWithoutLine.slice(0, -1)
    : pathWithoutLine;

  const worktreeMatch = clean.match(WORKTREE_ROOT_PATTERN);
  const codeMatch = !worktreeMatch ? clean.match(CODE_ROOT_PATTERN) : null;
  const repoRelative = worktreeMatch?.[1] ?? codeMatch?.[1];

  if (repoRelative) {
    const segments = repoRelative.split('/').filter(Boolean);
    const name = segments.at(-1) ?? repoRelative;
    const relDir = segments.slice(0, -1).join('/');
    return {
      shortened: `…/${repoRelative}`,
      name,
      dir: relDir ? `…/${relDir}` : '…',
    };
  }

  const segments = splitSegments(clean);
  if (!segments.length) {
    return { shortened: clean, name: clean, dir: '' };
  }
  if (segments.length === 1) {
    return { shortened: `…/${segments[0]}`, name: segments[0], dir: '…' };
  }

  let take = 2;
  if (segments.length >= 3) {
    const thirdFromLast = segments[segments.length - 3];
    const threeCandidate = segments.slice(-3).join('/');
    if (!NOISE_SEGMENTS.has(thirdFromLast.toLowerCase()) && threeCandidate.length <= 44) {
      take = 3;
    }
  }
  const kept = segments.slice(-take);
  const name = kept.at(-1)!;
  const dirParts = kept.slice(0, -1);
  return {
    shortened: `…/${kept.join('/')}`,
    name,
    dir: dirParts.length ? `…/${dirParts.join('/')}` : '…',
  };
}

export function formatDisplayPath(rawPath: string, project?: string): DisplayPathInfo {
  const { pathPart, lineLabel } = parseRawPath(rawPath);
  const isTrailingSlash = pathPart.length > 1 && pathPart.endsWith('/') && !/^[a-zA-Z]:\/$/.test(pathPart);
  const cleanPath = isTrailingSlash ? pathPart.slice(0, -1) : pathPart;
  const isAbsolute = isAbsoluteNormalized(cleanPath);
  const full = `${cleanPath}${lineLabel}`;
  const projectRoot = normalizeProjectRoot(project);

  if (projectRoot && isAbsolute) {
    const caseInsensitive = /^[a-zA-Z]:\//.test(cleanPath) || /^[a-zA-Z]:\//.test(projectRoot);
    const comparePath = caseInsensitive ? cleanPath.toLowerCase() : cleanPath;
    const compareRoot = caseInsensitive ? projectRoot.toLowerCase() : projectRoot;

    if (comparePath === compareRoot || comparePath.startsWith(compareRoot + '/')) {
      const relative = comparePath === compareRoot ? '.' : cleanPath.slice(projectRoot.length + 1);
      const segments = relative === '.' ? [] : relative.split('/').filter(Boolean);
      const name = segments.at(-1) ?? (projectRoot.split('/').filter(Boolean).at(-1) || '.');
      const dir = segments.slice(0, -1).join('/');
      return {
        name,
        dir,
        compact: `${relative}${lineLabel}`,
        relative,
        full,
        lineLabel,
        isExternal: false,
        isAbsolute: true,
      };
    }
  }

  if (isAbsolute) {
    const { shortened, name, dir } = shortenExternalPath(cleanPath);
    return {
      name,
      dir,
      compact: `${shortened}${lineLabel}`,
      relative: '',
      full,
      lineLabel,
      isExternal: true,
      isAbsolute: true,
    };
  }

  const relativeClean = cleanPath.replace(/^\.\//, '') || cleanPath;
  const segments = relativeClean.split('/').filter(Boolean);
  const name = segments.at(-1) ?? relativeClean;
  const dir = segments.slice(0, -1).join('/');
  return {
    name,
    dir,
    compact: `${relativeClean}${lineLabel}`,
    relative: relativeClean,
    full,
    lineLabel,
    isExternal: false,
    isAbsolute: false,
  };
}

function collectExcludedRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  MARKDOWN_LINK_DEST_PATTERN.lastIndex = 0;
  while ((match = MARKDOWN_LINK_DEST_PATTERN.exec(text)) !== null) {
    const destStart = match.index + 2;
    const destEnd = destStart + match[1].length;
    ranges.push([destStart, destEnd]);
  }
  return ranges;
}

function overlapsAny(start: number, end: number, ranges: [number, number][]): boolean {
  for (const [rStart, rEnd] of ranges) {
    if (start < rEnd && end > rStart) return true;
  }
  return false;
}

function trimTrailingPunctuation(token: string): { core: string; trailing: string } {
  let core = token;
  while (TRAILING_PUNCTUATION.test(core)) {
    const next = core.replace(TRAILING_PUNCTUATION, '');
    if (!next || next === core) break;
    core = next;
  }
  return { core, trailing: token.slice(core.length) };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findRawPathMatches(
  text: string,
  project?: string,
  occupiedRanges: [number, number][] = [],
): TextPathMatch[] {
  if (!text) return [];
  const excluded = [...collectExcludedRanges(text), ...occupiedRanges];
  const matches: TextPathMatch[] = [];

  const scanPattern = (pattern: RegExp) => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const start = match.index;
      if (start > 0 && !/[\s([{"'`=:,;]/.test(text[start - 1])) continue;
      const { core } = trimTrailingPunctuation(match[0]);
      if (!core) continue;
      const end = start + core.length;
      if (overlapsAny(start, end, excluded)) continue;
      matches.push({ start, end, raw: core });
      excluded.push([start, end]);
    }
  };

  scanPattern(RAW_PATH_CORE_PATTERN);

  const projectRoot = normalizeProjectRoot(project);
  if (projectRoot.startsWith('/') && projectRoot.split('/').filter(Boolean).length >= 2) {
    const projectRegex = new RegExp(`${escapeRegex(projectRoot)}(?:/[^\\s<>"'\`)\\]]*)?`, 'g');
    scanPattern(projectRegex);
  }

  matches.sort((a, b) => a.start - b.start);
  return matches;
}

export function shortenPathsInText(text: string, project?: string): string {
  if (!text) return text;
  const matches = findRawPathMatches(text, project);
  if (!matches.length) return text;

  let cursor = 0;
  let result = '';
  for (const item of matches) {
    if (item.start > cursor) result += text.slice(cursor, item.start);
    result += formatDisplayPath(item.raw, project).compact;
    cursor = item.end;
  }
  if (cursor < text.length) result += text.slice(cursor);
  return result;
}

export function isFileLikeHref(href?: string): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || /^[\\/]{2}/.test(trimmed)) return false;
  if (/^(?:https?|mailto|tel|javascript|data|blob):/i.test(trimmed)) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (WINDOWS_DRIVE_PATTERN.test(trimmed) || WINDOWS_ENCODED_DRIVE_PATTERN.test(trimmed)) return true;
  const withoutLine = trimmed.replace(HASH_LINE_REF, '').replace(COLON_LINE_REF, '');
  if (SCHEME_PATTERN.test(withoutLine)) return false;
  return true;
}

export function isRawPathLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (WINDOWS_DRIVE_PATTERN.test(trimmed)) return true;
  if (POSIX_DEEP_ABS_PATTERN.test(trimmed)) return true;
  if (trimmed.startsWith('/') && trimmed.split('/').filter(Boolean).length >= 3) return true;
  return false;
}

export function formatFileMentionDisplay(
  rawValue: string,
  target: CodeFileTarget,
  project?: string,
): FileMentionDisplay {
  const targetDisplay = formatDisplayPath(target.path, project);
  const rawDisplay = formatDisplayPath(rawValue.replace(/^@/, ''), project);
  const lineLabel = formatLineLabel(target.line, target.column, target.endLine) || rawDisplay.lineLabel;
  const basePath = targetDisplay.relative || targetDisplay.compact;
  const compact = `${basePath}${lineLabel}`;
  return {
    name: targetDisplay.name,
    dir: targetDisplay.dir,
    lineLabel,
    compact,
    title: compact,
  };
}
