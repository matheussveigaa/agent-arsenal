const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { ClaudeCodeDriver, CodexDriver } = require('../electron/drivers.cjs');
const { startOrchestrator } = require('../electron/orchestrator-transport.cjs');
const { createWorkflowStore, prepareWorkflow, restoreWorkflow } = require('../electron/workflows.cjs');
const memory = require('../electron/contexts.cjs');

const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zb1sAAAAASUVORK5CYII=';
const link = (event, target) => ({ event, target });
const stage = (id, text, transitions = []) => ({ id, name: id, kind: 'text', text: `workflow-test: ${text}`, transitions });
const definition = (...steps) => ({ id: 'delivery', name: 'Entrega', start: steps[0].id, steps });
const catalog = [{ id: 'implement', scope: 'project', name: 'Implementar', instructions: 'workflow-test: implement' }];
const prepare = (workflow, images = []) => prepareWorkflow(workflow, catalog, {
  request: 'Tarefa original', message: 'Tarefa original', images, buildPrompt: request => `Regra do projeto\n${request}`,
});
const delivery = (review = 'approve') => definition(
  { id: 'Implementar', name: 'Implementar', kind: 'skill', skill: catalog[0], transitions: [link('completed', 'Revisar')] },
  stage('Revisar', review, [link('approved', 'Abrir-PR'), link('changes', null)]),
  stage('Abrir-PR', 'publish'),
);

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-workflows-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('persiste o catálogo, serializa edições e rejeita grafos inválidos', async t => {
  const directory = await temp(t);
  const store = createWorkflowStore(directory);
  assert.deepEqual(await store.list(), []);
  const flow = delivery();
  const other = { ...definition(stage('only', 'single')), id: 'other' };
  await Promise.all([store.save(flow), store.save(other)]);
  const reopened = createWorkflowStore(directory);
  const saved = (await reopened.list()).find(item => item.id === flow.id);
  assert.deepEqual(saved.steps[0].skill, { id: 'implement', scope: 'project' });
  assert.throws(() => store.save(definition(stage('a', 'a', [link('completed', 'a')]))), /ciclo/);
  assert.throws(() => store.save(definition(stage('a', 'a'), stage('b', 'b'))), /Conecte/);
  assert.throws(() => store.save(definition(stage('a', 'a', [link('completed', 'x')]))), /inexistente/);
  assert.throws(() => store.save(definition(stage('a', 'a', [link('completed', null), link('custom', null)]))), /saídas de sucesso/);
  assert.throws(() => prepareWorkflow(saved, [], { request: 'task', buildPrompt: String }), /skill selecionada/);
  await reopened.remove(flow.id);
  assert.deepEqual(await reopened.list(), [other]);
});

for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) {
  test(`encadeia eventos e skills na mesma conversa (${driver.id})`, { timeout: 20000 }, async t => {
    const directory = await temp(t);
    const cwd = path.join(directory, 'project');
    await fs.mkdir(cwd);
    const provider = path.join(cwd, driver.id);
    await fs.copyFile(path.join(__dirname, 'fixtures', 'provider-cli.cjs'), provider);
    const storage = await memory.openProjectStorage(path.join(directory, 'profile'), cwd);
    const id = randomUUID();
    const record = await memory.startRun(storage, 'geral', { id, task: '', integrated: true });
    const checkpoints = [];
    const nativeId = driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : '12345678-1234-1234-1234-123456789abc';
    const create = (workflow, resume) => startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: nativeId, nativeId: resume ? nativeId : undefined, workflow,
      saveWorkflow: async state => { await record.workflow(state); checkpoints.push([state.stepId, state.status]); } });
    let terminal = create();
    t.after(() => terminal.kill());
    const activity = [];
    terminal.onActivity(event => activity.push(event));
    const waitState = (condition, transport = terminal) => new Promise(resolve => {
      const listener = transport.onState(() => {
        const state = transport.state();
        if (condition(state)) { listener.dispose(); resolve(state); }
      });
    });
    async function finish(action) {
      const done = waitState(state => !state.running);
      action();
      return (await done).workflow;
    }
    const log = async () => (await fs.readFile(path.join(cwd, 'events.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).value);
    const snapshot = prepare(delivery(), [image]);
    const completed = await finish(() => terminal.startWorkflow(snapshot));
    assert.equal(completed.status, 'completed');
    assert.equal(completed.position, 3);
    assert.deepEqual((await log()).map(entry => [entry.workflowAction, entry.resumed, entry.images]), [
      ['implement', false, 1], ['approve', true, 0], ['publish', true, 0],
    ]);
    assert.ok((await log()).every(entry => entry.prompt.includes('Tarefa original') && entry.prompt.includes('Regra do projeto')));
    assert.deepEqual(checkpoints, [['Implementar', 'running'], ['Revisar', 'ready'], ['Revisar', 'running'],
      ['Abrir-PR', 'ready'], ['Abrir-PR', 'running'], ['Abrir-PR', 'completed']]);
    assert.equal(activity.filter(entry => entry.kind === 'user').length, 1);
    assert.ok(activity.some(entry => entry.text.includes('Abrir-PR · Início após approved')));

    const paused = await finish(() => terminal.startWorkflow(prepare(delivery('changes'))));
    assert.deepEqual([paused.status, paused.event, paused.uncertain], ['paused', 'changes', false]);
    assert.throws(() => terminal.startWorkflow(snapshot), /anterior/);
    assert.equal((await finish(() => terminal.controlWorkflow(paused.id, 'cancel'))).status, 'cancelled');
    const invalid = await finish(() => terminal.startWorkflow(prepare(delivery('invalid'))));
    assert.equal(invalid.status, 'paused');
    assert.match(invalid.event, /inválido/);
    assert.throws(() => terminal.controlWorkflow(invalid.id, 'resume'), /Confirme/);
    await finish(() => terminal.controlWorkflow(invalid.id, 'cancel'));
    assert.equal((await log()).filter(entry => entry.workflowAction === 'publish').length, 1);

    const handled = await finish(() => terminal.startWorkflow(prepare(definition(
      stage('Falha', 'failure', [link('failed', 'Recuperar')]), stage('Recuperar', 'recover'),
    ))));
    assert.equal(handled.status, 'completed');
    assert.equal((await log()).at(-1).workflowAction, 'recover');

    const next = prepare(definition(stage('Esperar', 'wait', [link('completed', 'Seguinte')]), stage('Seguinte', 'next')));
    const running = waitState(state => state.workflow?.id === next.id && state.workflow.status === 'running');
    terminal.startWorkflow(next);
    await running;
    for (let attempt = 0; attempt < 100 && (await log()).at(-1).workflowAction !== 'wait'; attempt++) await delay(25);
    assert.equal((await log()).at(-1).workflowAction, 'wait');
    const durable = await memory.readWorkflow(storage, 'geral', id);
    assert.deepEqual([restoreWorkflow(durable).status, restoreWorkflow(durable).uncertain], ['interrupted', true]);
    const closed = new Promise(resolve => terminal.onExit(resolve));
    terminal.kill();
    await closed;
    const restored = restoreWorkflow(await memory.readWorkflow(storage, 'geral', id));
    assert.equal(restored.status, 'interrupted');
    terminal = create(restored, true);
    assert.throws(() => terminal.controlWorkflow(restored.id, 'resume'), /Confirme/);
    await fs.writeFile(path.join(cwd, 'allow-workflow'), '');
    const resumed = await finish(() => terminal.controlWorkflow(restored.id, 'resume', true));
    assert.equal(resumed.status, 'completed');
    assert.deepEqual((await log()).slice(-2).map(entry => [entry.workflowAction, entry.resumed]), [['wait', true], ['next', true]]);
    await memory.deleteAgent(storage, 'geral', id);
    assert.equal(await memory.readWorkflow(storage, 'geral', id), undefined);
  });
}
