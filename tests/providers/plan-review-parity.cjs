const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { prepareWorkflow } = require('../../electron/services/workflows.cjs');
const {
  createPlanReview,
  addReviewComment,
  setTaskApproval,
  buildApprovalPrompt,
  buildRevisionPrompt,
  finalizeReview,
} = require('../../electron/services/plan-review.cjs');
const { createTelegramBotService } = require('../../electron/services/telegram-bot.cjs');
const { createTelegramConfigStore } = require('../../electron/services/telegram-config.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const { startSkillReviewWorker } = require('../../electron/services/skill-review-worker.cjs');
const memory = require('../../electron/services/contexts.cjs');

async function tempDir(t, prefix) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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

const planWorkflow = {
  id: 'plan-then-implement',
  name: 'Planejar e Implementar',
  start: 'planejar',
  steps: [
    {
      id: 'planejar',
      name: 'Planejar Spec',
      kind: 'plan-review',
      planSource: 'markdown',
      text: 'workflow-test: plan-spec',
      transitions: [{ event: 'approved', target: 'implementar' }],
    },
    {
      id: 'implementar',
      name: 'Implementar',
      kind: 'text',
      text: 'workflow-test: implement-approved',
      transitions: [],
    },
  ],
};

for (const driver of [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()]) {
  test(`paridade entre provedores: etapa plan-review no workflow pausa, aceita ajustes e avança ao aprovar (${driver.id})`, { timeout: 30000 }, async t => {
    const cwd = await tempDir(t, `arsenal-plan-wf-${driver.id}-`);
    const provider = await copyFixture(cwd, driver);
    const readyEvents = [];
    let currentReview = null;

    const terminal = startOrchestrator({
      command: process.execPath,
      prefix: [provider],
      cwd,
      driver,
      configuration: {},
      newIdentity: driver.id === 'claude' ? '87654321-1234-1234-1234-123456789abc' : undefined,
      saveWorkflow: async () => {},
      onPlanReviewReady: async ({ run, step, report }) => {
        readyEvents.push({ runId: run.id, stepId: step.id, report });
        currentReview = createPlanReview({
          source: 'workflow',
          title: `${run.name} · ${step.name}`,
          workflowRunId: run.id,
          workflowStepId: step.id,
          workflowStepName: step.name,
          documents: [{
            id: 'workflow:plan',
            name: 'plano.md',
            content: `# Plano\n\n${report || 'Resumo do plano'}\n\n## Tarefas\n- [ ] Implementar API\n- [ ] Escrever testes`,
          }],
          previousReview: currentReview,
        });
      },
    });
    t.after(() => terminal.kill());

    // 1. Inicia workflow: etapa plan-review pausa em awaiting-review
    const prepared = prepareWorkflow(planWorkflow, [], {
      request: 'Criar revisão interativa',
      buildPrompt: prompt => prompt,
    });
    const wait1 = waitForIdle(terminal);
    terminal.startWorkflow(prepared);
    const paused1 = await wait1;

    assert.equal(paused1.status, 'awaiting-review');
    assert.equal(paused1.stepStates.planejar.status, 'awaiting-review');
    assert.equal(readyEvents.length, 1);
    assert.equal(currentReview.revision, 1);

    // 2. Usuário comenta bloco e solicita ajustes -> reexecuta etapa plan-review e reabre checkpoint (Rodada 2)
    currentReview = addReviewComment(currentReview, {
      documentId: 'workflow:plan',
      blockId: currentReview.documents[0].blocks[0].id,
      text: 'Detalhar contrato de paridade.\nworkflow-test: plan-spec-revised',
    });
    const revPrompt = buildRevisionPrompt(currentReview);
    currentReview = finalizeReview(currentReview, 'changes-requested', 'desktop');

    const wait2 = waitForIdle(terminal);
    await terminal.decideWorkflowPlanReview(paused1.id, { action: 'revise', revisionPrompt: revPrompt });
    const paused2 = await wait2;

    assert.equal(paused2.status, 'awaiting-review');
    assert.equal(readyEvents.length, 2);
    assert.equal(currentReview.revision, 2);

    // 3. Usuário aprova tarefa específica e aprova o plano -> avança automaticamente para 'implementar' e conclui
    const [task1, task2] = currentReview.documents[0].tasks;
    currentReview = setTaskApproval(currentReview, task1.id, 'approved');
    currentReview = setTaskApproval(currentReview, task2.id, 'pending');
    const approvedReview = finalizeReview(currentReview, 'approved', 'desktop');
    const approvalReport = buildApprovalPrompt(approvedReview, { forWorkflow: true });

    const wait3 = waitForIdle(terminal);
    await terminal.decideWorkflowPlanReview(paused2.id, { action: 'approve', report: approvalReport });
    const finished = await wait3;

    assert.equal(finished.status, 'completed');
    assert.equal(finished.stepStates.planejar.status, 'completed');
    assert.equal(finished.stepStates.planejar.event, 'Plano aprovado');
    assert.equal(finished.stepStates.implementar.status, 'completed');
    assert.match(finished.stepStates.planejar.report, /Implementar API/);
  });

  test(`revisa todas as specs do workflow e instrui o provedor a começar pela selecionada (${driver.id})`, { timeout: 30000 }, async t => {
    const root = await tempDir(t, `arsenal-multi-spec-${driver.id}-`);
    const cwd = path.join(root, 'project');
    const oldChange = path.join(cwd, 'openspec', 'changes', 'spec-antiga');
    await fs.mkdir(oldChange, { recursive: true });
    await fs.writeFile(path.join(oldChange, 'proposal.md'), '# Especificação de outro trabalho');
    const cli = await copyFixture(root, driver);
    const storage = await memory.openProjectStorage(path.join(root, 'profile'), cwd);
    const id = randomUUID();
    const contextId = 'geral';
    const run = await memory.startRun(storage, contextId, { id, agent: driver.displayName, mode: 'interactive', integrated: true, task: 'Revisar duas specs' });
    const sessions = new Map();
    const controller = createSessionController({ sessions, selectedMemory: () => storage, withMemory: (_storage, run) => run() });
    const terminal = startOrchestrator({
      command: process.execPath, prefix: [cli], cwd, driver, configuration: {},
      newIdentity: driver.id === 'claude' ? randomUUID() : undefined,
      saveWorkflow: async () => {},
      onPlanReviewReady: ({ run, step, report }) => controller.openPlanReview(cwd, contextId, id, {
        source: 'workflow', workflowRunId: run.id, workflowStepId: step.id,
        openspecBaseline: run.openspecBaseline, markdown: report,
      }),
    });
    t.after(() => terminal.kill());
    sessions.set(id, {
      mode: 'interactive', contextStorage: storage, contextId, workingDirectory: cwd,
      conversation: {}, pty: terminal, savePlanReview: run.planReview,
    });
    const workflow = {
      ...planWorkflow,
      steps: [
        { ...planWorkflow.steps[0], planSource: 'openspec', text: 'workflow-test: create-specs' },
        planWorkflow.steps[1],
      ],
    };
    const waiting = waitForIdle(terminal);
    terminal.startWorkflow(prepareWorkflow(workflow, [], { buildPrompt: prompt => prompt }));
    assert.equal((await waiting).status, 'awaiting-review');
    const review = await controller.getPlanReview(cwd, contextId, id);
    assert.deepEqual(review.openspecChanges.map(change => change.changeName), ['api-base', 'novo-painel']);
    assert.equal(new Set(review.documents.map(doc => doc.id)).size, 5);
    const reloaded = await controller.updatePlanReview(cwd, contextId, id, { type: 'reload-openspec' });
    assert.deepEqual(reloaded.documents.map(doc => doc.id), review.documents.map(doc => doc.id));
    await assert.rejects(controller.decidePlanReview(cwd, contextId, id, { decision: 'approve' }), /Selecione/);
    const firstOpenSpec = reloaded.openspecChanges[1].relativePath;
    const finished = waitForIdle(terminal);
    const approved = await controller.decidePlanReview(cwd, contextId, id, { decision: 'approve', firstOpenSpec });
    assert.equal(approved.review.firstOpenSpec, firstOpenSpec);
    assert.equal((await finished).status, 'completed');
    const events = (await fs.readFile(path.join(root, 'events.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).value);
    const implementation = events.find(event => event.workflowAction === 'implement-approved').prompt;
    assert.match(implementation, /^Ordem de implementação definida pelo usuário: execute primeiro a especificação em `openspec\/changes\/novo-painel`/);
    assert.match(implementation, /openspec\/changes\/api-base/);
  });

  test(`paridade entre provedores: revisão OpenSpec standalone sincroniza com Telegram e aprova bidirecionalmente (${driver.id})`, { timeout: 30000 }, async t => {
    const root = await tempDir(t, `arsenal-plan-tg-${driver.id}-`);
    const profile = path.join(root, 'profile');
    const project = path.join(root, 'project');
    const changeDir = path.join(project, 'openspec', 'changes', 'spec-sync');
    await fs.mkdir(profile, { recursive: true });
    await fs.mkdir(changeDir, { recursive: true });
    await fs.writeFile(path.join(changeDir, 'proposal.md'), '# Proposal\nMelhorar revisão.\n', 'utf8');
    await fs.writeFile(path.join(changeDir, 'tasks.md'), '# Tasks\n- [ ] Tarefa 1\n- [ ] Tarefa 2\n', 'utf8');

    const storage = await memory.openProjectStorage(profile, project);
    const sessionId = randomUUID();
    const sessions = new Map();
    const promptsSent = [];

    await memory.startRun(storage, 'geral', {
      id: sessionId,
      agent: driver.displayName,
      driver: driver.id,
      mode: 'interactive',
      integrated: true,
      task: 'Revisão OpenSpec',
    });

    sessions.set(sessionId, {
      id: sessionId,
      driver: driver.id,
      name: driver.displayName,
      mode: 'interactive',
      exited: false,
      contextStorage: storage,
      contextId: 'geral',
      directory: project,
      workingDirectory: project,
      handoffQueue: new Set(),
      saveTitle: async () => {},
      conversation: { history: () => [], page: () => ({ entries: [] }) },
      pty: {
        state: () => ({ running: false, queued: 0, approvals: [], questions: [], cavemanMode: 'ultra', configuration: {} }),
        preview: () => ({ drafts: [], tools: [] }),
        push: turn => { promptsSent.push(turn.prompt); return true; },
        getWorkflow: () => undefined,
      },
    });

    const controller = createSessionController({
      sessions,
      drivers: { [driver.id]: driver },
      registry: { load: async () => [] },
      workflowStore: { list: async () => [] },
      projectStore: { list: async () => [] },
      telemetryHistory: { record: async () => {} },
      activeMemoryRuns: new Map(),
      deletingSessions: new Set(),
      getProject: () => project,
      selectedMemory: () => storage,
      activateProject: async () => {},
      snapshot: async () => ({ project, projects: [{ directory: project, available: true }], harnesses: [], skills: [], selection: { contextId: 'geral' } }),
      withMemory: async (_storage, fn) => fn(),
      launchSession: async () => { throw new Error('unused'); },
      stopSession: async () => {},
      prepareSessionTransfer: async () => {},
    });

    const configStore = createTelegramConfigStore(profile);
    await configStore.updateConfig({ enabled: true, token: '123456:TESTTOKEN' });
    await configStore.addUser({ id: 1001, username: 'dev', name: 'Dev' });
    await configStore.setBinding('9001', { project, contextId: 'geral', sessionId });

    const sentMessages = [];
    const editedMessages = [];
    let callbackHandler = null;
    const fakeApi = {
      setMyCommands: async () => {},
      sendMessage: async (chatId, text, extra = {}) => {
        const msg = { message_id: sentMessages.length + 1, chatId, text, extra };
        sentMessages.push(msg);
        return msg;
      },
      editMessageText: async (chatId, messageId, text, extra = {}) => {
        editedMessages.push({ chatId, messageId, text, extra });
        return { message_id: messageId };
      },
      editMessageReplyMarkup: async () => {},
    };
    const fakeBot = {
      api: fakeApi,
      botInfo: { id: 99, username: 'arsenal_test_bot' },
      init: async () => {},
      start: () => Promise.resolve(),
      stop: async () => {},
      use: () => {},
      command: () => {},
      on: (filter, handler) => {
        if (filter === 'callback_query:data') callbackHandler = handler;
      },
      catch: () => {},
    };

    const botService = createTelegramBotService({
      configStore,
      controller,
      createBot: () => fakeBot,
      streamThrottleMs: 0,
    });
    await botService.start({ polling: false });
    t.after(() => botService.stop());

    // Abre revisão OpenSpec pelo desktop -> Telegram recebe resumo + botões inline
    const opened = await controller.openPlanReview(project, 'geral', sessionId, {
      source: 'openspec',
      changeName: 'spec-sync',
    });
    await new Promise(resolve => setTimeout(resolve, 60));

    assert.equal(opened.source, 'openspec');
    assert.equal(opened.documents.length, 2);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /spec-sync/);
    const inlineRows = sentMessages[0].extra.reply_markup.inline_keyboard;
    const approveBtn = inlineRows[0][0];
    assert.match(approveBtn.text, /Aprovar/);

    // Usuário clica "Aprovar" no Telegram -> estado atualiza, prompt é enviado e mensagem Telegram é editada
    let callbackAnswered = '';
    await callbackHandler({
      chat: { id: 9001 },
      from: { id: 1001, username: 'dev' },
      callbackQuery: { data: approveBtn.callback_data, message: { message_id: sentMessages[0].message_id } },
      api: fakeApi,
      answerCallbackQuery: async ({ text }) => { callbackAnswered = text; },
      editMessageReplyMarkup: async () => {},
    });
    await new Promise(resolve => setTimeout(resolve, 60));

    assert.match(callbackAnswered, /aprovado/i);
    const persisted = await controller.getPlanReview(project, 'geral', sessionId);
    assert.equal(persisted.status, 'approved');
    assert.equal(persisted.decidedBy, 'telegram');
    assert.equal(promptsSent.length, 1);
    assert.match(promptsSent[0], /Plano aprovado/);
    assert.ok(editedMessages.some(msg => /Plano aprovado/.test(msg.text)));
  });

  test(`paridade entre provedores: 2º review por skill roda isolado e entra como insumo ao solicitar ajustes (${driver.id})`, { timeout: 30000 }, async t => {
    const root = await tempDir(t, `arsenal-skill-review-${driver.id}-`);
    const profile = path.join(root, 'profile');
    const project = path.join(root, 'project');
    const changeDir = path.join(project, 'openspec', 'changes', 'audit-spec');
    const skillDir = path.join(project, '.agents', 'skills', 'spec-auditor');
    await fs.mkdir(profile, { recursive: true });
    await fs.mkdir(changeDir, { recursive: true });
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(changeDir, 'proposal.md'), '# Proposal\nNovo cache distribuído.\n', 'utf8');
    await fs.writeFile(path.join(changeDir, 'tasks.md'), '# Tasks\n- [ ] Implementar cache\n', 'utf8');
    const skillPath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(skillPath, '# Spec Auditor\nVerifique invalidação de cache e fallback.\n', 'utf8');

    const storage = await memory.openProjectStorage(profile, project);
    const sessionId = randomUUID();
    const sessions = new Map();
    const promptsSent = [];
    const workerCalls = [];
    const release = path.join(root, 'finish-review');
    const started = path.join(root, 'review-started');
    const preliminary = 'Mensagem inicial de progresso';
    const finalReport = `### Parecer (${driver.id})\n${'Detalhes da análise.\n'.repeat(410)}- Definir TTL máximo e estratégia de fallback em design.md.`;
    const cli = path.join(root, 'review-provider.cjs');
    await fs.writeFile(cli, `
      const fs = require('node:fs');
      const [provider, started, release, preliminary, finalReport, ...args] = process.argv.slice(2);
      const send = value => console.log(JSON.stringify(value));
      if (provider === 'codex' && (!args.includes('--skip-git-repo-check') || !args.includes('approval_policy="never"'))) process.exit(2);
      if (provider === 'claude' && (!args.includes('--tools') || args.includes('--input-format'))) process.exit(2);
      if (provider === 'antigravity' && (!args.includes('--disable-slash-commands') || args.includes('acp'))) process.exit(2);
      if (provider === 'codex') send({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: preliminary } });
      else if (provider === 'claude') send({ type: 'assistant', message: { content: [{ type: 'text', text: preliminary }] } });
      else send({ event: 'step_update', step_update: { state: 'DONE', tool_name: preliminary } });
      fs.writeFileSync(started, 'ready');
      const timer = setInterval(() => {
        if (!fs.existsSync(release)) return;
        clearInterval(timer);
        const report = fs.readFileSync(release, 'utf8') === 'ready' && args.some(arg => arg.includes('A tentativa anterior não entregou'))
          ? '<parecer-final>\\n' + finalReport + '\\n</parecer-final>'
          : preliminary;
        if (provider === 'codex') {
          send({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: report } });
          send({ type: 'turn.completed' });
        } else if (provider === 'claude') send({ type: 'result', result: report });
        else send({ event: 'result', result: { status: 'SUCCESS', response: report } });
      }, 10);
    `);

    await memory.startRun(storage, 'geral', {
      id: sessionId,
      agent: driver.displayName,
      driver: driver.id,
      mode: 'interactive',
      integrated: true,
      task: 'Auditar spec',
    });

    sessions.set(sessionId, {
      id: sessionId,
      driver: driver.id,
      name: driver.displayName,
      mode: 'interactive',
      exited: false,
      contextStorage: storage,
      contextId: 'geral',
      directory: project,
      workingDirectory: project,
      handoffQueue: new Set(),
      saveTitle: async () => {},
      conversation: { history: () => [], page: () => ({ entries: [] }) },
      pty: {
        state: () => ({ running: false, queued: 0, approvals: [], questions: [], cavemanMode: 'ultra', configuration: {} }),
        preview: () => ({ drafts: [], tools: [] }),
        push: turn => { promptsSent.push(turn.prompt); return true; },
        getWorkflow: () => undefined,
      },
    });

    const controller = createSessionController({
      sessions,
      drivers: { [driver.id]: driver },
      registry: {
        load: async () => [{
          id: 'spec-auditor',
          scope: 'project',
          name: 'Spec Auditor',
          usable: true,
          instructions: '# Spec Auditor\nVerifique invalidação de cache e fallback.',
        }],
      },
      workflowStore: { list: async () => [] },
      projectStore: { list: async () => [] },
      telemetryHistory: { record: async () => {} },
      activeMemoryRuns: new Map(),
      deletingSessions: new Set(),
      getProject: () => project,
      selectedMemory: () => storage,
      activateProject: async () => {},
      snapshot: async () => ({ project, projects: [{ directory: project, available: true }], harnesses: [], skills: [], selection: { contextId: 'geral' } }),
      withMemory: async (_storage, fn) => fn(),
      launchSession: async () => { throw new Error('unused'); },
      stopSession: async () => {},
      prepareSessionTransfer: async () => {},
      runSkillReviewWorker: async payload => {
        workerCalls.push(payload);
        return startSkillReviewWorker({ ...payload, driver, command: process.execPath,
          prefix: [cli, driver.id, started, release, preliminary, finalReport], timeoutMs: 5000 });
      },
    });

    await controller.openPlanReview(project, 'geral', sessionId, {
      source: 'openspec',
      changeName: 'audit-spec',
    });

    const completion = controller.runPlanSkillReview(project, 'geral', sessionId, {
      skill: { id: 'spec-auditor', scope: 'project' },
      awaitCompletion: true,
    });
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await fs.access(started).then(() => true, () => false)) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await fs.access(started);
      const pending = await controller.getPlanReview(project, 'geral', sessionId);
      assert.equal(pending.skillReviews[0].status, 'running');
      assert.equal(pending.skillReviews[0].content, '');
      for (const decision of ['approve', 'revise']) {
        await assert.rejects(controller.decidePlanReview(project, 'geral', sessionId, { decision }), /Aguarde o parecer final/);
      }
      assert.equal(promptsSent.length, 0);
    } finally {
      await fs.writeFile(release, 'ready');
    }
    const afterSkill = await completion;

    assert.equal(workerCalls.length, 2);
    assert.equal(workerCalls[0].driverId, driver.id);
    assert.match(workerCalls[0].prompt, /invalidação de cache/);
    assert.equal(afterSkill.skillReviews.length, 1);
    assert.equal(afterSkill.skillReviews[0].status, 'completed');
    assert.equal(afterSkill.skillReviews[0].content, finalReport);

    const liveSession = sessions.get(sessionId);
    sessions.delete(sessionId);
    await fs.writeFile(release, 'no-final-report');
    const failed = await controller.runPlanSkillReview(project, 'geral', sessionId, {
      skill: { id: 'spec-auditor', scope: 'project' },
      awaitCompletion: true,
    });
    sessions.set(sessionId, liveSession);
    assert.deepEqual(workerCalls.map(call => call.driverId), Array(4).fill(driver.id));
    assert.equal(failed.skillReviews[1].status, 'failed');
    assert.equal(failed.skillReviews[1].content, '');
    assert.match(failed.skillReviews[1].error, /após duas tentativas/);

    const toggled = await controller.updatePlanReview(project, 'geral', sessionId, {
      type: 'toggle-skill-review',
      reviewId: afterSkill.skillReviews[0].id,
      include: true,
    });
    assert.equal(toggled.skillReviews[0].includeInRevision, true);

    const decision = await controller.decidePlanReview(project, 'geral', sessionId, { decision: 'revise' });
    assert.equal(decision.dispatched, true);
    assert.equal(promptsSent.length, 1);
    assert.match(promptsSent[0], /Insumos do 2º Review por Skill/);
    assert.match(promptsSent[0], /TTL máximo/);
    assert.ok(!promptsSent[0].includes(preliminary));
  });
}
