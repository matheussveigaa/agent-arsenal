// Mede a memória retida por uma sessão longa: sem trim o histórico cresce sem limite.
// Uso: node --expose-gc tests/bench/conversation-memory-bench.cjs [entradas]
const { conversationLog } = require('../../electron/services/conversation-log.cjs');

const total = Number(process.argv[2]) || 30000;
const text = 'x'.repeat(4000);
const heapMb = () => { global.gc?.(); return +(process.memoryUsage().heapUsed / 1048576).toFixed(1); };

function run(withTrim) {
  const log = conversationLog();
  const before = heapMb();
  const started = process.hrtime.bigint();
  for (let index = 1; index <= total; index++) {
    log.add({ kind: 'assistant', text: text + index });
    if (index % 50 === 0) { log.takeDirty(); if (withTrim) log.trim(); }
  }
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  return { trim: withTrim, entriesInMemory: log.history().length, heapDeltaMb: +(heapMb() - before).toFixed(1), ms: +elapsed.toFixed(0) };
}

console.table([run(false), run(true)]);
