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
