const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createWorkflowStore, prepareWorkflow } = require('../../electron/services/workflows.cjs');
const { createSubagentScheduler, subagentResources } = require('../../electron/services/subagent-scheduler.cjs');

const stage = (id, text, transitions = [], extra = {}) => ({
  id, name: id, kind: 'text', text: `workflow-test: ${text}`, transitions, ...extra,
});
const definition = (...steps) => ({ id: 'quality-flow', name: 'Qualidade e Ajustes', start: steps[0].id, steps });
const prepare = workflow => prepareWorkflow(workflow, [], {
  request: 'Implementar feature', message: 'Implementar feature', images: [], buildPrompt: request => request,
});

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wf-wait-'));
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
  test(`serializa escopos conflitantes e mantém escopo independente em paralelo (${driver.id})`, { timeout: 25000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const scheduler = createSubagentScheduler();
    const store = createWorkflowStore(path.join(cwd, 'profile'));
    const [flow] = await store.save(definition(
      stage('preparar', 'prepare', [{ event: 'completed', target: 'editar', parallel: ['ler-api', 'ler-testes'] }]),
      stage('editar', 'parallel-child', [], { execution: 'subagent', subagentScope: { write: ['src/api'] } }),
      stage('ler-api', 'read-api', [], { execution: 'subagent', subagentScope: { read: ['src/api/schema.ts'] } }),
      stage('ler-testes', 'read-tests', [], { execution: 'subagent', subagentScope: { read: ['tests'] } }),
    ));
    const started = [];
    const terminal = startOrchestrator({ command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {}, newIdentity: '87654321-1234-1234-1234-123456789abc', saveWorkflow: async () => {},
      async launchWorkflowChild(child) {
        const resources = subagentResources(cwd, child.scope);
        const release = await scheduler.acquire({ resources, signal: child.signal, onWait: child.onWait });
        try {
          const worker = child.start();
          worker.onExit(release);
          started.push(child.step);
        } catch (error) {
          release();
          throw error;
        }
      },
    });
    t.after(() => terminal.kill());
    const done = waitForIdle(terminal);
    terminal.startWorkflow(prepare(flow));
    for (let attempt = 0; attempt < 100 && !started.includes('ler-testes'); attempt++) await delay(25);
    try {
      assert.deepEqual(new Set(started), new Set(['editar', 'ler-testes']));
    } finally { await fs.writeFile(path.join(cwd, 'allow-parallel'), ''); }
    assert.equal((await done).status, 'completed');
    assert.equal(started.at(-1), 'ler-api');
    const logs = await readEvents(cwd);
    assert.ok(logs.some(event => event.workflowAction === 'read-api' && event.prompt.includes('src/api/schema.ts')));
  });

  test(`aguarda todos os subagentes paralelos finalizarem e entregarem feedback antes da próxima etapa (${driver.id})`, { timeout: 25000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const store = createWorkflowStore(path.join(cwd, 'profile'));
    const [flow] = await store.save(definition(
      stage('implementar', 'implement', [{
        event: 'completed', target: 'revisar-ajustes', parallel: ['qualidade-rapida', 'qualidade-lenta'], waitForSubagents: true,
      }]),
      stage('qualidade-rapida', 'quality-fast', [], { execution: 'subagent' }),
      stage('qualidade-lenta', 'parallel-child', [], { execution: 'subagent' }),
      stage('revisar-ajustes', 'apply-fixes'),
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

    // Aguarda qualidade-rapida e qualidade-lenta terem iniciado, mas qualidade-lenta ainda bloqueada
    for (let attempt = 0; attempt < 200; attempt++) {
      const events = await readEvents(cwd);
      if (events.some(e => e.workflowAction === 'quality-fast') && events.some(e => e.workflowAction === 'parallel-child')) break;
      await delay(25);
    }
    await delay(120);
    const midEvents = await readEvents(cwd);
    assert.ok(midEvents.some(e => e.workflowAction === 'quality-fast'), 'subagente rápido deve ter executado');
    assert.ok(midEvents.some(e => e.workflowAction === 'parallel-child'), 'subagente lento deve estar em execução');
    assert.ok(!midEvents.some(e => e.workflowAction === 'apply-fixes'), 'revisar-ajustes não pode iniciar antes de todos os subagentes terminarem');

    // Libera o subagente lento e aguarda conclusão do workflow
    await fs.writeFile(path.join(cwd, 'allow-parallel'), '');
    const finished = await done;
    assert.equal(finished.status, 'completed');

    const finalEvents = await readEvents(cwd);
    const reviewEvent = finalEvents.find(e => e.workflowAction === 'apply-fixes');
    assert.ok(reviewEvent, 'etapa revisar-ajustes deve executar após todos os subagentes');
    assert.match(reviewEvent.prompt, /Workflow stage: quality-fast/);
    assert.match(reviewEvent.prompt, /Workflow stage: parallel-child/);
  });

  test(`pausa workflow se subagente paralelo da barreira finalizar sem feedback (${driver.id})`, { timeout: 20000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const flow = definition(
      stage('implementar', 'implement', [{
        event: 'completed', target: 'revisar-ajustes', parallel: ['qualidade-vazia'], waitForSubagents: true,
      }]),
      stage('qualidade-vazia', 'empty-report', [], { execution: 'subagent' }),
      stage('revisar-ajustes', 'apply-fixes'),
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
    const outcome = await done;
    assert.equal(outcome.status, 'paused');
    assert.match(outcome.event, /sem deixar feedback/i);
    const events = await readEvents(cwd);
    assert.ok(!events.some(e => e.workflowAction === 'apply-fixes'), 'revisar-ajustes não deve iniciar se faltou feedback');
  });

  test(`aguarda subagentes dinâmicos lançados via MCP antes de iniciar a próxima etapa (${driver.id})`, { timeout: 25000 }, async t => {
    const cwd = await temp(t);
    const provider = await copyFixture(cwd, driver);
    const flow = definition(
      stage('qualidade', 'launch-quality-mcp', [{
        event: 'completed', target: 'revisar-ajustes', waitForSubagents: true,
      }]),
      stage('revisar-ajustes', 'apply-fixes'),
    );

    const pendingChildren = [];
    const terminal = startOrchestrator({
      command: process.execPath, prefix: [provider], cwd, driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async () => {},
      loadSkills: async () => [],
      launchChatChild: async ({ task, workflowManaged }) => {
        assert.equal(workflowManaged, true);
        let resolveChild;
        const waitPromise = new Promise(resolve => { resolveChild = resolve; });
        const entry = {
          id: `sub-${pendingChildren.length + 1}`,
          task,
          finish: (exitCode, report) => resolveChild({ id: entry.id, task, exitCode, report }),
        };
        pendingChildren.push(entry);
        return {
          id: entry.id,
          wait: () => waitPromise,
          stop: () => resolveChild({ id: entry.id, task, exitCode: 130, report: '' }),
        };
      },
    });
    t.after(() => terminal.kill());
    // Modo autônomo para aprovar automaticamente os lançamentos de subagente via MCP no teste
    terminal.setAutonomous(true);

    const activity = [];
    terminal.onActivity(entry => activity.push(entry));

    const done = waitForIdle(terminal);
    terminal.startWorkflow(prepare(flow));

    // Aguarda os 2 subagentes dinâmicos serem lançados
    for (let attempt = 0; attempt < 200 && pendingChildren.length < 2; attempt++) await delay(25);
    assert.equal(pendingChildren.length, 2);

    // Conclui apenas o primeiro subagente — próxima etapa NÃO pode iniciar ainda
    pendingChildren[0].finish(0, 'Ajuste de segurança: validar entrada do usuário.');
    await delay(150);
    const midEvents = await readEvents(cwd);
    assert.ok(!midEvents.some(e => e.workflowAction === 'apply-fixes'), 'revisar-ajustes deve aguardar todos os subagentes dinâmicos');

    // Conclui o segundo subagente — agora a próxima etapa inicia recebendo ambos os feedbacks
    pendingChildren[1].finish(0, 'Ajuste de testes: cobrir caso de borda de timeout.');
    const finished = await done;
    assert.equal(finished.status, 'completed');

    const finalEvents = await readEvents(cwd);
    const reviewEvent = finalEvents.find(e => e.workflowAction === 'apply-fixes');
    assert.ok(reviewEvent, 'etapa revisar-ajustes deve executar após todos os subagentes dinâmicos');
    assert.match(reviewEvent.prompt, /Ajuste de segurança: validar entrada do usuário/);
    assert.match(reviewEvent.prompt, /Ajuste de testes: cobrir caso de borda de timeout/);
    assert.ok(activity.some(entry => entry.text.includes('Aguardando 2 subagentes finalizarem')));
  });
}
