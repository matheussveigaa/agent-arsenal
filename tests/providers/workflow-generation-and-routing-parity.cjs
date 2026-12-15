const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createWorkflowStore, prepareWorkflow } = require('../../electron/services/workflows.cjs');
const { generateWorkflow } = require('../../electron/services/workflow-generator.cjs');

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function copyAllFixtures(cwd) {
  const drivers = {
    claude: new ClaudeCodeDriver(),
    codex: new CodexDriver(),
    antigravity: new AntigravityDriver(),
  };
  const files = {};
  for (const [id, driver] of Object.entries(drivers)) {
    const target = path.join(cwd, id);
    const source = id === 'antigravity' ? 'antigravity-cli.cjs' : 'provider-cli.cjs';
    await fs.copyFile(path.join(__dirname, '..', 'fixtures', source), target);
    files[id] = { driver, command: process.execPath, prefix: [target] };
  }
  return files;
}

async function readEvents(cwd) {
  try {
    const raw = await fs.readFile(path.join(cwd, 'events.log'), 'utf8');
    return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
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

const allDrivers = [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()];

for (let idx = 0; idx < allDrivers.length; idx += 1) {
  const mainDriver = allDrivers[idx];
  const altDriverA = allDrivers[(idx + 1) % allDrivers.length];
  const altDriverB = allDrivers[(idx + 2) % allDrivers.length];

  test(`paridade de geração por pedido e OpenSpec (${mainDriver.id})`, { timeout: 30000 }, async t => {
    const cwd = await tempDir(t, `arsenal-wfgen-parity-${mainDriver.id}-`);
    const invocations = await copyAllFixtures(cwd);
    const specDir = path.join(cwd, 'openspec', 'changes', 'checkout-flow');
    await fs.mkdir(specDir, { recursive: true });
    await fs.writeFile(path.join(specDir, 'proposal.md'), '# Proposal\nFluxo de checkout.\n');
    await fs.writeFile(path.join(specDir, 'tasks.md'), '# Tasks\n- [ ] Criar API\n- [ ] Validar UI\n');

    const registry = { load: async () => [] };
    const resolveProviderInvocation = async id => invocations[id] ?? null;

    const reqGenerated = await generateWorkflow(
      { source: 'request', projectDir: cwd, request: 'Gerar fluxo wfgen-cross-provider', providerId: mainDriver.id },
      { registry, resolveProviderInvocation },
    );
    assert.equal(reqGenerated.provider, mainDriver.id);
    assert.ok(reqGenerated.workflow.steps.length >= 2);
    assert.ok(reqGenerated.workflow.steps.every(step => Array.isArray(step.completionCriteria) && step.completionCriteria.length >= 1));

    const specGenerated = await generateWorkflow(
      { source: 'openspec', projectDir: cwd, changeName: 'checkout-flow', instructions: 'Incluir testes', providerId: mainDriver.id },
      { registry, resolveProviderInvocation },
    );
    assert.equal(specGenerated.provider, mainDriver.id);
    assert.match(specGenerated.workflow.name, /OpenSpec Flow/);

    // Retry automático com fixture real
    const retried = await generateWorkflow(
      { source: 'request', projectDir: cwd, request: 'wfgen-mode:invalid-then-fix', providerId: mainDriver.id },
      { registry, resolveProviderInvocation },
    );
    assert.equal(retried.workflow.name, 'Fluxo Corrigido');
    const logs = (await readEvents(cwd)).filter(entry => entry.value?.wfGen);
    assert.ok(logs.some(entry => entry.value.retry === true), 'deve registrar a segunda tentativa corrigida no CLI');
  });

  test(`paridade de fallback com CLI único e roteamento multi-provedor com convergência única (${mainDriver.id})`, { timeout: 35000 }, async t => {
    // 1. Fallback com 1 único CLI instalado
    const singleCwd = await tempDir(t, `arsenal-wf-fallback-${mainDriver.id}-`);
    const singleInvocations = await copyAllFixtures(singleCwd);
    const singleMain = singleInvocations[mainDriver.id];
    const singleStore = createWorkflowStore(path.join(singleCwd, 'profile'));
    const [fallbackFlow] = await singleStore.save({
      id: 'fallback-flow',
      name: 'Fallback Único CLI',
      start: 'planejar',
      steps: [
        {
          id: 'planejar',
          name: 'Planejar',
          kind: 'text',
          text: 'workflow-test: plan-single',
          preferredProvider: altDriverA.id,
          completionCriteria: ['Plano pronto'],
          transitions: [{ event: 'completed', target: 'executar', parallel: ['auditar'], waitForSubagents: true }],
        },
        {
          id: 'executar',
          name: 'Executar',
          kind: 'text',
          execution: 'subagent',
          preferredProvider: altDriverB.id,
          text: 'workflow-test: exec-single',
          completionCriteria: ['Execução ok'],
          transitions: [{ event: 'completed', target: 'consolidar' }],
        },
        {
          id: 'auditar',
          name: 'Auditar',
          kind: 'text',
          execution: 'subagent',
          preferredProvider: altDriverA.id,
          text: 'workflow-test: audit-single',
          completionCriteria: ['Auditoria ok'],
          transitions: [{ event: 'completed', target: 'consolidar' }],
        },
        {
          id: 'consolidar',
          name: 'Consolidar',
          kind: 'text',
          text: 'workflow-test: join-single',
          completionCriteria: ['Consolidado'],
          transitions: [],
        },
      ],
    });
    const fallbackNotices = [];
    const fallbackTerminal = startOrchestrator({
      command: singleMain.command,
      prefix: singleMain.prefix,
      cwd: singleCwd,
      driver: singleMain.driver,
      configuration: {},
      newIdentity: mainDriver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      chatProviders: { claude: new ClaudeCodeDriver(), codex: new CodexDriver(), antigravity: new AntigravityDriver() },
      resolveProviderInvocation: async id => (id === mainDriver.id ? singleMain : null),
      saveWorkflow: async () => {},
    });
    t.after(() => fallbackTerminal.kill());
    fallbackTerminal.onActivity(entry => {
      if (entry.kind === 'notice') fallbackNotices.push(entry.text);
    });
    const fallbackDone = waitForIdle(fallbackTerminal);
    fallbackTerminal.startWorkflow(prepareWorkflow(fallbackFlow, [], { request: 'Fallback test', message: 'Fallback test', buildPrompt: p => p }));
    const fallbackResult = await fallbackDone;
    assert.equal(fallbackResult.status, 'completed');
    assert.equal(fallbackResult.stepStates.planejar.provider, mainDriver.id);
    assert.equal(fallbackResult.stepStates.planejar.fallbackFrom, altDriverA.id);
    assert.equal(fallbackResult.stepStates.executar.provider, mainDriver.id);
    assert.equal(fallbackResult.stepStates.executar.fallbackFrom, altDriverB.id);
    assert.ok(fallbackNotices.some(text => /fallback/i.test(text)), 'deve emitir notice explícito de fallback');
    const fallbackLogs = await readEvents(singleCwd);
    assert.equal(fallbackLogs.filter(e => e.value?.workflowAction === 'join-single').length, 1, 'convergência deve ocorrer 1 única vez');

    // 2. Execução multi-provedor por etapa com papéis permutados
    const multiCwd = await tempDir(t, `arsenal-wf-multi-${mainDriver.id}-`);
    const multiInvocations = await copyAllFixtures(multiCwd);
    const multiMain = multiInvocations[mainDriver.id];
    const mainConfig = {
      model: mainDriver.id === 'codex' ? 'gpt-6.2-sol' : mainDriver.id === 'claude' ? 'claude-sonnet-test' : 'gemini-pro',
      effort: 'high',
    };
    const altModels = {
      claude: { model: 'claude-haiku-test', effort: 'medium' },
      codex: { model: 'gpt-6-luna', effort: 'low' },
      antigravity: { model: 'gemini-flash', effort: 'low' },
    };
    const launchedChildren = [];
    const recordedTasks = [];
    const usageEvents = [];
    const identityEvents = [];

    const multiStore = createWorkflowStore(path.join(multiCwd, 'profile'));
    const [multiFlow] = await multiStore.save({
      id: 'permuted-multi-flow',
      name: 'Fluxo Multi-Provedor Permutado',
      start: 'orq-cruzado',
      steps: [
        {
          id: 'orq-cruzado',
          name: 'Planejar Cruzado',
          kind: 'text',
          execution: 'orchestrator',
          preferredProvider: altDriverA.id,
          models: { [altDriverA.id]: altModels[altDriverA.id] },
          text: 'workflow-test: cross-orch',
          completionCriteria: ['Plano cruzado gerado'],
          transitions: [{ event: 'completed', target: 'consolidar', parallel: ['sub-a', 'sub-b'], waitForSubagents: true }],
        },
        {
          id: 'sub-a',
          name: 'Subagente A',
          kind: 'text',
          execution: 'subagent',
          preferredProvider: altDriverB.id,
          models: { [altDriverB.id]: altModels[altDriverB.id] },
          text: 'workflow-test: sub-branch-a',
          completionCriteria: ['Ramo A entregue'],
          transitions: [{ event: 'completed', target: 'consolidar' }],
        },
        {
          id: 'sub-b',
          name: 'Subagente B',
          kind: 'text',
          execution: 'subagent',
          preferredProvider: mainDriver.id,
          text: 'workflow-test: sub-branch-b',
          completionCriteria: ['Ramo B entregue'],
          transitions: [{ event: 'completed', target: 'consolidar' }],
        },
        {
          id: 'consolidar',
          name: 'Consolidar',
          kind: 'text',
          execution: 'orchestrator',
          text: 'workflow-test: final-merge',
          completionCriteria: ['Consolidação concluída'],
          transitions: [],
        },
      ],
    });

    const mainNativeId = mainDriver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : '12345678-1234-1234-1234-123456789abc';
    const multiTerminal = startOrchestrator({
      command: multiMain.command,
      prefix: multiMain.prefix,
      cwd: multiCwd,
      driver: multiMain.driver,
      configuration: mainConfig,
      nativeId: mainNativeId,
      newIdentity: mainDriver.id === 'claude' ? mainNativeId : undefined,
      chatProviders: { claude: new ClaudeCodeDriver(), codex: new CodexDriver(), antigravity: new AntigravityDriver() },
      resolveProviderInvocation: async id => multiInvocations[id] ?? null,
      getLimits: () => [{ id: 'five_hour', remaining: 10, minutes: 300, updatedAt: Date.now() }],
      saveWorkflow: async () => {},
      saveTaskUsage: async sample => recordedTasks.push(sample),
      launchWorkflowChild: async child => {
        launchedChildren.push({ step: child.step, driver: child.driver, options: child.options });
        child.start();
        return undefined;
      },
    });
    t.after(() => multiTerminal.kill());
    multiTerminal.setAutonomous(true);
    multiTerminal.onUsage(u => usageEvents.push(u));
    multiTerminal.onIdentity(id => identityEvents.push(id));

    const multiDone = waitForIdle(multiTerminal);
    multiTerminal.startWorkflow(prepareWorkflow(multiFlow, [], { request: 'Multi-provider', message: 'Multi-provider', buildPrompt: p => p }));
    const multiResult = await multiDone;

    assert.equal(multiResult.status, 'completed');
    assert.equal(multiResult.stepStates['orq-cruzado'].provider, altDriverA.id);
    assert.equal(multiResult.stepStates['orq-cruzado'].fallbackFrom, undefined);
    assert.equal(multiResult.stepStates['sub-a'].provider, altDriverB.id);
    assert.equal(multiResult.stepStates['sub-b'].provider, mainDriver.id);
    assert.equal(multiResult.stepStates.consolidar.provider, mainDriver.id);

    // Sessão principal preservada (configuration, autonomous, sem identity sobrescrita pelo turno isolado)
    assert.deepEqual(multiTerminal.state().configuration, mainConfig);
    assert.equal(multiTerminal.state().autonomous, true);
    assert.ok(identityEvents.every(id => id === mainNativeId), 'turno isolado cross-provider não deve sobrescrever nativeId da sessão principal');

    // Usage e recordTask contabilizam o provedor do turno isolado
    assert.ok(recordedTasks.some(t => t.step === 'orq-cruzado' && t.provider === altDriverA.id));
    assert.ok(recordedTasks.some(t => t.step === 'consolidar' && t.provider === mainDriver.id));
    const latestUsage = usageEvents.at(-1);
    assert.ok(latestUsage?.byProvider?.[altDriverA.id] > 0, `usage.byProvider[${altDriverA.id}] deve ser acumulado`);

    // launchWorkflowChild recebeu driver correto e cross-provider não vazou modelo/cota do orquestrador
    const launchedSubA = launchedChildren.find(c => c.step === 'sub-a');
    assert.equal(launchedSubA?.driver, altDriverB.id);
    assert.deepEqual(launchedSubA?.options, altModels[altDriverB.id]);

    const multiLogs = await readEvents(multiCwd);
    const crossOrchLog = multiLogs.find(e => e.value?.workflowAction === 'cross-orch');
    assert.equal(crossOrchLog?.name, altDriverA.id);
    assert.equal(crossOrchLog?.value?.resumed, false);
    assert.equal(crossOrchLog?.value?.model, altModels[altDriverA.id].model);
    assert.equal(crossOrchLog?.value?.effort, altModels[altDriverA.id].effort);

    const mergeLogs = multiLogs.filter(e => e.value?.workflowAction === 'final-merge');
    assert.equal(mergeLogs.length, 1, 'convergência deve executar estritamente 1 vez');
    assert.equal(mergeLogs[0].name, mainDriver.id);
    assert.equal(mergeLogs[0].value.resumed, true, 'etapa seguinte no provedor principal deve retomar a sessão principal');
    assert.match(mergeLogs[0].value.prompt, /Workflow stage: cross-orch/);
    assert.match(mergeLogs[0].value.prompt, /Workflow stage: sub-branch-a/);
    assert.match(mergeLogs[0].value.prompt, /Workflow stage: sub-branch-b/);
  });
}
