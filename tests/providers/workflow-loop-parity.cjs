const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createWorkflowStore, prepareWorkflow } = require('../../electron/services/workflows.cjs');

const stage = (id, text, transitions = [], extra = {}) => ({
  id, name: id, kind: 'text', text: `workflow-test: ${text}`, transitions, ...extra,
});
const definition = (id, ...steps) => ({ id, name: 'Monitorar PR', start: steps[0].id, steps });
const prepare = workflow => prepareWorkflow(workflow, [], {
  request: 'Monitorar PR #42', message: 'Monitorar PR #42', images: [], buildPrompt: request => request,
});

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wf-loop-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function waitForIdle(terminal) {
  return new Promise(resolve => {
    const listener = terminal.onState(() => {
      if (terminal.state().running) return;
      listener.dispose();
      resolve(terminal.state().workflow);
    });
  });
}

async function copyFixture(cwd, driver) {
  const provider = path.join(cwd, driver.id);
  const fixture = driver.id === 'antigravity' ? 'antigravity-cli.cjs' : 'provider-cli.cjs';
  await fs.copyFile(path.join(__dirname, '..', 'fixtures', fixture), provider);
  return provider;
}

async function readEvents(cwd) {
  try {
    const raw = await fs.readFile(path.join(cwd, 'events.log'), 'utf8');
    return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line).value);
  } catch {
    return [];
  }
}

for (const driver of [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()]) {
  test(`executa loop até o limite de rodadas com subagente e avança para onLimit (${driver.id})`, { timeout: 30000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const store = createWorkflowStore(path.join(cwd, 'profile'));
    const [flow] = await store.save(definition(
      'pr-max-rounds',
      stage('obter-revisoes', 'loop-fetch-pr', [{ event: 'completed', target: 'avaliar-revisao' }], { execution: 'subagent' }),
      stage('avaliar-revisao', 'loop-continue', [
        { event: 'continuar', target: 'obter-revisoes', loop: { maxIterations: 3, onLimit: 'resumo-final' } },
        { event: 'encerrar', target: 'resumo-final' },
      ]),
      stage('resumo-final', 'summary'),
    ));

    const terminal = startOrchestrator({
      command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async () => {},
    });
    t.after(() => terminal.kill());

    const done = waitForIdle(terminal);
    terminal.startWorkflow(prepare(flow));
    const finished = await done;
    assert.equal(finished.status, 'completed');

    const events = await readEvents(cwd);
    const fetches = events.filter(item => item.workflowAction === 'loop-fetch-pr');
    const evals = events.filter(item => item.workflowAction === 'loop-continue');
    const summaries = events.filter(item => item.workflowAction === 'summary');
    assert.equal(fetches.length, 3, 'subagente deve rodar exatamente 3 rodadas');
    assert.equal(evals.length, 3, 'avaliador deve rodar exatamente 3 rodadas');
    assert.equal(summaries.length, 1, 'etapa onLimit deve executar uma vez após o limite');
    assert.match(fetches[0].prompt, /rodada 1 de 3/i);
    assert.match(fetches[2].prompt, /rodada 3 de 3/i);
    assert.match(fetches[2].prompt, /Revisões do PR coletadas na rodada 1/, 'subagente deve receber contexto compacto das rodadas anteriores');
    assert.match(fetches[2].prompt, /Revisões do PR coletadas na rodada 2/);
  });

  test(`encerra loop antecipadamente por condição do agente antes do limite (${driver.id})`, { timeout: 25000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const flow = definition(
      'pr-early-stop',
      stage('obter-revisoes', 'loop-fetch-pr', [{ event: 'completed', target: 'avaliar-revisao' }], { execution: 'subagent' }),
      stage('avaliar-revisao', 'loop-stop-on-round', [
        { event: 'continuar', target: 'obter-revisoes', loop: { maxIterations: 5, onLimit: ':finish' } },
        { event: 'encerrar', target: 'resumo-final' },
      ]),
      stage('resumo-final', 'summary'),
    );

    const terminal = startOrchestrator({
      command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async () => {},
    });
    t.after(() => terminal.kill());

    const done = waitForIdle(terminal);
    terminal.startWorkflow(prepare(flow));
    const finished = await done;
    assert.equal(finished.status, 'completed');

    const events = await readEvents(cwd);
    assert.equal(events.filter(item => item.workflowAction === 'loop-fetch-pr').length, 2, 'deve encerrar na rodada 2 antes do limite 5');
    assert.equal(events.filter(item => item.workflowAction === 'loop-stop-on-round').length, 2);
    assert.equal(events.filter(item => item.workflowAction === 'summary').length, 1);
  });

  test(`suporta intervalo entre rodadas com controle manual de encerrar loop e cancelar (${driver.id})`, { timeout: 25000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);

    // 1) stop-loop durante o intervalo redireciona imediatamente para onLimit
    const flowStop = definition(
      'pr-delay-stop',
      stage('avaliar-revisao', 'loop-continue', [
        { event: 'continuar', target: 'avaliar-revisao', loop: { maxIterations: 5, onLimit: 'resumo-final', delaySeconds: 30 } },
        { event: 'encerrar', target: ':finish' },
      ]),
      stage('resumo-final', 'summary'),
    );

    const terminal = startOrchestrator({
      command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async () => {},
    });
    t.after(() => terminal.kill());

    const runStop = prepare(flowStop);
    const doneStop = waitForIdle(terminal);
    terminal.startWorkflow(runStop);

    for (let attempt = 0; attempt < 200; attempt++) {
      if (terminal.state().workflow?.loop?.waitingDelaySeconds > 0) break;
      await delay(25);
    }
    assert.ok(terminal.state().workflow?.loop?.waitingDelaySeconds > 0, 'deve exibir contagem de espera entre rodadas');
    terminal.controlWorkflow(runStop.id, 'stop-loop', false);
    const finishedStop = await doneStop;
    assert.equal(finishedStop.status, 'completed');
    const eventsAfterStop = await readEvents(cwd);
    assert.equal(eventsAfterStop.filter(item => item.workflowAction === 'loop-continue').length, 1);
    assert.equal(eventsAfterStop.filter(item => item.workflowAction === 'summary').length, 1, 'stop-loop deve seguir para onLimit');

    // 2) cancel durante o intervalo cancela imediatamente sem executar onLimit
    const runCancel = prepare(flowStop);
    const doneCancel = waitForIdle(terminal);
    terminal.startWorkflow(runCancel);

    for (let attempt = 0; attempt < 200; attempt++) {
      if (terminal.state().workflow?.id === runCancel.id && terminal.state().workflow?.loop?.waitingDelaySeconds > 0) break;
      await delay(25);
    }
    assert.ok(terminal.state().workflow?.loop?.waitingDelaySeconds > 0, 'deve aguardar intervalo na segunda execução');
    terminal.controlWorkflow(runCancel.id, 'cancel', false);
    const finishedCancel = await doneCancel;
    assert.equal(finishedCancel.status, 'cancelled');
    const eventsAfterCancel = await readEvents(cwd);
    assert.equal(eventsAfterCancel.filter(item => item.workflowAction === 'summary').length, 1, 'cancel não deve executar onLimit');
  });
}
