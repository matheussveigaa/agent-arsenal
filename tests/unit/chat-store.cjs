const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createChatStore } = require('../../electron/services/chat-store.cjs');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');
const { coalesce } = require('../../electron/services/coalesce.cjs');

const store = createChatStore();
const entry = (seq, text = 'Entrada ' + seq) => ({ seq, kind: 'assistant', text });

async function tempFile(name = 'chat.json') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-chat-'));
  return { directory, file: path.join(directory, name) };
}

test('anexa entradas mantendo um array JSON válido e preserva a ordem', async () => {
  const { directory, file } = await tempFile();
  try {
    await store.append(file, [{ entry: entry(1) }, { entry: entry(2) }]);
    await store.append(file, [{ entry: entry(3) }]);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).map(item => item.seq), [1, 2, 3]);
    assert.deepEqual((await store.readAll(file)).map(item => item.text), ['Entrada 1', 'Entrada 2', 'Entrada 3']);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('lê só a cauda e informa se o início do arquivo foi alcançado', async () => {
  const { directory, file } = await tempFile();
  try {
    await store.append(file, Array.from({ length: 2000 }, (_, index) => ({ entry: entry(index + 1, 'x'.repeat(200)) })));
    const tail = await store.readTail(file, { limit: 50 });
    assert.equal(tail.complete, false);
    assert.equal(tail.entries.at(-1).seq, 2000);
    assert.ok(tail.entries.length >= 50 && tail.entries.length < 2000);
    const older = await store.readTail(file, { before: tail.entries[0].seq, limit: 50 });
    assert.equal(older.entries.at(-1).seq, tail.entries[0].seq - 1);
    const everything = await store.readTail(file, { limit: 5000 });
    assert.equal(everything.complete, true);
    assert.equal(everything.entries.length, 2000);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('atualizações anexadas vencem a versão antiga, dentro e fora da janela lida', async () => {
  const { directory, file } = await tempFile();
  try {
    await store.append(file, Array.from({ length: 600 }, (_, index) => ({ entry: entry(index + 1, 'y'.repeat(400)) })));
    await store.append(file, [{ entry: { ...entry(2, 'y'.repeat(400)), delivered: true }, update: true },
      { entry: { ...entry(600, 'y'.repeat(400)), checkpointId: 'cp-1' }, update: true }]);
    const tail = await store.readTail(file, { limit: 20 });
    assert.equal(tail.entries.at(-1).checkpointId, 'cp-1');
    assert.equal(Object.hasOwn(tail.entries.at(-1), '_u'), false);
    assert.equal(tail.entries.some(item => item.seq === 2), false, 'atualização de entrada antiga não vaza para a janela');
    const all = await store.readAll(file);
    assert.equal(all.length, 600);
    assert.equal(all.find(item => item.seq === 2).delivered, true);
    assert.equal(await store.compact(file), 2);
    assert.equal((await store.readAll(file)).find(item => item.seq === 2).delivered, true);
    assert.equal(await store.compact(file), 0);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('converte o formato antigo (array em uma linha) na primeira leitura e continua anexando', async () => {
  const { directory, file } = await tempFile();
  try {
    await fs.writeFile(file, JSON.stringify([entry(1), entry(2), entry(3)]));
    const tail = await store.readTail(file, { limit: 2 });
    assert.deepEqual(tail.entries.map(item => item.seq), [1, 2, 3]);
    assert.equal(tail.complete, true);
    await store.append(file, [{ entry: entry(4) }]);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).map(item => item.seq), [1, 2, 3, 4]);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('recupera arquivo truncado no meio de uma gravação sem perder as entradas anteriores', async () => {
  const { directory, file } = await tempFile();
  try {
    await store.append(file, [{ entry: entry(1) }, { entry: entry(2) }]);
    const raw = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, raw.slice(0, raw.length - 12));
    await store.append(file, [{ entry: entry(3) }]);
    const seqs = (await store.readAll(file)).map(item => item.seq);
    assert.equal(seqs.includes(1), true);
    assert.equal(seqs.at(-1), 3);
    JSON.parse(await fs.readFile(file, 'utf8'));
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('arquivo ausente retorna vazio e é criado na primeira gravação', async () => {
  const { directory, file } = await tempFile();
  try {
    assert.deepEqual(await store.readTail(file), { entries: [], complete: true });
    assert.deepEqual(await store.readAll(file), []);
    await store.append(file, [{ entry: entry(1) }]);
    assert.equal((await store.readAll(file)).length, 1);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('conversationLog entrega só o que mudou e reenfileira após falha de gravação', () => {
  const log = conversationLog([entry(1), entry(2)]);
  assert.deepEqual(log.takeDirty(), [], 'histórico carregado já está salvo');
  const added = log.add({ kind: 'user', text: 'nova' });
  assert.deepEqual(log.takeDirty().map(item => [item.entry.seq, item.update]), [[3, false]]);
  log.markDelivered(log.history()[0]);
  log.setCheckpoint(added, 'cp-1', 'after');
  const items = log.takeDirty();
  assert.deepEqual(items.map(item => [item.entry.seq, item.update]), [[1, true], [3, true]]);
  log.requeue(items);
  assert.equal(log.takeDirty().length, 2);
  const lost = log.add({ kind: 'user', text: 'perdida' });
  const failed = log.takeDirty();
  log.requeue(failed);
  assert.deepEqual(log.takeDirty().map(item => [item.entry.seq, item.update]), [[lost.seq, false]]);
});

test('conversationLog com histórico parcial indica que há entradas mais antigas', () => {
  const log = conversationLog([entry(500), entry(501)], { hasOlder: true });
  assert.deepEqual(log.page(), { entries: [entry(500), entry(501)], before: 500 });
  assert.equal(log.firstSeq(), 500);
  assert.equal(log.add({ kind: 'user', text: 'depois' }).seq, 502);
});

test('coalesce junta rajadas em poucas execuções e permite cancelar', async () => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  let runs = 0;
  const burst = coalesce(() => { runs++; }, { wait: 80, maxWait: 5000 });
  for (let index = 0; index < 20; index++) { burst(); await pause(2); }
  await pause(250);
  assert.equal(runs, 1);

  const bounded = coalesce(() => { runs++; }, { wait: 200, maxWait: 120 });
  const started = Date.now();
  while (Date.now() - started < 500) { bounded(); await pause(10); }
  await pause(250);
  assert.ok(runs >= 3, 'maxWait força execuções durante a rajada: ' + runs);

  const before = runs;
  burst();
  burst.cancel();
  await pause(200);
  assert.equal(runs, before);
});
