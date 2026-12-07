const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { prepareWorkflow } = require('../../electron/services/workflows.cjs');

const INITIAL_PROMPT = 'PROMPT_INICIAL_EXCLUSIVO_ORQUESTRADOR_98765';
const PRIOR_USER_PROMPT = 'PROMPT_ANTERIOR_USUARIO_NAO_VAZAR_54321';

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wf-subctx-'));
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
  test(`subagentes de workflow não recebem o prompt inicial e recebem o contexto acumulado do orquestrador (${driver.id})`, { timeout: 25000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const catalog = [{
      id: 'review-skill',
      scope: 'project',
      name: 'Revisão Técnica',
      instructions: 'workflow-test: subagent-skill-review',
    }];
    const flow = {
      id: 'subagent-context-flow',
      name: 'Fluxo com Contexto',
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
          transitions: [{
            event: 'completed',
            target: 'consolidar',
            parallel: ['revisar-texto', 'revisar-skill'],
            waitForSubagents: true,
          }],
        },
        {
          id: 'revisar-texto',
          name: 'Revisar Texto',
          kind: 'text',
          text: 'workflow-test: subagent-text-review',
          execution: 'subagent',
          transitions: [],
        },
        {
          id: 'revisar-skill',
          name: 'Revisar Skill',
          kind: 'skill',
          skill: { id: 'review-skill', scope: 'project' },
          execution: 'subagent',
          transitions: [],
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

    const orchestratorHistory = [
      { kind: 'user', text: PRIOR_USER_PROMPT },
      { kind: 'assistant', text: 'Decisão arquitetural anterior: usar camada de serviço isolada.' },
      { kind: 'notice', text: 'Aviso visual ignorado' },
      { kind: 'handoff', source: 'Subagente anterior', text: 'Mapeamento inicial dos módulos concluído.' },
    ];

    const prepared = prepareWorkflow(flow, catalog, {
      request: INITIAL_PROMPT,
      message: INITIAL_PROMPT,
      images: [],
      buildPrompt: request => request,
      orchestratorHistory,
    });

    const terminal = startOrchestrator({
      command: process.execPath,
      prefix: [provider],
      cwd,
      driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async () => {},
    });
    t.after(() => terminal.kill());

    const done = waitForIdle(terminal);
    terminal.startWorkflow(prepared);
    const finished = await done;
    assert.equal(finished.status, 'completed');

    const events = await readEvents(cwd);
    const analyze = events.find(e => e.workflowAction === 'step-analyze');
    const implement = events.find(e => e.workflowAction === 'step-implement');
    const textSub = events.find(e => e.workflowAction === 'subagent-text-review');
    const skillSub = events.find(e => e.workflowAction === 'subagent-skill-review');
    const consolidate = events.find(e => e.workflowAction === 'step-consolidate');

    assert.ok(analyze, 'etapa analisar deve executar');
    assert.ok(implement, 'etapa implementar deve executar');
    assert.ok(textSub, 'subagente de texto deve executar');
    assert.ok(skillSub, 'subagente de skill deve executar');
    assert.ok(consolidate, 'etapa consolidar deve executar');

    // Etapas do orquestrador mantêm o pedido do usuário
    assert.ok(analyze.prompt.includes(INITIAL_PROMPT));
    assert.ok(implement.prompt.includes(INITIAL_PROMPT));

    // Subagentes NÃO recebem o prompt inicial do usuário nem prompts crus de usuário anteriores
    for (const sub of [textSub, skillSub]) {
      assert.ok(!sub.prompt.includes(INITIAL_PROMPT), `${driver.id}: subagente não deve receber o prompt inicial do orquestrador`);
      assert.ok(!sub.prompt.includes(PRIOR_USER_PROMPT), `${driver.id}: subagente não deve receber prompts crus do usuário`);
      assert.ok(!sub.prompt.includes('Tarefa do usuário:'), `${driver.id}: subagente não deve receber cabeçalho Tarefa do usuário`);

      // Subagentes recebem o contexto acumulado do orquestrador (histórico anterior + TODAS as etapas anteriores do workflow)
      assert.match(sub.prompt, /Decisão arquitetural anterior: usar camada de serviço isolada/);
      assert.match(sub.prompt, /Mapeamento inicial dos módulos concluído/);
      assert.match(sub.prompt, /Workflow stage: step-analyze/, `${driver.id}: subagente deve receber etapas anteriores além da imediatamente anterior`);
      assert.match(sub.prompt, /Workflow stage: step-implement/, `${driver.id}: subagente deve receber resultado da etapa imediatamente anterior`);
      assert.match(sub.prompt, /Contexto do que foi feito até agora no orquestrador/);
    }

    // Etapa final do orquestrador recebe o resultado de ambos os subagentes
    assert.match(consolidate.prompt, /Workflow stage: subagent-text-review/);
    assert.match(consolidate.prompt, /Workflow stage: subagent-skill-review/);
  });
}
