const fs = require('node:fs/promises');
const path = require('node:path');

const BOT_TOKEN_PATTERN = /bot\d+:[\w-]+/gi;
// `\\host`, `//host`, `\\?\`, `\\.\` (Windows trata como rede/dispositivo).
const NETWORK_PATH_PATTERN = /^[\\/]{2}/;
const FILE_URL_WITH_HOST_PATTERN = /^file:(?:\\|\/){2}(?!\/|localhost\/|[A-Za-z]:)/i;

/** Remove o token do bot de qualquer texto (mensagens de erro, logs). */
function redactToken(value) {
  return String(value ?? '').replace(BOT_TOKEN_PATTERN, 'bot***');
}

/** Mensagem de erro segura para chat e logs. */
function safeErrorMessage(error) {
  return redactToken(error?.description || error?.message || error || '');
}

/** Caminhos UNC/SMB e `file://host/...` nunca devem tocar o filesystem. */
function isNetworkPath(value) {
  const text = String(value ?? '').trim();
  return NETWORK_PATH_PATTERN.test(text) || FILE_URL_WITH_HOST_PATTERN.test(text);
}

function normalizeForCompare(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isInside(root, target) {
  const relative = path.relative(normalizeForCompare(root), normalizeForCompare(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function realpathOrNull(target) {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

/**
 * Lê o corpo da resposta em stream e aborta assim que passa de `maxBytes`.
 * Cai para `arrayBuffer()` quando o corpo não é um stream.
 */
async function readBodyWithLimit(response, maxBytes, createTooLargeError) {
  const body = response?.body;
  if (!body || typeof body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw createTooLargeError();
    return buffer;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw createTooLargeError();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

module.exports = {
  redactToken,
  safeErrorMessage,
  isNetworkPath,
  normalizeForCompare,
  isInside,
  realpathOrNull,
  readBodyWithLimit,
};
