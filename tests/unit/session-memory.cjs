const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const memory = require('../../electron/services/contexts.cjs');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');
const { findCodexConversation } = require('../../electron/providers/codex/history.cjs');
const longResult = '\\\n'.repeat(4000);

async function verifyLegacyMemory(temporary) {
  const directory = path.join(temporary, 'legacy-project');
  const legacy = path.join(directory, '.arsenal', 'contexts', 'geral');
  const sessions = path.join(legacy, 'sessions');
  const id = randomUUID();
  const record = JSON.stringify({ id, agent: 'Claude Code', startedAt: '2026-01-01', result: longResult });
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(path.join(sessions, id + '.json'), record);
  const store = await memory.openProjectStorage(path.join(temporary, 'profile'), directory);
  assert.equal((await memory.readAgent(store, 'geral', id)).result, longResult);
  await memory.saveHandoff(store, 'geral', id, 'Repasse migrado');
  await memory.archiveMemory(store, 'geral', 'reset-context');
  assert.equal((await memory.getContext(store, 'geral')).runs.length, 0);
  const [backup] = await memory.listTrash(store);
  await memory.restoreMemory(store, backup.id);
  const restored = (await memory.listContexts(store)).find(context => context.id !== 'geral');
  assert.equal((await memory.readAgent(store, restored.id, id)).handoff, 'Repasse migrado');
  assert.equal(await fs.readFile(path.join(sessions, id + '.json'), 'utf8'), record);
}

async function verifyCodexResume(temporary, directory, id, context, instructions) {
  const home = path.join(temporary, 'codex-history');
  const folder = path.join(home, 'sessions', '2026', '01', '15');
  const nativeId = randomUUID();
  await fs.mkdir(folder, { recursive: true });
  const prompt = memory.buildContextPrompt(context, id, 'Pedido', { instructions });
  const records = [
    { type: 'session_meta', payload: { id: nativeId, cwd: directory } },
    { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
  ];
  await fs.writeFile(path.join(folder, 'rollout-test.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
  assert.equal(await findCodexConversation(directory, context.name, id, ['2026-01-15T12:00:00Z'], home), nativeId);
}

async function verifyMemory(temporary, driver) {
  const directory = path.join(temporary, driver.id);
  const profile = path.join(temporary, 'profile');
  const contextId = 'geral';
  const id = randomUUID();
  const linked = randomUUID();
  const otherParent = randomUUID();
  const instructions = 'Regra do projeto';
  await fs.mkdir(directory);
  const store = await memory.openProjectStorage(profile, directory);
  await assert.rejects(memory.saveHandoff(store, contextId, id, 'inexistente'), /não existe/);
  assert.deepEqual(await fs.readdir(store), ['.legacy-imported']);
  await memory.saveMemory(store, contextId, 'project', 'Notas gerais verificadas');
  await memory.saveMemory(store, contextId, 'context', 'Notas internas do contexto');

  const record = { agent: driver.displayName, driver: driver.id, task: 'Tarefa antiga', startedAt: '2026-01-01' };
  const own = await memory.startRun(store, contextId, { ...record, id });
  const worker = await memory.startRun(store, contextId, { ...record, id: linked, parentId: id });
  await memory.startRun(store, contextId, { ...record, id: otherParent });
  const foreign = randomUUID();
  await memory.startRun(store, contextId, { ...record, id: foreign, parentId: otherParent });
  await memory.saveHandoff(store, contextId, foreign, 'Repasse de outra conversa');
  await worker.finish(0, 'Resultado automático');
  await memory.saveHandoff(store, contextId, linked, 'Repasse vinculado revisado');
  await own.finish(0, longResult);
  const archivePath = path.join(store, 'contexts', contextId, 'sessions', id + '.json');
  assert((await fs.stat(archivePath)).size > 8192);
  await memory.saveHandoff(store, contextId, id, 'Repasse próprio revisado');
  assert.equal((await memory.readAgent(store, contextId, id)).handoff, 'Repasse próprio revisado');
  for (let index = 0; index < 26; index++) {
    await memory.startRun(store, contextId, { ...record, id: randomUUID(), startedAt: '2026-02-01' });
  }
  assert(!(await memory.getContext(store, contextId)).runs.some(run => [id, linked].includes(run.id)));
  const context = await memory.getContext(store, contextId, { sessionId: id });
  const prompt = memory.buildContextPrompt(context, id, 'Próximo pedido', { instructions });
  assert(driver.getInteractiveArgs(prompt, id).includes(prompt));
  for (const text of ['Notas gerais verificadas', 'Repasse próprio revisado', 'Repasse vinculado revisado']) {
    assert(prompt.includes(text));
  }
  assert.doesNotMatch(prompt, /Resultado automático|Repasse de outra conversa|Notas internas do contexto/);
  const emptyPrompt = memory.buildContextPrompt(context, id, 'Próximo pedido', { instructions, includeSummary: false });
  const limit = emptyPrompt.length + 60;
  const compact = memory.buildContextPrompt(context, id, 'Próximo pedido', { instructions, limit });
  assert(compact.length <= limit);
  assert.match(compact, /Repasse próprio revisado/);
  assert(compact.endsWith('Próximo pedido'));

  const syncState = memory.createPromptSyncState();
  const limited = memory.buildContextPromptWithMeta(context, id, 'Próximo pedido', { instructions, limit, syncState });
  assert.doesNotMatch(limited.prompt, /Notas gerais verificadas/);
  limited.commit();
  const recovered = memory.buildContextPromptWithMeta(context, id, 'Pedido seguinte', { instructions, syncState });
  assert.match(recovered.prompt, /Notas gerais verificadas/);
  recovered.commit();
  assert.match(memory.buildContextPromptWithMeta({ ...context, projectNotes: '' }, id, 'Pedido final', {
    instructions, syncState,
  }).prompt, /Resumo do projeto: removido/);

  const report = '\x1b[31mInício\x1b[0m\n' + 'linha normal\n'.repeat(200) + 'ERROR src/check.ts:25\n'
    + 'linha normal\n'.repeat(200) + 'Teste falhou: detalhe final';
  const payload = JSON.parse(memory.handoffPrompt([
    { task: 'Primeiro', agent: driver.displayName, result: report, exitCode: 1, reportPath: 'session.report.txt' },
    { task: 'Segundo', agent: driver.displayName, result: 'ok', exitCode: 0 },
  ]).split('\n\n').at(-1));
  assert.equal(payload.length, 2);
  assert.equal(payload[0].saida, 1);
  assert.equal(payload[0].relatorio, 'session.report.txt');
  assert(payload[0].resultado.length <= 1200);
  assert.match(payload[0].resultado, /ERROR src\/check.ts:25/);
  assert.match(payload[0].resultado, /Teste falhou: detalhe final/);
  assert.doesNotMatch(payload[0].resultado, /\x1b/);

  const retryId = randomUUID();
  const childContext = await memory.getContext(store, contextId, { sessionId: linked, parentId: id });
  const childPrompt = memory.buildContextPrompt(childContext, retryId, 'Retome a tarefa', {
    parent: { id, name: driver.displayName }, previousId: linked,
  });
  assert(driver.getPromptArgs(childPrompt, retryId).includes(childPrompt));
  assert.match(childPrompt, /Memória desta sessão:\nRepasse vinculado revisado/);
  assert.match(childPrompt, /Repasse do orquestrador:\nRepasse próprio revisado/);
  assert.doesNotMatch(childPrompt, /Repasse de outra conversa/);
  assert.deepEqual(await fs.readdir(directory), []);
  if (driver.id === 'codex') {
    await verifyCodexResume(temporary, directory, id, context, undefined);
    await verifyCodexResume(temporary, directory, id, context, instructions);
  }
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-session-memory-'));
  try {
    for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) await verifyMemory(temporary, driver);
    await verifyLegacyMemory(temporary);
    console.log('Claude e Codex: memória externa, repasse revisado, isolamento, sessão antiga e retomada.');
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
