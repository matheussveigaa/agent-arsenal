const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { ClaudeCodeDriver, CodexDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createWorkflowStore, buildWorkflowExportPayload, extractOrchestratorContext, prepareWorkflow, restoreWorkflow, workflowInput, workflowBatch, nextWorkflowBatch, workflowSummary } = require('../../electron/services/workflows.cjs');
const memory = require('../../electron/services/contexts.cjs');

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
  assert.throws(() => store.save(definition(stage('a', 'a', [link('completed', 'b'), link('completed', 'c')]), stage('b', 'b'), stage('c', 'c'))), /Subagentes em paralelo/);
  assert.throws(() => store.save(definition(stage('a', 'a', [link('failed', null), link('failed', ':finish')]))), /Falha no turno.*uma conexão por gatilho/);
  assert.throws(() => store.save(definition(stage('a', 'a', [link('aprovado', null), link('aprovado', ':finish')]))), /"aprovado".*uma conexão por gatilho/);
  assert.throws(() => store.save(definition(stage('a', 'a', [link('Evento Invalido', null)]))), /identificador válido/);
  assert.throws(() => store.save(definition(stage('a', 'a', [{ ...link('completed', ':finish'), parallel: ['b'] }]), stage('b', 'b'))), /destino paralelo/);
  assert.throws(() => store.save(definition(stage('a', 'a', [{ ...link('completed', null), waitForSubagents: true }]))), /aguardar os subagentes/);
  assert.throws(() => store.save(definition(stage('a', 'a', [{ ...link('completed', ':finish'), waitForSubagents: 'yes' }]))), /espera por subagentes/);
  const withWait = (await store.save({
    ...definition(
      stage('a', 'a', [{ ...link('completed', 'review'), parallel: ['q1'], waitForSubagents: true }]),
      { ...stage('q1', 'q1'), execution: 'subagent' },
      stage('review', 'review'),
    ),
    id: 'with-wait',
  })).find(item => item.id === 'with-wait');
  assert.equal(withWait.steps[0].transitions[0].waitForSubagents, true);
  await store.remove('with-wait');
  assert.throws(() => store.save(definition({ ...stage('a', 'a'), execution: 'subagent', models: { claude: { effort: 'minimal' } } })), /esforço inválido/);
  assert.throws(() => prepareWorkflow(saved, [], { request: 'task', buildPrompt: String }), /skill selecionada/);
  await reopened.remove(flow.id);
  assert.deepEqual(await reopened.list(), [other]);
});

for (const driver of [new ClaudeCodeDriver(), new CodexDriver()]) {
  test(`executa subagentes em paralelo, preserva etapas concluídas e reúne os resultados (${driver.id})`, { timeout: 20000 }, async t => {
    const cwd = await temp(t);
    const provider = path.join(cwd, driver.id);
    await fs.copyFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'), provider);
    const override = driver.id === 'claude' ? 'claude-worker' : 'codex-worker';
    const store = createWorkflowStore(path.join(cwd, 'profile'));
    const [flow] = await store.save(definition(
      stage('start', 'start', [{ ...link('completed', 'main'), parallel: ['child', 'inherited'] }]),
      stage('main', 'parallel-main', [link('completed', 'join')]),
      { ...stage('child', 'parallel-child', [link('completed', 'child-next')]), execution: 'subagent',
        models: { claude: { model: 'claude-worker' }, codex: { model: 'codex-worker', effort: 'low' } } },
      { ...stage('inherited', 'parallel-inherited', [link('completed', 'join')]), execution: 'subagent' },
      stage('child-next', 'parallel-next', [link('completed', 'join')]),
      stage('join', 'parallel-join'),
    ));
    const states = [];
    const activity = [];
    const configuration = { model: `${driver.id}-parent`, effort: 'high' };
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver, configuration,
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async state => states.push(state) });
    t.after(() => terminal.kill());
    terminal.onActivity(entry => activity.push(entry));
    const waitForIdle = () => new Promise(resolve => {
      const listener = terminal.onState(() => {
        if (terminal.state().running) return;
        listener.dispose();
        resolve(terminal.state().workflow);
      });
    });
    const log = async () => (await fs.readFile(path.join(cwd, 'events.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).value);
    const snapshot = prepare(flow, [image]);
    const stopped = waitForIdle();
    terminal.startWorkflow(snapshot);
    for (let attempt = 0; attempt < 160 && !activity.some(entry => entry.text.includes('Workflow stage: parallel-inherited')); attempt++) await delay(25);
    assert.ok(activity.some(entry => entry.text.includes('Workflow stage: parallel-inherited')));
    for (let attempt = 0; attempt < 160; attempt++) {
      if (activity.some(entry => entry.text.includes('main · Turno concluído')) && (await log()).some(entry => entry.workflowAction === 'parallel-child')) break;
      await delay(25);
    }
    assert.ok(activity.some(entry => entry.text.includes('main · Turno concluído')));
    assert.deepEqual(terminal.state().workflow.activeSteps, ['main', 'child', 'inherited']);
    const inFlight = await log();
    assert.ok(inFlight.some(entry => entry.workflowAction === 'parallel-child'));
    assert.ok(!inFlight.some(entry => entry.workflowAction === 'parallel-join'));
    const child = inFlight.find(entry => entry.workflowAction === 'parallel-child');
    assert.deepEqual([child.resumed, child.model, child.effort, child.images], [false, override, driver.id === 'claude' ? 'high' : 'low', 1]);
    const inherited = inFlight.find(entry => entry.workflowAction === 'parallel-inherited');
    assert.deepEqual([inherited.resumed, inherited.model, inherited.effort], [false, configuration.model, 'high']);
    terminal.interrupt();
    assert.equal((await stopped).status, 'interrupted');
    assert.deepEqual(states.at(-1).completed.map(step => step.id), ['start', 'main', 'inherited']);
    assert.throws(() => terminal.controlWorkflow(snapshot.id, 'resume'), /Confirme/);
    await fs.writeFile(path.join(cwd, 'allow-parallel'), '');
    const finished = waitForIdle();
    terminal.controlWorkflow(snapshot.id, 'resume', true);
    assert.equal((await finished).status, 'completed');
    const calls = await log();
    assert.equal(calls.filter(entry => entry.workflowAction === 'parallel-main').length, 1);
    assert.equal(calls.filter(entry => entry.workflowAction === 'parallel-child').length, 2);
    assert.deepEqual(calls.slice(-2).map(entry => [entry.workflowAction, entry.resumed]), [['parallel-next', true], ['parallel-join', true]]);
    assert.equal(calls.filter(entry => entry.workflowAction === 'parallel-join').length, 1);
    assert.match(calls.at(-2).prompt, /Workflow stage: parallel-child/);
    assert.match(calls.at(-1).prompt, /Workflow stage: parallel-inherited/);
    assert.match(calls.at(-1).prompt, /Workflow stage: parallel-next/);

    const approval = (id, execution) => ({ id, name: id, kind: 'text', execution, transitions: [],
      text: `approval-test ${JSON.stringify({ command: 'echo ' + id, variant: 'basic' })}` });
    const approvalRun = prepare(definition(
      stage('start', 'start-approvals', [{ ...link('completed', 'main'), parallel: ['child'] }]),
      approval('main', 'orchestrator'), approval('child', 'subagent'),
    ));
    const approvedRun = waitForIdle();
    terminal.startWorkflow(approvalRun);
    for (let attempt = 0; attempt < 160 && terminal.state().approvals.length !== 2; attempt++) await delay(25);
    const approvals = terminal.state().approvals;
    assert.equal(approvals.length, 2);
    assert.notEqual(approvals[0].id, approvals[1].id);
    assert.equal(terminal.decide(approvals[0].id, false), true);
    assert.equal(terminal.decide(approvals[1].id, true), true);
    assert.equal((await approvedRun).status, 'completed');
    assert.ok(activity.some(entry => entry.text === 'Permission denied'));
    assert.ok(activity.some(entry => entry.text === 'Permission granted'));
  });

  test(`encadeia eventos e skills na mesma conversa (${driver.id})`, { timeout: 20000 }, async t => {
    const directory = await temp(t);
    const cwd = path.join(directory, 'project');
    await fs.mkdir(cwd);
    const provider = path.join(cwd, driver.id);
    await fs.copyFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'), provider);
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

test('prepara subagentes sem o prompt inicial do usuário e injeta o contexto acumulado do orquestrador', () => {
  const history = [
    { kind: 'user', text: 'Pedido cru que não deve ir para o subagente' },
    { kind: 'assistant', text: 'Primeiro resumo do orquestrador' },
    { kind: 'notice', text: 'Aviso visual' },
    { kind: 'handoff', source: 'Agente A', text: 'Repasse consolidado' },
  ];
  assert.deepEqual(extractOrchestratorContext(history), [
    { origem: 'orquestrador', resumo: 'Primeiro resumo do orquestrador' },
    { origem: 'Agente A', resumo: 'Repasse consolidado' },
  ]);

  const flow = definition(
    stage('planejar', 'plan', [link('completed', 'executar')]),
    stage('executar', 'exec', [{ ...link('completed', 'fechar'), parallel: ['revisar-texto', 'revisar-skill'], waitForSubagents: true }]),
    { ...stage('revisar-texto', 'review-text'), execution: 'subagent' },
    { id: 'revisar-skill', name: 'revisar-skill', kind: 'skill', skill: catalog[0], execution: 'subagent', transitions: [] },
    stage('fechar', 'close'),
  );
  const run = prepareWorkflow(flow, catalog, {
    request: 'PROMPT_INICIAL_SECRETO',
    message: 'PROMPT_INICIAL_SECRETO',
    images: [],
    buildPrompt: text => text,
    orchestratorHistory: history,
  });
  run.completed.push(
    { id: 'planejar', name: 'planejar', execution: 'orchestrator', event: 'Turno concluído', targets: ['executar'], report: 'Plano definido em src/a.ts' },
    { id: 'executar', name: 'executar', execution: 'orchestrator', event: 'Turno concluído', targets: ['revisar-texto', 'revisar-skill', 'fechar'], report: 'Implementação concluída em src/a.ts' },
  );

  for (const id of ['revisar-texto', 'revisar-skill']) {
    const step = run.steps.find(item => item.id === id);
    const { prompt } = workflowInput(run, step);
    assert.ok(!prompt.includes('PROMPT_INICIAL_SECRETO'));
    assert.ok(!prompt.includes('Pedido cru que não deve ir para o subagente'));
    assert.ok(!prompt.includes('Tarefa do usuário:'));
    assert.match(prompt, /Primeiro resumo do orquestrador/);
    assert.match(prompt, /Repasse consolidado/);
    assert.match(prompt, /Plano definido em src\/a\.ts/);
    assert.match(prompt, /Implementação concluída em src\/a\.ts/);
  }

  const contextPrompt = memory.buildContextPrompt(
    { name: 'Geral', location: '/tmp/ctx', projectNotes: 'Notas', runs: [{ id: 'orch-1', task: 'PROMPT_INICIAL_SECRETO', handoff: 'Resumo salvo' }] },
    'orch-1',
    'Instrução da etapa',
    { parent: { id: 'orch-1', name: 'Claude Code' }, includeParentTask: false },
  );
  assert.match(contextPrompt, /Papel: subagente/);
  assert.ok(!contextPrompt.includes('PROMPT_INICIAL_SECRETO'));
  assert.match(contextPrompt, /Resumo salvo/);
});

test('valida e persiste workflows com loop limitado, rejeitando ciclos sem limite e parâmetros inválidos', async t => {
  const directory = await temp(t);
  const store = createWorkflowStore(directory);

  // Ciclo sem loop continua rejeitado
  assert.throws(() => store.save(definition(
    stage('obter', 'fetch', [link('completed', 'avaliar')]),
    stage('avaliar', 'eval', [link('continuar', 'obter')]),
  )), /ciclo/);

  // Loop com onLimit criando ciclo sem limite é rejeitado
  assert.throws(() => store.save(definition(
    stage('obter', 'fetch', [link('completed', 'avaliar')]),
    stage('avaliar', 'eval', [{ event: 'continuar', target: 'obter', loop: { maxIterations: 3, onLimit: 'obter' } }]),
  )), /ciclo/);

  // Parâmetros inválidos de loop
  assert.throws(() => store.save(definition(
    stage('a', 'a', [{ event: 'completed', target: 'a', loop: { maxIterations: 0, onLimit: ':finish' } }]),
  )), /máximo de rodadas/);
  assert.throws(() => store.save(definition(
    stage('a', 'a', [{ event: 'completed', target: 'a', loop: { maxIterations: 51, onLimit: ':finish' } }]),
  )), /máximo de rodadas/);
  assert.throws(() => store.save(definition(
    stage('a', 'a', [{ event: 'completed', target: ':finish', loop: { maxIterations: 3, onLimit: ':finish' } }]),
  )), /etapa de destino para o loop/);
  assert.throws(() => store.save(definition(
    stage('a', 'a', [{ event: 'completed', target: 'a', loop: { maxIterations: 3, onLimit: ':finish', delaySeconds: -1 } }]),
  )), /intervalo entre rodadas/);
  assert.throws(() => store.save(definition(
    stage('a', 'a', [{ event: 'completed', target: 'a', loop: { maxIterations: 3, onLimit: ':finish', delaySeconds: 3601 } }]),
  )), /intervalo entre rodadas/);

  // Workflow de monitoramento de PR com 5 rodadas, saída antecipada e etapa pós-loop via onLimit
  const prFlow = {
    ...definition(
      { ...stage('obter-pr', 'loop-fetch-pr', [link('completed', 'avaliar-pr')]), execution: 'subagent' },
      stage('avaliar-pr', 'loop-stop-on-round', [
        link('encerrar', 'resumo'),
        { event: 'continuar', target: 'obter-pr', loop: { maxIterations: 5, onLimit: 'resumo', delaySeconds: 30 } },
      ]),
      stage('resumo', 'summary'),
    ),
    id: 'pr-monitor',
  };
  const saved = (await store.save(prFlow)).find(item => item.id === 'pr-monitor');
  assert.deepEqual(saved.steps[1].transitions[1].loop, { maxIterations: 5, onLimit: 'resumo', delaySeconds: 30 });

  // Verifica injeção de rodada no workflowInput
  const run = prepareWorkflow(saved, [], { request: 'PR #42', message: 'PR #42', images: [], buildPrompt: text => text });
  const firstInput = workflowInput(run, run.steps[0]);
  assert.match(firstInput.prompt, /Contexto do loop: rodada 1 de 5\./);
});

test('editor de workflow usa input livre numérico (type="text") para intervalo do loop', async () => {
  const source = await fs.readFile(path.join(__dirname, '../../src/features/workflows/workflows.tsx'), 'utf8');
  assert.match(source, /<label>Intervalo \(s\)<LoopDelayInput\b/, 'Intervalo (s) deve usar LoopDelayInput');
  const componentMatch = source.match(/function LoopDelayInput[\s\S]*?\n\}/);
  assert.ok(componentMatch, 'componente LoopDelayInput deve existir');
  assert.match(componentMatch[0], /type="text"/, 'LoopDelayInput deve usar type="text"');
  assert.match(componentMatch[0], /inputMode="numeric"/, 'LoopDelayInput deve usar inputMode="numeric"');
  assert.doesNotMatch(componentMatch[0], /type="number"/, 'LoopDelayInput não deve usar type="number"');
  assert.match(source, /raw\.replace\(\/\\D\+\/g,\s*''\)/, 'parseLoopDelayInput deve remover caracteres não numéricos');
});

test('prepareWorkflow e workflowSummary suportam etapa isolada, prompt editado, início parcial e reaproveitamento', () => {
  const { workflowSummary, nextWorkflowStep, finishWorkflow } = require('../../electron/services/workflows.cjs');
  const flow = {
    id: 'visual-flow',
    name: 'Fluxo Visual',
    start: 'planejar',
    steps: [
      stage('planejar', 'instrução planejar', [link('ok', 'implementar')]),
      { ...stage('implementar', 'instrução implementar', [link('completed', 'revisar')]), execution: 'subagent' },
      stage('revisar', 'instrução revisar', []),
    ],
  };

  // 1. Etapa isolada do orquestrador sem texto extra e com override de prompt
  const single = prepareWorkflow(flow, [], {
    request: '',
    message: '',
    images: [],
    buildPrompt: text => text,
    mode: 'single-step',
    startStepId: 'planejar',
    stepPromptOverride: 'PROMPT_CUSTOM_ETAPA',
  });
  assert.equal(single.runMode, 'single-step');
  assert.equal(single.entryStepId, 'planejar');
  assert.equal(single.stepId, 'planejar');
  assert.equal(single.steps[0].transitions.length, 0);
  assert.match(single.steps[0].prompt, /PROMPT_CUSTOM_ETAPA/);
  assert.doesNotMatch(single.steps[0].prompt, /workflowEvent/);
  assert.equal(single.graph.steps.length, 3);
  assert.equal(single.graph.steps[0].transitions.length, 1);

  const singleRunning = workflowSummary(single);
  assert.deepEqual(singleRunning.activeStepIds, ['planejar']);
  assert.equal(singleRunning.stepStates.planejar.status, 'running');
  assert.equal(singleRunning.totalSteps, 1);

  const singleFinished = nextWorkflowStep(single, { exitCode: 0, report: 'Plano finalizado' }, false, 'conv-1');
  assert.equal(singleFinished.status, 'completed');
  const singleDoneSummary = workflowSummary(singleFinished);
  assert.equal(singleDoneSummary.stepStates.planejar.status, 'completed');
  assert.equal(singleDoneSummary.stepStates.planejar.report, 'Plano finalizado');
  assert.equal(singleDoneSummary.graph.steps.length, 3);

  // 2. Etapa isolada configurada como subagente continua executando como subagente
  const singleSub = prepareWorkflow(flow, [], {
    request: '',
    message: '',
    images: [],
    buildPrompt: text => text,
    mode: 'single-step',
    startStepId: 'implementar',
  });
  assert.equal(singleSub.runMode, 'single-step');
  assert.deepEqual(singleSub.pending, ['implementar']);
  assert.equal(singleSub.steps.find(s => s.id === 'implementar').execution, 'subagent');

  // 3. Início a partir de etapa intermediária reaproveitando run anterior
  const previousFinished = finishWorkflow({
    ...singleFinished,
    traversedEdges: ['planejar:implementar'],
  }, 'completed');
  const resumedFrom = prepareWorkflow(flow, [], {
    request: 'Continuar revisão',
    message: 'Continuar revisão',
    images: [],
    buildPrompt: text => text,
    mode: 'from-step',
    startStepId: 'revisar',
    reuseRun: previousFinished,
  });
  assert.equal(resumedFrom.runMode, 'from-step');
  assert.equal(resumedFrom.entryStepId, 'revisar');
  assert.equal(resumedFrom.stepStates.planejar.status, 'completed');
  assert.deepEqual(resumedFrom.traversedEdges, ['planejar:implementar']);
  const reviewInput = workflowInput(resumedFrom, resumedFrom.steps.find(s => s.id === 'revisar'));
  assert.match(reviewInput.prompt, /Plano finalizado/);
});

test('valida e preserva preferredProvider, completionCriteria, deadlocks de barreira e exportação', async t => {
  const directory = await temp(t);
  const store = createWorkflowStore(directory);

  assert.throws(
    () => store.save(definition({ ...stage('a', 'a'), preferredProvider: 'unknown' })),
    /Provedor preferido inválido/,
  );
  assert.throws(
    () => store.save(definition({ ...stage('a', 'a'), completionCriteria: [] })),
    /1 a 10 critérios/,
  );
  assert.throws(
    () => store.save(definition({ ...stage('a', 'a'), completionCriteria: ['   '] })),
    /1 a 300 caracteres/,
  );
  assert.throws(
    () => store.save(definition({ ...stage('a', 'a'), completionCriteria: ['x'.repeat(301)] })),
    /1 a 300 caracteres/,
  );
  assert.throws(
    () => store.save(definition({ ...stage('a', 'a'), completionCriteria: Array.from({ length: 11 }, (_, i) => `Criterio ${i}`) })),
    /1 a 10 critérios/,
  );
  assert.throws(
    () => store.save(definition({ ...stage('a', 'a'), completionCriteria: ['ok\0bad'] })),
    /Critério de conclusão inválido/,
  );

  // Deadlock de waitForSubagents: target é ancestral do subagente paralelo em arestas non-loop
  assert.throws(
    () => store.save(definition(
      stage('start', 'start', [{ event: 'completed', target: 'antes', parallel: ['sub'], waitForSubagents: true }]),
      stage('antes', 'antes', [link('completed', 'sub')]),
      { ...stage('sub', 'sub'), execution: 'subagent' },
    )),
    /deadlock/i,
  );

  // Deadlock de waitForSubagents: target === step.id sem loop
  assert.throws(
    () => store.save(definition(
      stage('start', 'start', [{ event: 'completed', target: 'start', waitForSubagents: true }]),
    )),
    /ciclo|deadlock/i,
  );

  const flow = {
    id: 'multi-provider-flow',
    name: 'Fluxo Multi-Provedor',
    start: 'planejar',
    steps: [
      {
        ...stage('planejar', 'plan', [{ event: 'completed', target: 'consolidar', parallel: ['backend'], waitForSubagents: true }]),
        preferredProvider: 'claude',
        completionCriteria: ['  Listar arquivos afetados  ', 'Listar arquivos afetados', 'Definir testes'],
      },
      {
        ...stage('backend', 'backend', [link('completed', 'consolidar')]),
        execution: 'subagent',
        preferredProvider: 'codex',
        completionCriteria: ['Implementar endpoint'],
      },
      {
        ...stage('consolidar', 'merge'),
        preferredProvider: 'antigravity',
        completionCriteria: ['Validar integração'],
      },
    ],
  };
  const [saved] = await store.save(flow);
  assert.equal(saved.steps[0].preferredProvider, 'claude');
  assert.deepEqual(saved.steps[0].completionCriteria, ['Listar arquivos afetados', 'Definir testes']);

  const exported = buildWorkflowExportPayload(saved);
  assert.equal(exported.workflow.steps[0].preferredProvider, 'claude');
  assert.deepEqual(exported.workflow.steps[1].completionCriteria, ['Implementar endpoint']);

  const run = prepareWorkflow(saved, [], {
    request: 'Construir módulo',
    message: 'Construir módulo',
    images: [],
    buildPrompt: text => text,
    mode: 'single-step',
    startStepId: 'planejar',
  });
  assert.ok(Array.isArray(run.pending), 'preferredProvider deve ativar modo concurrent mesmo em single-step');
  assert.equal(run.graph.steps[0].preferredProvider, 'claude');
  assert.deepEqual(run.graph.steps[0].completionCriteria, ['Listar arquivos afetados', 'Definir testes']);
  assert.match(run.steps[0].prompt, /Critérios de conclusão obrigatórios desta etapa:/);
  assert.match(run.steps[0].prompt, /1\. Listar arquivos afetados/);
  assert.match(run.steps[0].prompt, /2\. Definir testes/);

  // Respeita limite de 16000 chars quando completionCriteria estoura o orçamento
  const oversizedFlow = definition({
    ...stage('a', 'x'.repeat(15900)),
    completionCriteria: ['Critério adicional longo'],
  });
  assert.throws(
    () => prepareWorkflow(oversizedFlow, [], { request: '', message: '', images: [], buildPrompt: text => text }),
    /16000|Reduza/,
  );
});

test('garante convergência única em barreiras, DAGs simétrico/assimétrico, falha parcial e deduplicação de reports', () => {
  // 1. Barreira com subagentes que também têm transição apontando para barrier.target
  const barrierFlow = definition(
    stage('start', 'start', [{ event: 'completed', target: 'join', parallel: ['subA', 'subB'], waitForSubagents: true }]),
    { ...stage('subA', 'subA', [link('completed', 'join')]), execution: 'subagent' },
    { ...stage('subB', 'subB', [link('completed', 'join')]), execution: 'subagent' },
    stage('join', 'join'),
  );
  let run = prepareWorkflow(barrierFlow, [], { request: 'R', message: 'R', images: [], buildPrompt: t => t });
  run = nextWorkflowBatch(run, [{ step: run.steps[0], result: { exitCode: 0, report: 'Start OK' }, provider: 'claude' }]);
  assert.deepEqual(new Set(run.pending), new Set(['subA', 'subB']));
  assert.equal(run.barriers.length, 1);

  // subA conclui apontando para join enquanto subB ainda está na barreira: join NÃO entra em pending antes da barreira drenar
  const subA = run.steps.find(s => s.id === 'subA');
  run = nextWorkflowBatch(run, [{ step: subA, result: { exitCode: 0, report: 'SubA OK' }, provider: 'codex' }]);
  assert.equal(run.pending.includes('join'), false, 'barrier.target não deve entrar em pending enquanto subB está ativo');
  assert.equal(run.barriers[0].pending.join(','), 'subB');

  // subB conclui: barreira drena e join entra em pending uma única vez
  const subB = run.steps.find(s => s.id === 'subB');
  run = nextWorkflowBatch(run, [{ step: subB, result: { exitCode: 0, report: 'SubB OK' }, provider: 'antigravity', fallbackFrom: 'codex' }]);
  assert.deepEqual(run.pending, ['join']);
  assert.equal(run.barriers.length, 0);
  assert.equal(run.stepStates.subB.provider, 'antigravity');
  assert.equal(run.stepStates.subB.fallbackFrom, 'codex');

  const joinStep = run.steps.find(s => s.id === 'join');
  const joinInput = workflowInput(run, joinStep);
  assert.match(joinInput.prompt, /Start OK/);
  assert.match(joinInput.prompt, /SubA OK/);
  assert.match(joinInput.prompt, /SubB OK/);

  // 2. DAG assimétrico + falha parcial e retomada
  const asymFlow = definition(
    stage('root', 'root', [{ event: 'completed', target: 'fast', parallel: ['slow1'] }]),
    stage('fast', 'fast', [link('completed', 'merge')]),
    { ...stage('slow1', 'slow1', [link('completed', 'slow2')]), execution: 'subagent' },
    { ...stage('slow2', 'slow2', [link('completed', 'merge')]), execution: 'subagent' },
    stage('merge', 'merge'),
  );
  let asymRun = prepareWorkflow(asymFlow, [], { request: 'Asym', message: 'Asym', images: [], buildPrompt: t => t });
  asymRun = nextWorkflowBatch(asymRun, [{ step: asymRun.steps[0], result: { exitCode: 0, report: 'Root OK' } }]);
  const fastStep = asymRun.steps.find(s => s.id === 'fast');
  const slow1Step = asymRun.steps.find(s => s.id === 'slow1');
  // fast conclui, slow1 falha parcialmente
  asymRun = nextWorkflowBatch(asymRun, [
    { step: fastStep, result: { exitCode: 0, report: 'Fast OK' } },
    { step: slow1Step, result: { exitCode: 1, report: '' } },
  ]);
  assert.equal(asymRun.status, 'failed');
  assert.deepEqual(workflowBatch(asymRun).map(s => s.id), ['slow1'], 'merge deve aguardar slow1/slow2');
  // Retoma slow1 com sucesso -> slow2 roda -> merge roda exatamente 1 vez
  asymRun = nextWorkflowBatch(asymRun, [{ step: slow1Step, result: { exitCode: 0, report: 'Slow1 OK' } }]);
  assert.deepEqual(workflowBatch(asymRun).map(s => s.id), ['slow2']);
  const slow2Step = asymRun.steps.find(s => s.id === 'slow2');
  asymRun = nextWorkflowBatch(asymRun, [{ step: slow2Step, result: { exitCode: 0, report: 'Slow2 OK' } }]);
  assert.deepEqual(workflowBatch(asymRun).map(s => s.id), ['merge']);
  const mergeStep = asymRun.steps.find(s => s.id === 'merge');
  asymRun = nextWorkflowBatch(asymRun, [{ step: mergeStep, result: { exitCode: 0, report: 'Merged' } }]);
  assert.equal(asymRun.status, 'completed');
  assert.equal(asymRun.stepStates.merge.status, 'completed');

  // 3. workflowInput deduplica reports por (id, iteration)
  const dupRun = {
    ...asymRun,
    iteration: 1,
    completed: [
      { id: 'fast', name: 'fast', execution: 'orchestrator', event: 'Turno concluído', targets: ['merge'], report: 'Primeira', iteration: 1 },
      { id: 'fast', name: 'fast', execution: 'orchestrator', event: 'Turno concluído', targets: ['merge'], report: 'Segunda', iteration: 1 },
    ],
  };
  const dedupedPrompt = workflowInput(dupRun, mergeStep).prompt;
  assert.equal(dedupedPrompt.match(/"etapa":"fast"/g)?.length, 1);

  // 4. pending.size > 0 com workflowBatch(next).length === 0 pausa com diagnóstico em vez de lançar TypeError
  const stuckRun = prepareWorkflow(definition(
    stage('a', 'a', [link('completed', 'b')]),
    stage('b', 'b'),
  ), [], { request: '', message: '', images: [], buildPrompt: t => t });
  stuckRun.pending = ['a', 'b'];
  stuckRun.barriers = [{ from: 'a', target: 'a', pending: ['b'], sources: ['b'] }];
  const pausedDiag = nextWorkflowBatch(stuckRun, []);
  assert.equal(pausedDiag.status, 'paused');
  assert.match(pausedDiag.event, /Nenhuma etapa executável/);
});
