const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');

// Histórico de conversa em um arquivo `.chat.json` que continua sendo um array JSON válido,
// mas com uma entrada por linha. Isso permite anexar no fim e ler apenas a cauda, sem reler
// nem regravar o histórico inteiro:
//
//   [\n
//   {"seq":1,...},\n
//   {"seq":2,...}\n
//   ]
//
// Entradas alteradas depois de salvas são anexadas de novo com `_u: 1` (a última vence).
// Arquivos antigos (array em uma linha só) são convertidos na primeira leitura.
const HEAD = '[\n';
const TAIL = '\n]';
const EMPTY_FILE_BYTES = 3;
const CHUNK_BYTES = 128 * 1024;
const DEFAULT_TAIL_BYTES = 48 * 1024 * 1024;
const DEFAULT_TAIL_ENTRIES = 321;

function parseLine(line) {
  let text = line.trim();
  if (!text || text === '[' || text === ']') return null;
  if (text.endsWith(',')) text = text.slice(0, -1);
  if (!text.startsWith('{')) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function stripMarker(entry) {
  if (!entry || !Object.hasOwn(entry, '_u')) return entry;
  const { _u, ...rest } = entry;
  return rest;
}

function compose(entries) {
  return entries.length ? HEAD + entries.map(entry => JSON.stringify(entry)).join(',\n') + TAIL : '[' + TAIL;
}

/** Une linhas na ordem do arquivo: a última versão de cada `seq` vence. */
function mergeForward(values) {
  const bySeq = new Map();
  const loose = [];
  for (const value of values) {
    if (!Number.isSafeInteger(value?.seq)) { loose.push(stripMarker(value)); continue; }
    bySeq.set(value.seq, stripMarker(value));
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).concat(loose);
}

async function readBytes(handle, position, length) {
  const buffer = Buffer.alloc(length);
  await handle.read(buffer, 0, length, position);
  return buffer.toString('latin1');
}

function createChatStore({ replaceFile = fs.rename } = {}) {
  async function replaceWith(file, entries) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temporary, compose(entries), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    try { await replaceFile(temporary, file); }
    finally { await fs.rm(temporary, { force: true }).catch(console.warn); }
  }

  async function isAppendable(handle, size) {
    return size >= EMPTY_FILE_BYTES && await readBytes(handle, 0, 2) === HEAD
      && await readBytes(handle, size - 2, 2) === TAIL;
  }

  /** Lê tudo, aceitando o formato por linhas, o array antigo e arquivos truncados. */
  async function readAll(file) {
    let raw;
    try { raw = await fs.readFile(file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    if (!raw.trim()) return [];
    if (!raw.startsWith(HEAD)) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return mergeForward(parsed.filter(item => item && typeof item === 'object'));
      } catch { /* Cai para a leitura tolerante por linhas. */ }
    }
    return mergeForward(raw.split('\n').map(parseLine).filter(Boolean));
  }

  async function rewrite(file) {
    const entries = await readAll(file);
    await replaceWith(file, entries);
  }

  async function ensureAppendable(file) {
    let handle;
    try { handle = await fs.open(file, 'r'); } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    try {
      if (await isAppendable(handle, (await handle.stat()).size)) return true;
    } finally { await handle.close(); }
    await rewrite(file);
    return true;
  }

  /** Anexa itens `{ entry, update }`; `update` marca uma entrada que já estava salva. */
  async function append(file, items) {
    if (!items.length) return;
    const lines = items.map(({ entry, update }) => JSON.stringify(update ? { ...entry, _u: 1 } : entry));
    if (!await ensureAppendable(file)) {
      try {
        await fs.writeFile(file, HEAD + lines.join(',\n') + TAIL, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await ensureAppendable(file);
      }
    }
    const handle = await fs.open(file, 'r+');
    try {
      const { size } = await handle.stat();
      const content = Buffer.from((size === EMPTY_FILE_BYTES ? '' : ',') + '\n' + lines.join(',\n') + TAIL, 'utf8');
      await handle.write(content, 0, content.length, size - 2);
    } finally { await handle.close(); }
  }

  /**
   * Lê as entradas mais recentes com `seq < before` sem carregar o arquivo inteiro.
   * Retorna as entradas em ordem crescente e se o início do arquivo foi alcançado.
   */
  /** @param {string} file @param {{ before?: number, limit?: number, maxBytes?: number }} [options] */
  async function readTail(file, { before, limit = DEFAULT_TAIL_ENTRIES, maxBytes = DEFAULT_TAIL_BYTES } = {}) {
    let handle;
    for (let attempt = 0; !handle; attempt++) {
      try { handle = await fs.open(file, 'r'); } catch (error) {
        if (error.code === 'ENOENT') return { entries: [], complete: true };
        throw error;
      }
      if (attempt === 0 && !await isAppendable(handle, (await handle.stat()).size)) {
        // Formato antigo ou arquivo truncado: converte uma vez e lê de novo.
        await handle.close();
        handle = undefined;
        await rewrite(file);
      }
    }
    try {
      let position = (await handle.stat()).size;
      let carry = Buffer.alloc(0);
      let scanned = 0;
      const found = new Map();
      const updates = new Map();
      const consume = line => {
        const value = parseLine(line);
        if (!value || !Number.isSafeInteger(value.seq) || (before !== undefined && value.seq >= before)) return;
        if (value._u) {
          if (!updates.has(value.seq)) updates.set(value.seq, value);
        } else if (!found.has(value.seq)) {
          found.set(value.seq, updates.get(value.seq) ?? value);
        }
      };
      while (position > 0 && found.size < limit && scanned < maxBytes) {
        const length = Math.min(CHUNK_BYTES, position);
        position -= length;
        const chunk = Buffer.alloc(length);
        await handle.read(chunk, 0, length, position);
        scanned += length;
        const data = Buffer.concat([chunk, carry]);
        const firstBreak = data.indexOf(10);
        if (firstBreak === -1) { carry = data; continue; }
        carry = data.subarray(0, firstBreak);
        const lines = data.subarray(firstBreak + 1).toString('utf8').split('\n');
        for (let index = lines.length - 1; index >= 0; index--) consume(lines[index]);
      }
      if (position === 0 && carry.length) consume(carry.toString('utf8'));
      return {
        entries: [...found.values()].map(stripMarker).sort((a, b) => a.seq - b.seq),
        complete: position === 0,
      };
    } finally { await handle.close(); }
  }

  /** Remove versões antigas repetidas. Retorna o número de linhas descartadas. */
  async function compact(file) {
    let raw;
    try { raw = await fs.readFile(file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    const lines = raw.split('\n').filter(line => parseLine(line)).length;
    const entries = await readAll(file);
    if (lines <= entries.length && raw.startsWith(HEAD)) return 0;
    await replaceWith(file, entries);
    return Math.max(0, lines - entries.length);
  }

  return { append, readAll, readTail, compact, replaceAll: replaceWith };
}

module.exports = { createChatStore, compose };
