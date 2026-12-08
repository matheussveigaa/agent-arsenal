const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { prepareWorkflow } = require('../../electron/services/workflows.cjs');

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
