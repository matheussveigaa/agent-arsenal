const assert = require('node:assert/strict');
const { test } = require('node:test');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');

test('percorre o histórico sem pular entradas quando chegam mensagens novas', () => {
  const log = conversationLog();
  for (let index = 1; index <= 650; index++) log.add({ kind: 'assistant', text: 'Entrada ' + index });

  const latest = log.page();
  assert.equal(latest.entries.length, 320);
  log.add({ kind: 'user', text: 'Mensagem nova' });
  const middle = log.page(latest.before);
  const first = log.page(middle.before);
  assert.equal(first.before, undefined);
  assert.deepEqual([...first.entries, ...middle.entries, ...latest.entries], log.history().slice(0, -1));
  assert.equal(log.page().entries.at(-1).text, 'Mensagem nova');
  assert.throws(() => log.page('100'), /histórico/);
});

test('reabre o histórico salvo com texto completo, imagens e cursores por sequência', () => {
  const images = ['data:image/png;base64,fixture'];
  const history = [
    { seq: 2, kind: 'user', text: '', images },
    { seq: 7, kind: 'assistant', text: 'ação'.repeat(70000) },
    { seq: 9, kind: 'assistant', text: 'Mensagem recente' },
  ];
  const log = conversationLog(JSON.parse(JSON.stringify(history)));
  assert.deepEqual(log.page(), { entries: [history[2]], before: 9 });
  assert.deepEqual(log.page(9), { entries: [history[1]], before: 7 });
  assert.deepEqual(log.page(7), { entries: [history[0]] });
  log.add({ kind: 'assistant', text: 'Mensagem depois da retomada' });
  assert.equal(log.page().entries.at(-1).seq, 10);
});

test('limita o histórico em memória sem perder entradas pendentes de gravação nem handoffs não entregues', () => {
  const log = conversationLog([], { maxEntries: 100, keepEntries: 60 });
  for (let index = 1; index <= 150; index++) log.add({ kind: 'assistant', text: 'Entrada ' + index });
  assert.equal(log.trim(), 0, 'nada gravado ainda: nada pode ser descartado');
  assert.equal(log.history().length, 150);

  log.takeDirty();
  assert.equal(log.trim(), 90);
  assert.equal(log.history().length, 60);
  assert.equal(log.firstSeq(), 91);
  assert.equal(log.hasOlder(), true);
  assert.equal(log.page().entries.at(-1).text, 'Entrada 150');

  // A janela em memória continua contígua; entradas antigas são lidas do disco via hasOlder().
  const oldest = log.page(log.firstSeq() + 5);
  assert.deepEqual(oldest.entries.map(entry => entry.seq), [91, 92, 93, 94, 95]);
  assert.equal(oldest.before, 91);
});

test('trim preserva handoff não entregue e entradas reenfileiradas após falha de gravação', () => {
  const log = conversationLog([], { maxEntries: 20, keepEntries: 5 });
  for (let index = 1; index <= 30; index++) log.add({ kind: index === 3 ? 'handoff' : 'assistant', text: 'Entrada ' + index });
  log.takeDirty();
  log.trim();
  assert.equal(log.firstSeq(), 3, 'handoff pendente interrompe o descarte pela frente');
  log.markDelivered(log.history()[0].kind === 'handoff' ? log.history()[0] : undefined);
  const items = log.takeDirty();
  log.requeue(items);
  assert.equal(log.trim(), 0, 'entradas reenfileiradas continuam em memória');
  log.takeDirty();
  assert.ok(log.trim() > 0);
  assert.equal(log.history().length, 5);
});
