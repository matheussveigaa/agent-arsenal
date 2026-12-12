export const SESSION_TITLE_LIMIT = 56;

function singleLine(text) {
  return text.replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim();
}

export function summarizeSessionTitle(text) {
  const line = text.trim().split(/\r?\n/u).find(part => part.trim()) ?? '';
  const clean = singleLine(line
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gu, '$1')
    .replace(/https?:\/\/\S+/giu, '')
    .replace(/^(?:#{1,6}|[-*>]+|\d+[.)])\s+/u, ''));
  const firstIdea = clean.split(/[.!?]\s+|[;,]\s+|\s+[–—]\s+/u)[0].trim();
  const idea = firstIdea.length >= 12 ? firstIdea : clean;
  const characters = Array.from(idea);
  if (characters.length <= SESSION_TITLE_LIMIT) return idea;
  const clipped = characters.slice(0, SESSION_TITLE_LIMIT - 1).join('');
  const lastSpace = clipped.lastIndexOf(' ');
  return (lastSpace >= SESSION_TITLE_LIMIT / 2 && characters[SESSION_TITLE_LIMIT - 1] !== ' '
    ? clipped.slice(0, lastSpace) : clipped.trimEnd()) + '…';
}

export function normalizeCustomSessionTitle(text) {
  if (typeof text !== 'string') return '';
  const title = singleLine(text);
  return Array.from(title).length <= SESSION_TITLE_LIMIT ? title : '';
}
