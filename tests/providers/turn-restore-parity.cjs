const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');

const execFileAsync = promisify(execFile);

const { createDrivers, listProviderIds } = require('../../electron/providers/registry.cjs');
const { launchOptions } = require('../../electron/providers/models.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');
const { createCheckpointStore } = require('../../electron/services/turn-checkpoints.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const { createWorkflowStore, prepareWorkflow } = require('../../electron/services/workflows.cjs');
const { createProjectStore } = require('../../electron/services/projects.cjs');
const memory = require('../../electron/services/contexts.cjs');

const parityFixtureSource = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
const mode = process.env.ARSENAL_PARITY_PROVIDER;
const logFile = process.env.ARSENAL_PARITY_LOG;
const send = obj => console.log(JSON.stringify(obj));

function applyTurnEffects(prompt) {
  fs.appendFileSync(logFile, JSON.stringify({ mode, prompt }) + '\\n', 'utf8');
  if (/^after-restore-turn-3$/m.test(prompt)) {
    const sawNotice = prompt.includes('Aviso de restauração de arquivos');
    return sawNotice ? 'Turno 3 ciente da restauracao' : 'Turno 3 sem aviso';
  }
  if (/^after-restore-turn-4$/m.test(prompt)) {
    const repeated = prompt.includes('Aviso de restauração de arquivos');
    return repeated ? 'Turno 4 repetiu aviso' : 'Turno 4 limpo';
  }
  if (/^restore-turn-1$/m.test(prompt)) {
    fs.writeFileSync('app.txt', 'v2-turn-1\\n', 'utf8');
    return 'Turno 1 concluido';
  }
  if (/^restore-turn-2$/m.test(prompt)) {
    fs.writeFileSync('created-in-t2.txt', 'from-turn-2\\n', 'utf8');
    if (fs.existsSync('delete-in-t2.txt')) fs.unlinkSync('delete-in-t2.txt');
    return 'Turno 2 concluido';
  }
  if (/^workflow-parent-step$/m.test(prompt)) {
    fs.writeFileSync('wf-parent.txt', 'from-parent\\n', 'utf8');
    return 'Etapa pai concluida';
  }
  if (/^workflow-child-step$/m.test(prompt)) {
    fs.writeFileSync('wf-child.txt', 'from-child\\n', 'utf8');
    return 'Etapa subagente concluida';
  }
  return 'ok';
}

if (mode === 'codex') {
  const threadId = '12345678-1234-1234-1234-123456789abc';
  const turnId = 'turn-1';
  if (args.includes('app-server')) {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('close', () => process.exit(0));
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'thread/read') {
        send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
      } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        send({
          id: msg.id,
          result: {
            thread: { id: threadId },
            model: 'gpt-6.2-sol',
            reasoningEffort: 'medium',
            approvalPolicy: 'on-request',
            sandbox: { type: 'workspaceWrite' },
          },
        });
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: turnId } } });
        const reply = applyTurnEffects(msg.params.input[0].text);
        send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: reply } } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      }
    });
  } else {
    const prompt = args.at(-1);
    const reply = applyTurnEffects(prompt);
    send({ type: 'thread.started', thread_id: threadId });
    send({ type: 'item.completed', item: { type: 'agent_message', text: reply } });
  }
} else if (mode === 'claude') {
  const sessionId = '87654321-1234-1234-1234-123456789abc';
  if (args.includes('--input-format')) {
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [] } } });
      } else if (msg.type === 'user') {
        const content = msg.message.content;
        const prompt = typeof content === 'string' ? content : content[0].text;
        const reply = applyTurnEffects(prompt);
        send({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-test' });
        send({ type: 'result', result: reply });
      }
    });
  } else {
    const prompt = args.at(-1);
    const reply = applyTurnEffects(prompt);
    send({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-test' });
    send({ type: 'result', result: reply });
  }
} else if (mode === 'antigravity') {
  const sessionId = '12345678-1234-1234-1234-123456789abc';
  if (args.includes('acp')) {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('close', () => process.exit(0));
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === 'session/new' || msg.method === 'session/resume') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: [], models: { availableModels: [] } } });
      } else if (msg.method === 'session/prompt') {
        const reply = applyTurnEffects(msg.params.prompt[0].text);
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } });
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });
  } else {
    const prompt = args[args.indexOf('-p') + 1];
    const reply = applyTurnEffects(prompt);
    send({ event: 'init', conversation_id: sessionId, init: { model: 'gemini-pro' } });
    send({ event: 'result', result: { conversation_id: sessionId, status: 'SUCCESS', response: reply } });
  }
}
`;

async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Tempo esgotado aguardando condição de paridade de restauração.');
}

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

for (const providerId of listProviderIds()) {
  test(`paridade entre provedores: checkpoints por turno, restauração, conflito e aviso pós-restauração (${providerId})`, { timeout: 30000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `arsenal-restore-parity-${providerId}-`));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const workspace = path.join(root, 'workspace');
    const profile = path.join(root, 'profile');
    const scriptPath = path.join(root, 'mock-cli.cjs');
    const promptLog = path.join(root, 'prompts.log');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(profile, { recursive: true });
    await fs.writeFile(scriptPath, parityFixtureSource, 'utf8');

    // Repositório Git com commit inicial e edição local não commitada
    await git(workspace, 'init');
    await git(workspace, 'config', 'user.email', 'parity@example.com');
    await git(workspace, 'config', 'user.name', 'Parity Test');
    await fs.writeFile(path.join(workspace, 'app.txt'), 'v0-head\n', 'utf8');
    await fs.writeFile(path.join(workspace, 'delete-in-t2.txt'), 'manter antes t2\n', 'utf8');
    await git(workspace, 'add', '.');
    await git(workspace, 'commit', '-m', 'initial');

    // Edição local não commitada pré-tarefa
    await fs.writeFile(path.join(workspace, 'app.txt'), 'v1-local-uncommitted\n', 'utf8');
    await fs.writeFile(path.join(workspace, 'local-only.txt'), 'não commitado\n', 'utf8');
    const headBefore = await git(workspace, 'rev-parse', 'HEAD');

    const storage = await memory.openProjectStorage(profile, workspace);
    const drivers = createDrivers();
    const driver = drivers[providerId];
    const commandApprovals = createCommandApprovals(root);

    const sessions = new Map();
    const activeMemoryRuns = new Map();
    const deletingSessions = new Map();

    // Wrapper que injeta ARSENAL_PARITY_PROVIDER e ARSENAL_PARITY_LOG via script wrapper
    const launcherPath = path.join(root, 'launch-cli.cjs');
    await fs.writeFile(launcherPath, `
      process.env.ARSENAL_PARITY_PROVIDER = ${JSON.stringify(providerId)};
      process.env.ARSENAL_PARITY_LOG = ${JSON.stringify(promptLog)};
      require(${JSON.stringify(scriptPath)});
    `, 'utf8');

    const sessionId = randomUUID();
    const run = await memory.startRun(storage, 'geral', {
      id: sessionId,
      agent: driver.displayName,
      driver: providerId,
      mode: 'interactive',
      integrated: true,
      task: 'Teste paridade R01',
    });
    activeMemoryRuns.set(sessionId, {
      storage,
      contextId: 'geral',
      directory: workspace,
      pendingRestoreNotice: run.pendingRestoreNotice,
    });

    const checkpointStore = createCheckpointStore(memory.sessionCheckpointsDir(storage, 'geral', sessionId));
    let activeTurnStartSeq = null;
    let record;

    const pty = startOrchestrator({
      command: process.execPath,
      prefix: [launcherPath],
      cwd: workspace,
      driver,
      configuration: launchOptions({}, providerId),
      commandApprovals,
      usage: {},
      saveWorkflow: run.workflow,
      checkpoints: {
        async beforeTurn({ turnId, label }) {
          activeTurnStartSeq = (record.conversation.history().at(-1)?.seq ?? 0) + 1;
          return checkpointStore.capture({ workingDirectory: workspace, phase: 'before', turnId, label });
        },
        async afterTurn({ turnId, label, exitCode, interrupted, failed }) {
          const afterCp = await checkpointStore.capture({ workingDirectory: workspace, phase: 'after', turnId, label });
          const history = record.conversation.history();
          for (let i = history.length - 1; i >= 0; i--) {
            const entry = history[i];
            if (entry.seq < activeTurnStartSeq) break;
            if (entry.kind === 'assistant') {
              record.conversation.setCheckpoint(entry, afterCp.id, 'after');
              break;
            }
          }
          await record.saveOutput();
          activeTurnStartSeq = null;
          if (exitCode === 0 && !interrupted && !failed) {
            await run.pendingRestoreNotice(null);
          }
          return afterCp;
        },
      },
    });
    t.after(() => pty.kill());

    record = {
      pty,
      exited: false,
      contextStorage: storage,
      contextId: 'geral',
      mode: 'interactive',
      directory: workspace,
      workingDirectory: workspace,
      usage: {},
      handoffQueue: new Set(),
      conversation: conversationLog([]),
      name: driver.displayName,
      driver: providerId,
      task: 'Teste paridade R01',
      promptSync: memory.createPromptSyncState(),
      async saveOutput() {
        await run.conversation(this.conversation.history().slice());
      },
    };
    pty.onActivity(entry => {
      record.conversation.add(entry);
    });
    sessions.set(sessionId, record);

    const controller = createSessionController({
      sessions,
      drivers,
      registry: { load: async () => [] },
      workflowStore: createWorkflowStore(profile),
      projectStore: () => createProjectStore(profile),
      telemetryHistory: null,
      activeMemoryRuns,
      deletingSessions,
      getProject: () => workspace,
      selectedMemory: () => storage,
      activateProject: async () => {},
      snapshot: async () => ({}),
      withMemory: (_s, fn) => fn(),
      launchSession: async () => { throw new Error('unused'); },
      stopSession: async () => {},
      prepareSessionTransfer: async () => ({ prompt: '', images: [] }),
    });

    // Turno 1
    await controller.sendPrompt(sessionId, 'restore-turn-1');
    await waitFor(() => !pty.state().running && record.conversation.history().some(e => e.kind === 'assistant' && e.text.includes('Turno 1 concluido')));
    assert.equal(await fs.readFile(path.join(workspace, 'app.txt'), 'utf8'), 'v2-turn-1\n');

    // Turno 2
    await controller.sendPrompt(sessionId, 'restore-turn-2');
    await waitFor(() => !pty.state().running && record.conversation.history().some(e => e.kind === 'assistant' && e.text.includes('Turno 2 concluido')));
    assert.equal(await fs.readFile(path.join(workspace, 'created-in-t2.txt'), 'utf8'), 'from-turn-2\n');

    // Edição manual posterior ao Turno 2
    await fs.writeFile(path.join(workspace, 'created-in-t2.txt'), 'editado-manualmente\n', 'utf8');
    await fs.writeFile(path.join(workspace, 'manual-extra.txt'), 'manter-manual\n', 'utf8');

    const conv = await controller.readConversation(workspace, 'geral', sessionId);
    const userTurns = conv.entries.filter(e => e.kind === 'user');
    const assistantTurns = conv.entries.filter(e => e.kind === 'assistant');
    assert.equal(userTurns.length, 2);
    assert.equal(assistantTurns.length, 2);
    assert.equal(userTurns[1].checkpointPhase, 'before');
    assert.equal(assistantTurns[1].checkpointPhase, 'after');

    // Preview para antes do Turno 2 detecta conflitos e exclui local-only.txt
    const preview2 = await controller.previewCheckpoint(workspace, 'geral', sessionId, userTurns[1].checkpointId);
    const byPath = Object.fromEntries(preview2.files.map(f => [f.path, f]));
    assert.equal(byPath['created-in-t2.txt'].action, 'delete');
    assert.equal(byPath['created-in-t2.txt'].conflict, 'modified-after-turn');
    assert.equal(byPath['manual-extra.txt'].action, 'delete');
    assert.equal(byPath['manual-extra.txt'].conflict, 'created-after-turn');
    assert.equal(byPath['delete-in-t2.txt'].action, 'create');
    assert.equal(byPath['local-only.txt'], undefined);

    // Restaura tudo exceto manual-extra.txt
    const includePaths = preview2.files.filter(f => f.path !== 'manual-extra.txt').map(f => f.path);
    await controller.restoreCheckpoint(workspace, 'geral', sessionId, userTurns[1].checkpointId, {
      stateToken: preview2.stateToken,
      includePaths,
    });
    assert.equal(await fs.readFile(path.join(workspace, 'delete-in-t2.txt'), 'utf8'), 'manter antes t2\n');
    assert.equal(await fs.readFile(path.join(workspace, 'manual-extra.txt'), 'utf8'), 'manter-manual\n');
    await assert.rejects(fs.stat(path.join(workspace, 'created-in-t2.txt')));

    // Turno 3: todos os provedores devem receber aviso explícito da restauração no contexto
    await controller.sendPrompt(sessionId, 'after-restore-turn-3');
    await waitFor(() => !pty.state().running && record.conversation.history().some(e => e.kind === 'assistant' && e.text.includes('Turno 3')));
    const turn3Reply = record.conversation.history().findLast(e => e.kind === 'assistant');
    assert.equal(turn3Reply.text, 'Turno 3 ciente da restauracao', `${providerId}: provedor deve receber aviso de restauração`);

    // Turno 4: aviso já foi consumido e não deve se repetir
    await controller.sendPrompt(sessionId, 'after-restore-turn-4');
    await waitFor(() => !pty.state().running && record.conversation.history().some(e => e.kind === 'assistant' && e.text.includes('Turno 4')));
    const turn4Reply = record.conversation.history().findLast(e => e.kind === 'assistant');
    assert.equal(turn4Reply.text, 'Turno 4 limpo', `${providerId}: aviso não deve se repetir após consumido`);

    // Etapa de workflow com subagente aguardado deve ficar coberta pelo checkpoint after
    const wfSeq = prepareWorkflow({
      id: 'wf-cp-seq',
      name: 'WF Subagent',
      start: 'step-child',
      steps: [
        { id: 'step-child', name: 'Sub', kind: 'text', text: 'workflow-child-step', execution: 'subagent', transitions: [] },
      ],
    }, [], { request: 'Executar sub', buildPrompt: p => p });
    pty.startWorkflow(wfSeq);
    await waitFor(() => !pty.state().running && pty.state().workflow?.status === 'completed');
    assert.equal(await fs.readFile(path.join(workspace, 'wf-child.txt'), 'utf8'), 'from-child\n');
    const afterWfCps = await checkpointStore.list();
    const lastAfter = afterWfCps.findLast(cp => cp.phase === 'after');
    const fullAfter = await checkpointStore.get(lastAfter.id);
    assert.ok(fullAfter.files['wf-child.txt'], `${providerId}: arquivo editado por subagente de workflow deve estar no checkpoint after`);

    // Git HEAD intacto
    assert.equal(await git(workspace, 'rev-parse', 'HEAD'), headBefore);
  });
}
