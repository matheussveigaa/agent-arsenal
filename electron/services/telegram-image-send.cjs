const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { InputFile } = require('grammy');
const {
  isNetworkPath, isInside, normalizeForCompare, realpathOrNull, safeErrorMessage,
} = require('./telegram-security.cjs');

// Limites da Bot API para sendPhoto/sendDocument.
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const DOCUMENT_MAX_BYTES = 50 * 1024 * 1024;
const PHOTO_MAX_DIMENSION_SUM = 10000;
const PHOTO_MAX_RATIO = 20;
const CAPTION_LIMIT = 1024;
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_REFERENCES = 12;
const RETRY_AFTER_MAX_SECONDS = 5;
const SENT_REGISTRY_LIMIT = 500;

// Pastas e arquivos que nunca devem ser enviados ao chat, mesmo dentro do projeto.
const BLOCKED_SEGMENTS = new Set([
  '.git', 'node_modules', '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', '.npm', '.gcloud', '.config',
]);
const BLOCKED_NAME = /(?:^|[\W_])(?:credentials?|secrets?|id_rsa|id_ed25519|private[-_]?key|\.env)(?:[\W_]|$)/i;

const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/i;
const PHOTO_EXTENSION = /\.(?:png|jpe?g|webp)$/i;
const PHOTO_FALLBACK_ERROR = /PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_SAVE_FILE_INVALID|PHOTO_EXT_INVALID|wrong file|too big|dimensions|photo/i;

const MARKDOWN_TARGET = /(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const BARE_PATH = /(?<![\w`(\[/\\.:-])((?:file:\/\/\/?)?(?:[A-Za-z]:[\\/]|[\\/]|\.{1,2}[\\/])?[^\s`"'<>()\[\]|*?]+?\.(?:png|jpe?g|webp|gif))(?![\w])/gi;

function cleanReference(raw) {
  let value = String(raw || '').trim().replace(/^<|>$/g, '');
  if (!value || /^(?:https?|data|ftp):/i.test(value) || isNetworkPath(value)) return '';
  value = value.replace(/[?#].*$/, '');
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      return '';
    }
  } else {
    try {
      value = decodeURIComponent(value);
    } catch {
      // mantém o valor original quando não há escapes válidos
    }
  }
  if (isNetworkPath(value)) return '';
  return IMAGE_EXTENSION.test(value) ? value : '';
}

/** Lista caminhos de imagem citados no texto do agente (markdown, código inline ou caminho solto). */
function extractImageReferences(text) {
  const found = new Map();
  const add = (raw, alt = '') => {
    const ref = cleanReference(raw);
    if (!ref || found.size >= MAX_REFERENCES) return;
    const current = found.get(ref);
    if (!current || (!current.alt && alt)) found.set(ref, { ref, alt: alt.trim() });
  };
  let remaining = String(text ?? '');
  for (const match of remaining.matchAll(MARKDOWN_TARGET)) add(match[3], match[2]);
  remaining = remaining.replace(MARKDOWN_TARGET, ' ');
  for (const match of remaining.matchAll(INLINE_CODE)) add(match[1]);
  remaining = remaining.replace(INLINE_CODE, ' ');
  for (const match of remaining.matchAll(BARE_PATH)) add(match[1]);
  return [...found.values()];
}

function isBlockedPath(relativePath) {
  const parts = relativePath.split(/[\/]+/).filter(Boolean);
  return parts.some(part => BLOCKED_SEGMENTS.has(part.toLowerCase())) || BLOCKED_NAME.test(parts.at(-1) || '');
}

/** Resolve o caminho citado e só aceita arquivos reais dentro do projeto (ou de `extraRoots` explícitas). */
async function resolveImageFile(ref, { projectDir, extraRoots = [] }) {
  if (!projectDir || isNetworkPath(ref)) return null;
  const absolute = path.isAbsolute(ref) ? ref : path.resolve(projectDir, ref);
  if (isNetworkPath(absolute)) return null;
  const real = await realpathOrNull(absolute);
  if (!real) return null;
  const projectReal = await realpathOrNull(projectDir);
  const extraReal = (await Promise.all(extraRoots.map(realpathOrNull))).filter(Boolean);
  const insideProject = Boolean(projectReal) && isInside(projectReal, real);
  if (!insideProject && !extraReal.some(root => isInside(root, real))) return null;
  const relativePath = insideProject
    ? path.relative(projectReal, real).split(path.sep).join('/')
    : path.basename(real);
  if (insideProject && isBlockedPath(relativePath)) return null;
  const stat = await fs.stat(real).catch(() => null);
  if (!stat?.isFile() || stat.size <= 0) return null;
  return { path: real, size: stat.size, mtimeMs: stat.mtimeMs, relativePath };
}

function readPngSize(bytes) {
  if (bytes.length < 24 || bytes.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function readJpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue; }
    const marker = bytes[offset + 1];
    if (marker === 0xff) { offset += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return null;
}

function readWebpSize(bytes) {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return null;
  const format = bytes.toString('ascii', 12, 16);
  if (format === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
  if (format === 'VP8L') {
    const bits = bytes.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  if (format === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  return null;
}

function readImageSize(bytes) {
  return readPngSize(bytes) || readJpegSize(bytes) || readWebpSize(bytes);
}

/** Decide entre foto (compressível, até 10 MB) e documento (original, até 50 MB). */
function chooseSendMode({ filePath, size, dimensions }) {
  if (size > DOCUMENT_MAX_BYTES) return 'skip';
  if (!PHOTO_EXTENSION.test(filePath) || size > PHOTO_MAX_BYTES) return 'document';
  if (!dimensions) return 'photo';
  const { width, height } = dimensions;
  if (!width || !height) return 'photo';
  if (width + height > PHOTO_MAX_DIMENSION_SUM || Math.max(width / height, height / width) > PHOTO_MAX_RATIO) return 'document';
  return 'photo';
}

function retryAfterSeconds(error) {
  if ((error?.error_code ?? error?.code) !== 429) return null;
  const value = Number(error?.parameters?.retry_after);
  return Number.isFinite(value) && value >= 0 ? value : 1;
}

/** Repete uma única vez após 429 quando a espera é curta; caso contrário propaga o erro. */
async function withRateLimitRetry(task, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  try {
    return await task();
  } catch (error) {
    const wait = retryAfterSeconds(error);
    if (wait === null || wait > RETRY_AFTER_MAX_SECONDS) throw error;
    await sleep(wait * 1000 + 100);
    return task();
  }
}

function escapeCaptionHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildCaption(relativePath, alt) {
  const label = alt && alt !== path.basename(relativePath) ? ` — ${escapeCaptionHtml(alt)}` : '';
  const caption = `🖼️ <code>${escapeCaptionHtml(relativePath)}</code>${label}`;
  return caption.length > CAPTION_LIMIT ? `🖼️ <code>${escapeCaptionHtml(path.basename(relativePath))}</code>` : caption;
}

function threadExtra(threadId, extra) {
  return Number.isInteger(threadId) && threadId > 1 ? { ...extra, message_thread_id: threadId } : extra;
}

/** Envia uma imagem ao chat/tópico via sendPhoto, com fallback para sendDocument. */
async function sendImageFile({ api, chatId, threadId, file, alt = '', sleep }) {
  if (Number.isFinite(file.size) && file.size > DOCUMENT_MAX_BYTES) return { ok: false, mode: 'skip', reason: 'too-large' };
  const bytes = await fs.readFile(file.path);
  const mode = chooseSendMode({ filePath: file.path, size: bytes.length, dimensions: readImageSize(bytes) });
  if (mode === 'skip') return { ok: false, mode, reason: 'too-large' };
  const options = threadExtra(threadId, { caption: buildCaption(file.relativePath, alt), parse_mode: 'HTML' });
  const upload = () => new InputFile(bytes, path.basename(file.path));
  const asDocument = () => withRateLimitRetry(
    () => api.sendDocument(chatId, upload(), { ...options, disable_content_type_detection: true }),
    { sleep },
  );
  if (mode === 'document') {
    await asDocument();
    return { ok: true, mode };
  }
  try {
    await withRateLimitRetry(() => api.sendPhoto(chatId, upload(), options), { sleep });
    return { ok: true, mode };
  } catch (error) {
    if (!PHOTO_FALLBACK_ERROR.test(String(error?.description || error?.message || ''))) throw error;
    await asDocument();
    return { ok: true, mode: 'document' };
  }
}

function rememberSent(registry, key) {
  registry.add(key);
  if (registry.size > SENT_REGISTRY_LIMIT) registry.delete(registry.values().next().value);
}

/**
 * Envia ao tópico as imagens citadas no texto do agente. Nunca lança: falhas viram `failed`.
 * `sentRegistry` evita reenviar o mesmo arquivo (mesmo mtime) na mesma sessão.
 */
async function sendReferencedImages({
  api, chatId, threadId, text, projectDir, sessionId = '', sentRegistry = new Set(), maxImages = MAX_IMAGES_PER_MESSAGE, sleep, extraRoots = undefined,
}) {
  const result = { sent: [], skipped: [], failed: [] };
  const references = extractImageReferences(text);
  for (const reference of references) {
    const file = await resolveImageFile(reference.ref, { projectDir, extraRoots }).catch(() => null);
    if (!file) continue;
    const key = `${sessionId}|${normalizeForCompare(file.path)}|${file.mtimeMs}|${chatId}|${threadId ?? ''}`;
    if (sentRegistry.has(key)) continue;
    if (result.sent.length >= maxImages) {
      result.skipped.push(file.relativePath);
      continue;
    }
    try {
      const outcome = await sendImageFile({ api, chatId, threadId, file, alt: reference.alt, sleep });
      if (outcome.ok) {
        rememberSent(sentRegistry, key);
        result.sent.push({ path: file.relativePath, mode: outcome.mode });
      } else {
        result.skipped.push(file.relativePath);
      }
    } catch (error) {
      result.failed.push({ path: file.relativePath, error: safeErrorMessage(error) });
    }
  }
  return result;
}

module.exports = {
  PHOTO_MAX_BYTES,
  DOCUMENT_MAX_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  extractImageReferences,
  resolveImageFile,
  isBlockedPath,
  readImageSize,
  chooseSendMode,
  withRateLimitRetry,
  sendImageFile,
  sendReferencedImages,
};
