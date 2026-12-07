const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('node:test');
const { Bot } = require('grammy');
const { createDrivers, listProviderIds } = require('../../electron/providers/registry.cjs');
const { launchOptions } = require('../../electron/providers/models.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');
const memory = require('../../electron/services/contexts.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const { createTelegramConfigStore } = require('../../electron/services/telegram-config.cjs');
const { createTelegramBotService } = require('../../electron/services/telegram-bot.cjs');

const providerFixture = path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs');
const antigravityFixture = path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs');

function createMockBotFactory(apiCalls) {
  let msgId = 100;
  return token => {
    const bot = new Bot(token, {
      botInfo: {
        id: 888111,
        is_bot: true,
        first_name: 'ArsenalForceBot',
        username: 'arsenal_force_bot',
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      },
    });
    bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload });
      if (method === 'getMe') return { ok: true, result: bot.botInfo };
      if (method === 'sendMessage' || method === 'sendDocument') {
        msgId += 1;
        return { ok: true, result: { message_id: msgId, chat: { id: payload.chat_id, type: 'private' }, date: 1, text: payload.text || '' } };
      }
      return { ok: true, result: true };
    });
    return bot;
  };
}

function makeMsg(updateId, text, { chatId = 710, userId = 11 } = {}) {
  const cmdLen = text.startsWith('/') ? text.split(/\s+/)[0].length : 0;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: 'private' },
      from: { id: userId, is_bot: false, first_name: 'Dev', username: 'dev' },
      text,
      ...(cmdLen ? { entities: [{ offset: 0, length: cmdLen, type: 'bot_command' }] } : {}),
    },
  };
}

function makeCb(updateId, data, { chatId = 710, userId = 11, messageId = 990 } = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-force-${updateId}`,
      from: { id: userId, is_bot: false, first_name: 'Dev', username: 'dev' },
      chat_instance: 'ci-force',
      data,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: 'private' },
        text: 'msg',
      },
    },
  };
}

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error('Tempo esgotado aguardando condição de paridade de envio forçado.');
}

async function createParityHarness(t, providerId) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), `arsenal-force-parity-${providerId}-`));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const projectDir = path.join(root, 'workspace');
  await fsp.mkdir(projectDir, { recursive: true });
  const storage = await memory.openProjectStorage(root, projectDir);

  const drivers = createDrivers();
  const binaries = {};
  for (const id of listProviderIds()) {
    const target = path.join(root, id === 'antigravity' ? 'agy' : id);
    await fsp.copyFile(id === 'antigravity' ? antigravityFixture : providerFixture, target);
    binaries[id] = target;
    if (process.platform === 'win32') {
      const shimPath = `${target}.cmd`;
      await fsp.writeFile(shimPath, `@echo off\r\n"${process.execPath}" "${target}" %*\r\n`, 'utf8');
      drivers[id].detectBinaryPath = async () => shimPath;
      drivers[id].getNpmShimInvocation = async (_bin, args) => ({ command: process.execPath, commandArgs: [target, ...args] });
    } else {
      const wrapperPath = `${target}.sh`;
      await fsp.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`, 'utf8');
      await fsp.chmod(wrapperPath, 0o755);
      drivers[id].detectBinaryPath = async () => wrapperPath;
    }
  }

  const sessions = new Map();
  const commandApprovals = createCommandApprovals(root);

  let controller;
  async function launchSession(options, directory, contextStorage) {
    const driver = drivers[options.driver];
    const id = crypto.randomUUID();
    const terminal = startOrchestrator({
      command: process.execPath,
      prefix: [binaries[driver.id]],
      cwd: directory,
      driver,
      configuration: launchOptions(options, driver.id),
      commandApprovals,
      usage: {},
    });
    t.after(() => terminal.kill());

    const record = {
      pty: terminal,
      exited: false,
      contextStorage,
      contextId: options.contextId ?? 'geral',
      mode: 'interactive',
      directory,
      usage: {},
      handoffQueue: new Set(),
      conversation: conversationLog([]),
      name: driver.displayName,
      driver: driver.id,
      task: options.prompt || '',
      title: '',
      saveTitle: async () => {},
      saveModel: async () => {},
      saveProvider: async () => {},
    };
    sessions.set(id, record);
    terminal.onActivity(entry => {
      record.conversation.add(entry);
      controller.emit({ type: 'conversation-changed', id });
    });
    terminal.onPreview(() => {
      controller.emit({ type: 'conversation-preview', id, preview: terminal.preview() });
    });
    terminal.onState(() => {
      controller.emit({ type: 'conversation-changed', id });
    });
    terminal.onExit(({ exitCode }) => {
      record.exited = true;
      record.exitCode = exitCode ?? 0;
      controller.emit({ type: 'exit', id, exitCode: record.exitCode });
    });

    return {
      id,
      driver: driver.id,
      name: driver.displayName,
      mode: 'interactive',
      integrated: true,
      project: directory,
      contextId: record.contextId,
    };
  }

  controller = createSessionController({
    sessions,
    drivers,
    registry: { load: async () => [] },
    workflowStore: { list: async () => [{ id: 'wf-1', name: 'WF', steps: [] }] },
    projectStore: () => ({ load: async () => ({ projects: [{ directory: projectDir }] }), select: async () => {}, forgetSession: async () => {} }),
    activeMemoryRuns: new Map(),
    deletingSessions: new Map(),
    getProject: () => projectDir,
    selectedMemory: () => storage,
    activateProject: async () => {},
    snapshot: async () => ({
      project: projectDir,
      projects: [{ directory: projectDir, available: true }],
      selection: { contextId: 'geral' },
      harnesses: listProviderIds().map(id => ({ id, name: drivers[id].displayName, available: true })),
    }),
    withMemory: (_storage, fn) => fn(),
    launchSession,
    stopSession: async session => { session?.pty?.kill?.(); },
    prepareSessionTransfer: async () => ({ prompt: 'transfer', images: [] }),
  });

  return { root, projectDir, controller, sessions };
}

for (const providerId of listProviderIds()) {
  test(`paridade de envio forçado no chat e Telegram (${providerId})`, { timeout: 25000 }, async t => {
    const { root, projectDir, controller, sessions } = await createParityHarness(t, providerId);
    const expectedAgent = providerId === 'antigravity' ? 'antigravity' : providerId;

    const launched = await controller.launch({ project: projectDir, driver: providerId, contextId: 'geral', integrated: true });
    const record = sessions.get(launched.id);

    // 1. Reject force + workflow
    await assert.rejects(
      () => controller.sendPrompt(launched.id, 'force-urgent-turn', [], 'wf-1', [], { force: true }),
      /workflow/i,
    );

    // 2. Chat force-send interrupts slow turn and jumps ahead of queued message
    await controller.sendPrompt(launched.id, 'force-slow-turn', [], undefined, []);
    await waitFor(() => record.pty.state().running && record.pty.preview().drafts.some(d => d.text.includes('slow-turn-started')));

    await controller.sendPrompt(launched.id, 'force-urgent-turn fila', [], undefined, []);
    await controller.sendPrompt(launched.id, 'force-urgent-turn imediata', [], undefined, [], { force: true });

    await waitFor(() => !record.pty.state().running && record.conversation.history().some(e => e.text?.includes('Resposta urgente (fila)')));
    const history = record.conversation.history();
    const interruptedIdx = history.findIndex(e => e.kind === 'notice' && e.text === 'Execução interrompida.');
    const immediateIdx = history.findIndex(e => e.kind === 'assistant' && e.text.includes(`Resposta urgente (imediata) por ${expectedAgent}`));
    const queuedIdx = history.findIndex(e => e.kind === 'assistant' && e.text.includes(`Resposta urgente (fila) por ${expectedAgent}`));
    assert.ok(interruptedIdx >= 0, `[${providerId}] deveria registrar interrupção`);
    assert.ok(immediateIdx > interruptedIdx, `[${providerId}] mensagem forçada deveria responder logo após interrupção`);
    assert.ok(queuedIdx > immediateIdx, `[${providerId}] mensagem já na fila deveria executar após a forçada`);
    assert.equal(history.some(e => e.text?.includes('slow-turn-finished-too-late')), false);

    // 3. Chat forceMessage promotes an already-queued item
    await controller.sendPrompt(launched.id, 'force-slow-turn', [], undefined, []);
    await waitFor(() => record.pty.state().running && record.pty.preview().drafts.some(d => d.text.includes('slow-turn-started')));

    await controller.sendPrompt(launched.id, 'force-urgent-turn antes', [], undefined, []);
    const promotedId = await controller.sendPrompt(launched.id, 'force-urgent-turn promovida', [], undefined, []);
    assert.equal(typeof promotedId, 'string');
    controller.forceMessage(launched.id, promotedId);

    await waitFor(() => !record.pty.state().running && record.conversation.history().some(e => e.text?.includes('Resposta urgente (antes)')));
    const historyAfterPromote = record.conversation.history();
    const promotedIdx = historyAfterPromote.findIndex(e => e.kind === 'assistant' && e.text.includes(`Resposta urgente (promovida) por ${expectedAgent}`));
    const beforeIdx = historyAfterPromote.findIndex(e => e.kind === 'assistant' && e.text.includes(`Resposta urgente (antes) por ${expectedAgent}`));
    assert.ok(promotedIdx >= 0 && beforeIdx > promotedIdx, `[${providerId}] forceMessage deveria priorizar a mensagem promovida`);

    // 4. Telegram parity: /force command + inline button on queued message while running
    const configStore = createTelegramConfigStore(root);
    await configStore.updateConfig({ enabled: true, token: `999:${providerId}`, defaultDriver: providerId });
    await configStore.addUser({ id: 11, username: 'dev', name: 'Dev' });
    await configStore.setBinding('710', { project: projectDir, contextId: 'geral', sessionId: launched.id });

    const apiCalls = [];
    const service = createTelegramBotService({
      configStore,
      controller,
      createBot: createMockBotFactory(apiCalls),
      streamThrottleMs: 10,
    });
    const bot = await service.start({ polling: false });
    t.after(() => service.stop());

    // 4a. /force while running
    await controller.sendPrompt(launched.id, 'force-slow-turn', [], undefined, []);
    await waitFor(() => record.pty.state().running && record.pty.preview().drafts.some(d => d.text.includes('slow-turn-started')));

    await bot.handleUpdate(makeMsg(1, '/force force-urgent-turn telegram-cmd'));
    assert.ok(
      apiCalls.some(c => c.method === 'sendMessage' && /Execução interrompida/.test(c.payload.text || '')),
      `[${providerId}] /force deveria confirmar interrupção no Telegram`,
    );
    await waitFor(() => apiCalls.some(c => c.method === 'sendMessage' && (c.payload.text || '').includes(`Resposta urgente (telegram-cmd) por ${expectedAgent}`)));
    await waitFor(() => !record.pty.state().running);

    // 4b. Normal Telegram message while running -> inline button "Forçar envio agora"
    await controller.sendPrompt(launched.id, 'force-slow-turn', [], undefined, []);
    await waitFor(() => record.pty.state().running && record.pty.preview().drafts.some(d => d.text.includes('slow-turn-started')));

    const beforeQueueIdx = apiCalls.length;
    await bot.handleUpdate(makeMsg(2, 'force-urgent-turn telegram-btn'));
    const queuedNotice = apiCalls.slice(beforeQueueIdx).find(c =>
      c.method === 'sendMessage' && /adicionada à fila/i.test(c.payload.text || '') && c.payload.reply_markup,
    );
    assert.ok(queuedNotice, `[${providerId}] Telegram deveria exibir aviso de fila com botão de forçar envio`);
    const forceBtn = queuedNotice.payload.reply_markup.inline_keyboard.flat().find(b => /Forçar envio agora/i.test(b.text));
    assert.ok(forceBtn, `[${providerId}] botão "Forçar envio agora" deveria existir`);

    await bot.handleUpdate(makeCb(3, forceBtn.callback_data));
    await waitFor(() => apiCalls.some(c => c.method === 'sendMessage' && (c.payload.text || '').includes(`Resposta urgente (telegram-btn) por ${expectedAgent}`)));
    await waitFor(() => !record.pty.state().running);

    // 4c. /queue -> "Forçar #1" button
    await controller.sendPrompt(launched.id, 'force-slow-turn', [], undefined, []);
    await waitFor(() => record.pty.state().running && record.pty.preview().drafts.some(d => d.text.includes('slow-turn-started')));
    await controller.sendPrompt(launched.id, 'force-urgent-turn telegram-queue', [], undefined, []);

    const beforeQueueCmdIdx = apiCalls.length;
    await bot.handleUpdate(makeMsg(4, '/queue'));
    const queueMsg = apiCalls.slice(beforeQueueCmdIdx).find(c =>
      c.method === 'sendMessage' && /Mensagens na fila/i.test(c.payload.text || '') && c.payload.reply_markup,
    );
    assert.ok(queueMsg, `[${providerId}] /queue deveria listar mensagens na fila`);
    const forceQueueBtn = queueMsg.payload.reply_markup.inline_keyboard.flat().find(b => /Forçar #1/i.test(b.text));
    assert.ok(forceQueueBtn, `[${providerId}] /queue deveria exibir botão "Forçar #1"`);

    await bot.handleUpdate(makeCb(5, forceQueueBtn.callback_data));
    await waitFor(() => apiCalls.some(c => c.method === 'sendMessage' && (c.payload.text || '').includes(`Resposta urgente (telegram-queue) por ${expectedAgent}`)));
    await waitFor(() => !record.pty.state().running);
  });
}
