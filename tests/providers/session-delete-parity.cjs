const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { listProviderIds } = require('../../electron/providers/registry.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const memory = require('../../electron/services/contexts.cjs');

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function scenario(driver, { failingChild = false } = {}) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-delete-'));
  const project = path.join(temporary, 'project');
  await fs.mkdir(project);
  const store = await memory.openProjectStorage(path.join(temporary, 'profile'), project);
  const sessions = path.join(store, 'contexts', 'geral', 'sessions');
  await fs.mkdir(path.join(store, 'contexts', 'geral', 'handoffs'), { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
  const parent = randomUUID();
  const otherParent = randomUUID();
  const [idleChild, liveChild, grandChild, unrelated] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const records = [
    { id: parent, mode: 'interactive' },
    { id: otherParent, mode: 'interactive' },
    { id: idleChild, mode: 'background-subagent', parentId: parent, exitCode: 0 },
    { id: liveChild, mode: 'background-subagent', parentId: parent },
    { id: grandChild, mode: 'background-subagent', parentId: idleChild, exitCode: 0 },
    { id: unrelated, mode: 'background-subagent', parentId: otherParent, exitCode: 0 },
  ];
  for (const [index, record] of records.entries()) {
    const base = { agent: driver, driver, task: 'Tarefa ' + index, startedAt: '2026-01-01T00:00:0' + index + '.000Z', ...record };
    await fs.writeFile(path.join(sessions, record.id + '.json'), JSON.stringify(base));
    await fs.writeFile(path.join(sessions, record.id + '.log'), 'saída');
    await fs.writeFile(path.join(sessions, record.id + '.chat.json'), JSON.stringify([{ seq: 1, kind: 'user', text: 'oi' }]));
    await fs.writeFile(path.join(store, 'contexts', 'geral', 'handoffs', record.id + '.md'), 'repasse');
  }
  const stopped = [];
  const cancelled = [];
  const live = { id: liveChild, parentId: parent, contextStorage: store, contextId: 'geral', exited: false, description: { id: liveChild },
    mode: 'background-subagent', driver, finished: Promise.resolve() };
  const liveSessions = new Map([[liveChild, live]]);
  const deletingSessions = new Map();
  const events = [];
  const controller = createSessionController({
    sessions: liveSessions,
    drivers: {},
    activeMemoryRuns: new Map(),
    deletingSessions,
    selectedMemory: () => store,
    getProject: () => project,
    withMemory: (_storage, action) => action(),
    projectStore: () => ({ forgetSession: async () => {} }),
    stopSession: async session => {
      if (!session) return;
      if (failingChild && session.id === liveChild) throw new Error('falha ao encerrar');
      stopped.push(session.id);
      session.exited = true;
    },
    cancelQueuedSubagents: (parentId, ids) => cancelled.push({ parentId, ids }),
    onEmit: event => events.push(event),
  });
  const files = id => ['.json', '.log', '.chat.json'].map(extension => path.join(sessions, id + extension))
    .concat(path.join(store, 'contexts', 'geral', 'handoffs', id + '.md'));
  return { temporary, project, controller, deletingSessions, stopped, cancelled, events, files,
    ids: { parent, otherParent, idleChild, liveChild, grandChild, unrelated } };
}

for (const driver of listProviderIds()) {
  test(`excluir o orquestrador com subagentes remove registros, logs e cancela os ativos (${driver})`, async () => {
    const run = await scenario(driver);
    try {
      const { ids } = run;
      const result = await run.controller.deleteAgent(run.project, 'geral', ids.parent, { includeSubagents: true });
      assert.deepEqual([...result.deletedIds].sort(), [ids.parent, ids.idleChild, ids.liveChild, ids.grandChild].sort());
      for (const id of result.deletedIds) {
        for (const file of run.files(id)) assert.equal(await exists(file), false, file);
      }
      for (const id of [ids.otherParent, ids.unrelated]) {
        for (const file of run.files(id)) assert.equal(await exists(file), true, file);
      }
      assert.deepEqual(run.stopped, [ids.liveChild]);
      assert.equal(run.cancelled[0].parentId, ids.parent);
      assert.deepEqual([...run.cancelled[0].ids].sort(), [ids.idleChild, ids.liveChild, ids.grandChild].sort());
      assert.equal(run.deletingSessions.size, 0);
      assert.equal(run.events.filter(event => event.type === 'session-deleted').length, 4);
    } finally { await fs.rm(run.temporary, { recursive: true, force: true }); }
  });

  test(`excluir sem a opção preserva os subagentes vinculados (${driver})`, async () => {
    const run = await scenario(driver);
    try {
      const { ids } = run;
      const result = await run.controller.deleteAgent(run.project, 'geral', ids.parent);
      assert.deepEqual(result.deletedIds, [ids.parent]);
      assert.equal(await exists(run.files(ids.parent)[0]), false);
      for (const id of [ids.idleChild, ids.liveChild, ids.grandChild]) assert.equal(await exists(run.files(id)[0]), true);
      assert.equal(run.cancelled.length, 0);
    } finally { await fs.rm(run.temporary, { recursive: true, force: true }); }
  });

  test(`falha ao excluir um subagente preserva o orquestrador para nova tentativa (${driver})`, async () => {
    const run = await scenario(driver, { failingChild: true });
    try {
      const { ids } = run;
      await assert.rejects(run.controller.deleteAgent(run.project, 'geral', ids.parent, { includeSubagents: true }),
        /Não foi possível excluir 1 subagente/);
      assert.equal(await exists(run.files(ids.parent)[0]), true);
      assert.equal(await exists(run.files(ids.liveChild)[0]), true);
      assert.equal(await exists(run.files(ids.idleChild)[0]), false);
      assert.equal(run.deletingSessions.size, 0, 'a reserva do orquestrador é liberada');
    } finally { await fs.rm(run.temporary, { recursive: true, force: true }); }
  });
}
