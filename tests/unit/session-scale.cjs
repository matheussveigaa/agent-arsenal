const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const memory = require('../../electron/services/contexts.cjs');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');

const SESSION_COUNT = 300;
const ORCHESTRATORS = 20;

async function seed() {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-scale-'));
  const project = path.join(temporary, 'project');
  await fs.mkdir(project);
  const store = await memory.openProjectStorage(path.join(temporary, 'profile'), project);
  const sessions = path.join(store, 'contexts', 'geral', 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  const parents = Array.from({ length: ORCHESTRATORS }, () => randomUUID());
  const ids = [];
  await Promise.all(Array.from({ length: SESSION_COUNT }, async (_, index) => {
    const id = index < ORCHESTRATORS ? parents[index] : randomUUID();
    ids[index] = id;
    const record = {
      id, agent: 'Claude Code', driver: 'claude', task: 'Tarefa ' + index, startedAt: new Date(2026, 0, 1, 0, 0, index).toISOString(),
      mode: index < ORCHESTRATORS ? 'interactive' : 'background-subagent', exitCode: 0, endedAt: '2026-01-02T00:00:00.000Z',
      ...(index >= ORCHESTRATORS ? { parentId: parents[index % ORCHESTRATORS] } : {}),
    };
    await fs.writeFile(path.join(sessions, id + '.json'), JSON.stringify(record));
  }));
  return { temporary, project, store, sessions, parents, ids };
}

test('lê 300 sessões salvas, vinculando subagentes aos orquestradores', async () => {
  const { temporary, store, parents } = await seed();
  try {
    const context = await memory.getContext(store, 'geral');
    assert.equal(context.agents.length, SESSION_COUNT);
    assert.equal(context.runs.length, 25);
    const children = await memory.listLinkedAgentIds(store, 'geral', parents[0]);
    assert.equal(children.length, (SESSION_COUNT - ORCHESTRATORS) / ORCHESTRATORS);
    assert.equal((await memory.listChildSessionUsage(store, 'geral', parents[0])).length, children.length);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test('leituras repetidas do contexto reaproveitam os registros e as mudanças invalidam o cache', async () => {
  const { temporary, store, sessions, ids } = await seed();
  try {
    await memory.getContext(store, 'geral');
    const opened = [];
    const originalOpen = fs.open;
    fs.open = (...args) => { opened.push(String(args[0])); return originalOpen(...args); };
    try {
      for (let round = 0; round < 10; round++) await memory.getContext(store, 'geral');
    } finally { fs.open = originalOpen; }
    assert.equal(opened.filter(file => file.startsWith(sessions) && file.endsWith('.json')).length, 0,
      'registros em cache não são reabertos');

    await memory.renameAgent(store, 'geral', ids[5], 'Novo título');
    assert.equal((await memory.getContext(store, 'geral')).agents.find(agent => agent.id === ids[5]).customTitle, 'Novo título');
    await memory.deleteAgent(store, 'geral', ids[6]);
    const afterDelete = await memory.getContext(store, 'geral');
    assert.equal(afterDelete.agents.length, SESSION_COUNT - 1);
    assert.equal(afterDelete.agents.some(agent => agent.id === ids[6]), false);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test('contexto inexistente continua sendo rejeitado sem listar todos os contextos', async () => {
  const { temporary, store } = await seed();
  try {
    await assert.rejects(memory.getContext(store, randomUUID()), /não existe/);
    await assert.rejects(memory.getContext(store, '../escape'), /não existe/);
    const created = await memory.createContext(store, 'Outro');
    assert.equal((await memory.getContext(store, created.id)).name, 'Outro');
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test('startRun grava o histórico de forma incremental e abre pela cauda mesmo com histórico enorme', async () => {
  const { temporary, store } = await seed();
  try {
    const id = randomUUID();
    const run = await memory.startRun(store, 'geral', { id, agent: 'Claude Code', driver: 'claude', task: 'Longa', mode: 'interactive' });
    const log = conversationLog();
    for (let index = 0; index < 5000; index++) log.add({ kind: index % 2 ? 'assistant' : 'user', text: 'Mensagem ' + index + ' ' + 'z'.repeat(300) });
    await run.conversation(log.takeDirty());
    const file = path.join(store, 'contexts', 'geral', 'sessions', id + '.chat.json');
    const sizeBefore = (await fs.stat(file)).size;

    const entry = log.add({ kind: 'assistant', text: 'Última' });
    log.markDelivered(log.history()[10]);
    const items = log.takeDirty();
    assert.deepEqual(items.map(item => item.update), [true, false]);
    await run.conversation(items);
    assert.ok((await fs.stat(file)).size - sizeBefore < 2000, 'só o delta é gravado');

    const tail = await memory.readConversationTail(store, 'geral', id, { limit: 100 });
    assert.equal(tail.complete, false);
    assert.equal(tail.entries.at(-1).seq, entry.seq);
    assert.ok(tail.entries.length < 1000);
    const paged = conversationLog(tail.entries, { hasOlder: !tail.complete }).page();
    assert.ok(paged.entries.length >= 100);
    assert.ok(paged.before > 1);
    const all = await memory.readConversation(store, 'geral', id);
    assert.equal(all.length, 5001);
    assert.equal(all[10].delivered, true);

    await run.finish(0, 'ok');
    await memory.deleteAgent(store, 'geral', id);
    await assert.rejects(fs.access(file));
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test('várias gravações de log seguidas viram poucas escritas com o texto mais recente', async () => {
  const { temporary, store } = await seed();
  try {
    const id = randomUUID();
    const run = await memory.startRun(store, 'geral', { id, agent: 'Claude Code', driver: 'claude', task: 'Log', mode: 'interactive' });
    const writes = [];
    for (let index = 0; index < 50; index++) writes.push(run.log('linha ' + index));
    await Promise.all(writes);
    assert.equal((await memory.readAgent(store, 'geral', id)).output, 'linha 49');
    assert.ok(new Set(writes).size <= 2, 'chamadas simultâneas compartilham a mesma gravação');
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});

test('histórico no formato antigo continua legível e é convertido ao anexar', async () => {
  const { temporary, store } = await seed();
  try {
    const id = randomUUID();
    const run = await memory.startRun(store, 'geral', { id, agent: 'Claude Code', driver: 'claude', task: 'Antiga', mode: 'interactive' });
    const file = path.join(store, 'contexts', 'geral', 'sessions', id + '.chat.json');
    await fs.writeFile(file, JSON.stringify([{ seq: 1, kind: 'user', text: 'oi' }, { seq: 2, kind: 'assistant', text: 'olá' }]));
    const log = conversationLog(await memory.readConversation(store, 'geral', id));
    assert.equal(log.history().length, 2);
    log.add({ kind: 'user', text: 'novo' });
    await run.conversation(log.takeDirty());
    assert.deepEqual((await memory.readConversation(store, 'geral', id)).map(item => item.text), ['oi', 'olá', 'novo']);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).map(item => item.seq), [1, 2, 3]);
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
});
