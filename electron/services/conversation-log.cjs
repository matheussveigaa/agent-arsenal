const entryLimit = 320;
const textLimit = 256000;
const pageLimit = 16 * 1024 * 1024;
// Teto de memória por sessão: o que passa disso já está gravado em disco e é relido sob demanda.
const memoryEntryLimit = 3000;
const memoryEntryKeep = 2000;
const memoryByteLimit = 48 * 1024 * 1024;
const memoryByteKeep = 32 * 1024 * 1024;
const memoryMinEntries = 50;

function conversationLog(previous = [], { hasOlder = false, maxEntries = memoryEntryLimit, keepEntries = memoryEntryKeep } = {}) {
  const history = previous.filter(item => Number.isSafeInteger(item?.seq)
    && typeof item.kind === 'string' && typeof item.text === 'string');
  const sizes = new WeakMap();
  let seq = history.at(-1)?.seq ?? 0;
  let revision = seq;
  // Entradas carregadas do disco já estão salvas; só o que mudar depois precisa ser gravado.
  let flushedSeq = seq;
  const dirty = new Set();
  let olderEvicted = hasOlder;

  function measure(entry) {
    let size = sizes.get(entry);
    if (!size) {
      const { images, ...message } = entry;
      size = {
        text: Buffer.byteLength(JSON.stringify(message)) + 1,
        images: images?.length ? Buffer.byteLength(JSON.stringify(images)) + 10 : 0,
      };
      sizes.set(entry, size);
    }
    return size;
  }

  function page(before) {
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
      throw new Error('Posição inválida no histórico.');
    }
    const end = before === undefined ? history.length : history.findLastIndex(entry => entry.seq < before) + 1;
    let start = end;
    let textBytes = 2;
    let imageBytes = 0;
    while (start > 0 && end - start < entryLimit) {
      const size = measure(history[start - 1]);
      const nextText = textBytes + size.text;
      const nextImages = imageBytes + size.images;
      // Include an oversized entry on its own so every cursor can make progress.
      if (start < end && (nextText > textLimit || nextText + nextImages > pageLimit)) break;
      start--;
      textBytes = nextText;
      imageBytes = nextImages;
    }
    const cursor = start ? history[start].seq : olderEvicted && history.length ? history[0].seq : undefined;
    return { entries: history.slice(start, end), ...(cursor !== undefined ? { before: cursor } : {}) };
  }

  return {
    add({ kind, text, source = undefined, images = undefined, summary = undefined, file = undefined,
      checkpointId = undefined, checkpointPhase = undefined }) {
      if (typeof text !== 'string' || (!text.trim() && !images?.length)) return;
      const entry = {
        seq: ++seq,
        kind,
        text,
        source,
        ...(summary ? { summary } : {}),
        ...(file ? { file } : {}),
        ...(images?.length ? { images } : {}),
        ...(typeof checkpointId === 'string' && checkpointId ? { checkpointId } : {}),
        ...(checkpointPhase === 'before' || checkpointPhase === 'after' || checkpointPhase === 'pre-restore'
          ? { checkpointPhase } : {}),
      };
      history.push(entry);
      dirty.add(entry);
      revision++;
      return entry;
    },
    setCheckpoint(entry, checkpointId, checkpointPhase = undefined) {
      if (!entry || typeof checkpointId !== 'string' || !checkpointId) return false;
      entry.checkpointId = checkpointId;
      dirty.add(entry);
      if (checkpointPhase === 'before' || checkpointPhase === 'after' || checkpointPhase === 'pre-restore') {
        entry.checkpointPhase = checkpointPhase;
      }
      revision++;
      return true;
    },
    markDelivered(entry) {
      if (!entry || entry.delivered) return false;
      entry.delivered = true;
      dirty.add(entry);
      revision++;
      return true;
    },
    page,
    /** Entradas novas ou alteradas desde a última gravação; `update` marca as que já estavam salvas. */
    takeDirty() {
      const items = [...dirty].sort((a, b) => a.seq - b.seq).map(entry => ({ entry, update: entry.seq <= flushedSeq }));
      dirty.clear();
      for (const { entry } of items) flushedSeq = Math.max(flushedSeq, entry.seq);
      return items;
    },
    /** Devolve itens cuja gravação falhou para a próxima tentativa. */
    requeue(items) {
      for (const { entry, update } of items) {
        dirty.add(entry);
        if (!update) flushedSeq = Math.min(flushedSeq, entry.seq - 1);
      }
    },
    /**
     * Descarta da memória as entradas mais antigas já gravadas (nunca as pendentes de gravação nem handoffs não entregues).
     * O histórico em memória continua contíguo; o restante é lido do disco via `hasOlder()`.
     */
    trim() {
      let bytes = 0;
      for (const entry of history) { const size = measure(entry); bytes += size.text + size.images; }
      if (history.length <= maxEntries && bytes <= memoryByteLimit) return 0;
      let drop = 0;
      while (drop < history.length - Math.min(memoryMinEntries, keepEntries)) {
        const entry = history[drop];
        const keepsEntries = history.length - drop <= keepEntries;
        const keepsBytes = bytes <= memoryByteKeep;
        if (keepsEntries && keepsBytes) break;
        if (dirty.has(entry) || entry.seq > flushedSeq || (entry.kind === 'handoff' && !entry.delivered)) break;
        const size = measure(entry);
        bytes -= size.text + size.images;
        drop++;
      }
      if (drop) {
        history.splice(0, drop);
        olderEvicted = true;
      }
      return drop;
    },
    hasOlder: () => olderEvicted,
    firstSeq: () => history[0]?.seq,
    history: () => history,
    revision: () => revision,
  };
}

module.exports = { conversationLog };
