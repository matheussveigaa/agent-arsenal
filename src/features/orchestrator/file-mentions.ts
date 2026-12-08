export interface ActiveFileMention {
  start: number;
  end: number;
  query: string;
}

export type MessageSegment =
  | { type: 'text'; value: string }
  | { type: 'mention'; raw: string; path: string };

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
