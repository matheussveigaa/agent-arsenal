const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDrivers, listProviderIds } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const memory = require('../../electron/services/contexts.cjs');

const providers = listProviderIds();
const drivers = createDrivers();

test('paridade entre provedores: orchestrator inicia com cavemanMode=ultra e alterna modos identicamente', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-caveman-parity-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));

  for (const providerId of providers) {
    const transport = startOrchestrator({
      cwd: profile,
      configuration: {},
      driver: drivers[providerId],
      command: process.execPath,
      prefix: [],
      commandApprovals: createCommandApprovals(profile),
    });
    t.after(() => transport.kill());

    assert.equal(transport.state().cavemanMode, 'ultra', `${providerId} deve iniciar em modo ultra`);

    let stateEvents = 0;
    const sub = transport.onState(() => { stateEvents += 1; });
    assert.equal(transport.setCavemanMode('lite'), true);
    assert.equal(transport.state().cavemanMode, 'lite');
    assert.equal(stateEvents, 1);

    // Sem mudança não emite evento extra
    assert.equal(transport.setCavemanMode('lite'), true);
    assert.equal(stateEvents, 1);

    assert.equal(transport.setCavemanMode('off'), true);
    assert.equal(transport.state().cavemanMode, 'off');
    assert.equal(transport.setCavemanMode('full'), true);
    assert.equal(transport.state().cavemanMode, 'full');
    assert.equal(transport.setCavemanMode('ultra'), true);
    assert.equal(transport.state().cavemanMode, 'ultra');
    assert.throws(() => transport.setCavemanMode('invalido'), /Modo Caveman inválido/);
    sub.dispose();
  }
});

test('paridade entre provedores: sendPrompt gera prompts e deltas idênticos para Claude, Codex e Antigravity', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-delta-parity-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const projectDir = path.join(tmp, 'repo');
  const userDataDir = path.join(tmp, 'userData');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'AGENTS.md'), 'Regra fixa do projeto para teste de paridade.\n' + 'A'.repeat(400), 'utf8');
  const storageDir = await memory.openProjectStorage(userDataDir, projectDir);

  const promptsByProvider = {};

  for (const providerId of providers) {
    await memory.saveMemory(storageDir, 'geral', 'project', 'Resumo estável do projeto.');
    const pushed = [];
    const sessionId = '11111111-1111-4111-8111-111111111111';
    let currentCaveman = 'ultra';
    const queued = [];
    const dispatch = async item => {
      const { prompt, commit } = await item.preparePrompt();
      pushed.push(prompt);
      commit();
    };
    const fakePty = {
      state: () => ({ running: false, queued: 0, approvals: [], questions: [], autonomous: false, cavemanMode: currentCaveman, pendingMessages: [] }),
      preview: () => ({ drafts: [], tools: [] }),
      setCavemanMode(mode) { currentCaveman = mode; return true; },
      push(item) { queued.push(item); return true; },
    };

    const sessions = new Map([[sessionId, {
      id: sessionId,
      driver: providerId,
      name: drivers[providerId].displayName,
      mode: 'interactive',
      directory: projectDir,
      contextStorage: storageDir,
      contextId: 'geral',
      handoffQueue: new Set(),
      conversation: { history: () => [] },
      promptSync: memory.createPromptSyncState(),
      cavemanMode: 'ultra',
      pty: fakePty,
      exited: false,
      stopping: false,
      saveTitle: () => Promise.resolve(),
    }]]);

    const controller = createSessionController({
      sessions,
      drivers,
      registry: { load: async () => [] },
      workflowStore: { list: async () => [] },
      projectStore: () => ({ load: async () => ({ projects: [] }), select: async () => {}, forgetSession: async () => {} }),
      telemetryHistory: null,
      activeMemoryRuns: new Map(),
      deletingSessions: new Set(),
      getProject: () => projectDir,
      selectedMemory: () => storageDir,
      activateProject: async () => {},
      snapshot: async () => ({}),
      withMemory: async (_storage, fn) => fn(),
      launchSession: async () => { throw new Error('não usado'); },
      stopSession: async () => {},
      prepareSessionTransfer: async () => ({ prompt: '', images: [] }),
      onEmit: () => {},
    });

    await controller.sendPrompt(sessionId, 'Primeira mensagem');
    await dispatch(queued.shift());
    await controller.sendPrompt(sessionId, 'Segunda mensagem');
    await dispatch(queued.shift());
    controller.setCavemanMode(projectDir, 'geral', sessionId, 'lite');
    await controller.sendPrompt(sessionId, 'Terceira mensagem');
    await dispatch(queued.shift());

    assert.equal(pushed.length, 3);
    assert.ok(pushed[0].includes('Instruções do AGENTS.md'), `${providerId}: 1º turno deve incluir AGENTS.md`);
    assert.ok(pushed[0].includes('Modo Caveman (ultra)'), `${providerId}: 1º turno deve incluir Caveman ultra`);
    assert.ok(!pushed[1].includes('Instruções do AGENTS.md'), `${providerId}: 2º turno não deve repetir AGENTS.md`);
    assert.ok(!pushed[1].includes('Resumo do projeto:'), `${providerId}: 2º turno não deve repetir resumo`);
    assert.ok(!pushed[2].includes('Instruções do AGENTS.md'), `${providerId}: 3º turno não deve repetir AGENTS.md`);
    assert.ok(pushed[2].includes('Modo Caveman (lite)'), `${providerId}: 3º turno deve enviar atualização para lite`);

    await memory.saveMemory(storageDir, 'geral', 'project', 'DELTA_QUE_PRECISA_CHEGAR');
    await controller.sendPrompt(sessionId, 'Mensagem removida');
    await controller.sendPrompt(sessionId, 'Mensagem que ficou');
    queued.shift();
    await dispatch(queued.shift());
    assert.match(pushed[3], /DELTA_QUE_PRECISA_CHEGAR/);

    await memory.saveMemory(storageDir, 'geral', 'project', 'DELTA_MAIS_NOVO');
    await controller.sendPrompt(sessionId, 'Envio mais antigo');
    await controller.sendPrompt(sessionId, 'Envio antecipado');
    await dispatch(queued.pop());
    await dispatch(queued.shift());
    assert.match(pushed[4], /DELTA_MAIS_NOVO/);
    assert.doesNotMatch(pushed[5], /DELTA_MAIS_NOVO/);

    promptsByProvider[providerId] = pushed;
  }

  const baseline = promptsByProvider[providers[0]];
  for (const providerId of providers.slice(1)) {
    assert.deepEqual(
      promptsByProvider[providerId],
      baseline,
      `prompts de ${providerId} devem ser 100% idênticos aos de ${providers[0]}`,
    );
  }
});
