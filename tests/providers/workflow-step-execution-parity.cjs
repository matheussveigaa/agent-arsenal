const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { prepareWorkflow } = require('../../electron/services/workflows.cjs');
const { subagentOptions } = require('../../electron/providers/models.cjs');

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wf-step-exec-'));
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

const sampleWorkflow = {
  id: 'chat-visual-flow',
  name: 'Fluxo Chat Visual',
  start: 'analisar',
  steps: [
    {
      id: 'analisar',
      name: 'Analisar',
      kind: 'text',
      text: 'workflow-test: step-analyze',
      transitions: [{ event: 'completed', target: 'implementar' }],
    },
    {
      id: 'implementar',
      name: 'Implementar',
      kind: 'text',
      text: 'workflow-test: step-implement',
      execution: 'subagent',
      transitions: [{ event: 'completed', target: 'consolidar' }],
    },
    {
      id: 'consolidar',
      name: 'Consolidar',
      kind: 'text',
      text: 'workflow-test: step-consolidate',
      transitions: [],
    },
  ],
};

for (const driver of [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()]) {
  test(`roteamento econômico no fluxo real de subagentes (${driver.id})`, { timeout: 30000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const light = { claude: 'claude-haiku-test', codex: 'gpt-6-luna', antigravity: 'gemini-flash' }[driver.id];
    const main = { claude: 'claude-sonnet-test', codex: 'gpt-6.2-sol', antigravity: 'gemini-pro' }[driver.id];
    const mainEfforts = driver.id === 'antigravity' ? ['low', 'high'] : ['low', 'medium', 'high'];
    const launches = [];
    const samples = [];
    let remaining = 90;
    let probes = 0;
    const terminal = startOrchestrator({
      command: process.execPath, prefix: [provider], cwd, driver, configuration: { model: main, effort: 'high' },
      saveWorkflow: async () => {}, saveTaskUsage: sample => samples.push(sample),
      getLimits: () => [{ id: 'window', minutes: 300, remaining, updatedAt: Date.now() }],
      loadModels: async () => {
        probes++;
        return [
          { id: main, efforts: mainEfforts, isDefault: true },
          { id: light, efforts: ['low', 'high'] },
        ];
      },
      launchWorkflowChild: async info => { launches.push(info.options); info.start(); },
    });
    t.after(() => terminal.kill());
    async function run(text, overrides) {
      const workflow = prepareWorkflow({ id: 'routing', name: 'Rotear', start: 'task', steps: [{
        id: 'task', name: 'Subagente', kind: 'text', text: text + '\nworkflow-test: route-task', execution: 'subagent', transitions: [],
        ...(overrides ? { models: { [driver.id]: overrides } } : {}),
      }] }, [], { request: '', message: '', images: [], buildPrompt: prompt => prompt });
      const idle = waitForIdle(terminal);
      terminal.startWorkflow(workflow);
      assert.equal((await idle).status, 'completed');
      assert(samples.some(sample => sample.id === workflow.id && sample.status === 'completed'));
    }
    await run('Localize os arquivos que declaram o tipo');
    remaining = 30;
    await run('Implemente o tratamento solicitado');
    remaining = 10;
    await run('Implemente a alteração depois do diagnóstico');
    await run('Execute os testes', { model: main, effort: 'high' });
    assert.deepEqual(launches, [{ model: light, effort: 'low' }, { model: main, effort: mainEfforts.includes('medium') ? 'medium' : 'low' },
      { model: main, effort: 'low' }, { model: main, effort: 'high' }]);
    assert.equal(probes, 1);
    assert.deepEqual(terminal.state().configuration, { model: main, effort: 'high' });
    assert.deepEqual(subagentOptions({ model: main }, { effort: 'high' }, [
      { id: main, efforts: ['low', 'high'] }, { id: light, efforts: ['low'] },
    ], 'test', []), { model: main, effort: 'high' });
  });

  test(`execução isolada (orquestrador e subagente) e início parcial com reaproveitamento (${driver.id})`, { timeout: 30000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const childLaunches = [];
    let savedWorkflow = null;
    const statesSeen = [];

    const terminal = startOrchestrator({
      command: process.execPath,
      prefix: [provider],
      cwd,
      driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async next => { savedWorkflow = next; },
      launchWorkflowChild: async info => {
        childLaunches.push(info);
        info.start();
      },
    });
    t.after(() => terminal.kill());

    terminal.onState(() => {
      const wf = terminal.state().workflow;
      if (wf) statesSeen.push(wf);
    });

    // 1. Etapa isolada do orquestrador (sem mensagem extra, com prompt editado)
    const singleOrch = prepareWorkflow(sampleWorkflow, [], {
      request: '',
      message: '',
      images: [],
      buildPrompt: prompt => prompt,
      mode: 'single-step',
      startStepId: 'analisar',
      stepPromptOverride: 'workflow-test: custom-analyze-only',
    });
    const orchPromise = waitForIdle(terminal);
    terminal.startWorkflow(singleOrch);
    const orchDone = await orchPromise;

    assert.equal(orchDone.status, 'completed');
    assert.equal(orchDone.runMode, 'single-step');
    assert.equal(orchDone.entryStepId, 'analisar');
    assert.equal(orchDone.stepStates.analisar.status, 'completed');
    assert.equal(orchDone.stepStates.implementar, undefined, 'etapa isolada não deve executar a etapa seguinte');
    assert.equal(childLaunches.length, 0);
    assert.ok(statesSeen.some(s => s.status === 'running' && s.stepStates?.analisar?.status === 'running'));

    // 2. Etapa isolada configurada como subagente continua rodando como subagente
    const singleSub = prepareWorkflow(sampleWorkflow, [], {
      request: '',
      message: '',
      images: [],
      buildPrompt: prompt => prompt,
      mode: 'single-step',
      startStepId: 'implementar',
    });
    const subPromise = waitForIdle(terminal);
    terminal.startWorkflow(singleSub);
    const subDone = await subPromise;

    assert.equal(subDone.status, 'completed');
    assert.equal(subDone.runMode, 'single-step');
    assert.equal(subDone.stepStates.implementar.status, 'completed');
    assert.equal(subDone.stepStates.consolidar, undefined, 'etapa isolada de subagente não deve avançar para consolidar');
    assert.equal(childLaunches.length, 1, 'etapa de subagente isolada deve executar via subagente');
    assert.match(childLaunches[0].name, /Implementar/);

    // 3. Início parcial (from-step) a partir de 'implementar' reaproveitando 'analisar' do primeiro run
    const previousWithAnalyze = {
      ...savedWorkflow,
      workflowId: sampleWorkflow.id,
      stepStates: {
        analisar: { status: 'completed', event: 'Turno concluído', report: 'Análise reaproveitada' },
      },
      traversedEdges: ['analisar:implementar'],
    };
    const fromStep = prepareWorkflow(sampleWorkflow, [], {
      request: '',
      message: '',
      images: [],
      buildPrompt: prompt => prompt,
      mode: 'from-step',
      startStepId: 'implementar',
      reuseRun: previousWithAnalyze,
    });
    const partialPromise = waitForIdle(terminal);
    terminal.startWorkflow(fromStep);
    const partialDone = await partialPromise;

    assert.equal(partialDone.status, 'completed');
    assert.equal(partialDone.runMode, 'from-step');
    assert.equal(partialDone.entryStepId, 'implementar');
    assert.equal(partialDone.stepStates.analisar.status, 'completed', 'deve manter etapa anterior reaproveitada');
    assert.equal(partialDone.stepStates.implementar.status, 'completed');
    assert.equal(partialDone.stepStates.consolidar.status, 'completed');
    assert.ok(partialDone.traversedEdges.includes('analisar:implementar'));
    assert.ok(partialDone.traversedEdges.includes('implementar:consolidar'));
    assert.equal(partialDone.completedCount, 3);
    assert.equal(partialDone.totalSteps, 3);
    assert.equal(childLaunches.length, 2, 'implementar executou novamente como subagente no fluxo parcial');
  });
}
