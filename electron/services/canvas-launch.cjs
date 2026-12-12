const fs = require('node:fs/promises');
const path = require('node:path');

function createCanvasLaunchJournal(directory, start, recover) {
  const active = new Map();
  async function run(options) {
    const id = options.canvasOperation;
    await fs.mkdir(directory, { recursive: true });
    const reservation = path.join(directory, id);
    const result = path.join(reservation, 'result.json');
    try {
      await fs.mkdir(reservation);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let entry;
      try {
        entry = JSON.parse(await fs.readFile(result, 'utf8'));
      } catch (failure) {
        if (failure.code !== 'ENOENT') throw failure;
      }
      if (entry?.error) throw new Error(entry.error);
      return recover(options);
    }

    let session;
    try {
      session = await start(options, id);
    } catch (error) {
      // Spawn may have succeeded if an error occurred after registering the session.
      try {
        const recovered = await recover(options, true);
        if (recovered) return recovered;
      } catch (failure) {
        throw new Error('A confirmação do lançamento está pendente. Consulte a mesma operação.', { cause: failure });
      }
      const message = '[canvas-launch-failed] ' + error.message;
      await fs.writeFile(result + '.tmp', JSON.stringify({ error: message }));
      await fs.rename(result + '.tmp', result);
      throw new Error(message);
    }
    await fs.writeFile(result + '.tmp', JSON.stringify({ id }));
    await fs.rename(result + '.tmp', result);
    return session;
  }

  return options => {
    const id = options?.canvasOperation;
    if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) {
      throw new Error('[canvas-launch-failed] Identificador de lançamento inválido.');
    }
    if (active.has(id)) return active.get(id);
    const operation = run(options).finally(() => active.delete(id));
    active.set(id, operation);
    return operation;
  };
}

module.exports = { createCanvasLaunchJournal };
