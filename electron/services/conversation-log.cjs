const entryLimit = 320;
const textLimit = 256000;
const pageLimit = 16 * 1024 * 1024;

function conversationLog(previous = []) {
  const history = previous.filter(item => Number.isSafeInteger(item?.seq)
    && typeof item.kind === 'string' && typeof item.text === 'string');
  const sizes = new WeakMap();
  let seq = history.at(-1)?.seq ?? 0;
  let revision = seq;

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
    return { entries: history.slice(start, end), ...(start ? { before: history[start].seq } : {}) };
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
      revision++;
      return entry;
    },
    setCheckpoint(entry, checkpointId, checkpointPhase = undefined) {
      if (!entry || typeof checkpointId !== 'string' || !checkpointId) return false;
      entry.checkpointId = checkpointId;
      if (checkpointPhase === 'before' || checkpointPhase === 'after' || checkpointPhase === 'pre-restore') {
        entry.checkpointPhase = checkpointPhase;
      }
      revision++;
      return true;
    },
    markDelivered(entry) {
      if (!entry || entry.delivered) return false;
      entry.delivered = true;
      revision++;
      return true;
    },
    page,
    history: () => history,
    revision: () => revision,
  };
}

module.exports = { conversationLog };
