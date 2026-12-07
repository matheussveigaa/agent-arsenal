const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test } = require('node:test');
const { Bot } = require('grammy');
const { createDrivers, listProviderIds } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');
const memory = require('../../electron/services/contexts.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const { createTelegramConfigStore } = require('../../electron/services/telegram-config.cjs');
const { createTelegramBotService } = require('../../electron/services/telegram-bot.cjs');
const { claudeLimits, codexLimits, antigravityLimits, mergeLimits } = require('../../electron/providers/usage.cjs');

const providerFixture = path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs');
const antigravityFixture = path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs');

function createMockBotFactory(apiCalls, options = {}) {
  let msgId = 100;
  let topicId = 800;
  return token => {
    const bot = new Bot(token, {
      botInfo: {
        id: 888000,
        is_bot: true,
        first_name: 'ArsenalParityBot',
        username: 'arsenal_parity_bot',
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
      if (method === 'createForumTopic') {
        if (options.failCreateForumTopic) {
          const err = typeof options.failCreateForumTopic === 'function'
            ? options.failCreateForumTopic(payload)
            : options.failCreateForumTopic;
          if (err) {
            return { ok: false, error_code: 400, description: String(err) };
          }
        }
        topicId += 1;
        return { ok: true, result: { message_thread_id: topicId, name: payload.name, icon_color: 7322096 } };
      }
      if (method === 'editForumTopic') {
        return { ok: true, result: true };
      }
      if (method === 'sendMessage' || method === 'sendDocument') {
        msgId += 1;
        return { ok: true, result: { message_id: msgId, chat: { id: payload.chat_id, type: 'private' }, date: 1, text: payload.text || '' } };
      }
      return { ok: true, result: true };
    });
    return bot;
  };
}

function makeMsg(updateId, text, { chatId = 700, threadId, userId = 10, isForum = false, chatTitle = '' } = {}) {
  const cmdLen = text.startsWith('/') ? text.split(/\s+/)[0].length : 0;
  const isGroup = Boolean(threadId || isForum);
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: {
        id: chatId,
        type: isGroup ? 'supergroup' : 'private',
        ...(isForum ? { is_forum: true } : {}),
        ...(chatTitle ? { title: chatTitle } : {}),
      },
      from: { id: userId, is_bot: false, first_name: 'Dev', username: 'dev' },
      ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
      text,
      ...(cmdLen ? { entities: [{ offset: 0, length: cmdLen, type: 'bot_command' }] } : {}),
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
  throw new Error('Tempo esgotado aguardando resposta no Telegram.');
}

for (const providerId of listProviderIds()) {
  test(`paridade completa do Telegram com provedor real (${providerId})`, { timeout: 20000 }, async t => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `arsenal-tg-parity-${providerId}-`));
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
      drivers[id].detectBinaryPath = async () => target;
    }

    const sessions = new Map();
    const activeMemoryRuns = new Map();
    const deletingSessions = new Map();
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
        configuration: {},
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
      workflowStore: { list: async () => [] },
      projectStore: () => ({
        load: async () => ({ selected: projectDir, projects: [{ directory: projectDir }] }),
        select: async () => {},
        forgetSession: async () => {},
      }),
      activeMemoryRuns,
      deletingSessions,
      getProject: () => projectDir,
      selectedMemory: () => storage,
      activateProject: async () => {},
      snapshot: async () => ({
        project: projectDir,
        projects: [{ directory: projectDir, available: fs.existsSync(projectDir) }],
        harnesses: listProviderIds().map(id => ({ id, name: drivers[id].displayName, path: binaries[id] })),
        skills: [],
        selection: { contextId: 'geral' },
      }),
      withMemory: (_storage, action) => action(),
      launchSession,
      stopSession: async session => { if (session && !session.exited) session.pty.kill(); },
      prepareSessionTransfer: async () => ({ prompt: 'transfer', images: [] }),
    });

    const configStore = createTelegramConfigStore(root);
    await configStore.updateConfig({ enabled: true, token: `1000:${providerId}`, defaultDriver: providerId });
    await configStore.addUser({ id: 10, username: 'dev', name: 'Dev' });

    const apiCalls = [];
    let failTopicReason = null;
    const service = createTelegramBotService({
      configStore,
      controller,
      createBot: createMockBotFactory(apiCalls, { failCreateForumTopic: () => failTopicReason }),
      streamThrottleMs: 0,
    });
    const bot = await service.start({ polling: false });
    t.after(() => service.stop());

    // 0. Menu nativo '/' registrado automaticamente via setMyCommands para todos os provedores
    const setCmds = apiCalls.find(c => c.method === 'setMyCommands');
    assert.ok(setCmds && Array.isArray(setCmds.payload.commands) && setCmds.payload.commands.length >= 20, `setMyCommands ausente para ${providerId}`);

    // 1. Abrir sessão com o provedor específico via /new <provider>
    await bot.handleUpdate(makeMsg(1, `/new ${providerId}`));
    assert.equal(sessions.size, 1);
    const [sessionId, session] = [...sessions.entries()][0];
    assert.equal(session.driver, providerId);

    // 2. Verificar /status reportando o provedor correto
    await bot.handleUpdate(makeMsg(2, '/status'));
    const statusMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
    assert.ok(statusMsg.payload.text.includes(drivers[providerId].displayName));

    // 3. Alternar modo autônomo com comportamento idêntico
    await bot.handleUpdate(makeMsg(3, '/autonomous on'));
    assert.equal(session.pty.state().autonomous, true);

    // 4. Enviar prompt e receber resposta do assistente entregue no Telegram
    const beforeCount = apiCalls.filter(c => c.method === 'sendMessage').length;
    await bot.handleUpdate(makeMsg(4, 'Diga olá pelo Telegram'));

    const reply = await waitFor(() => {
      const sent = apiCalls.slice(beforeCount).filter(c => c.method === 'sendMessage');
      return sent.find(c => !c.payload.text.startsWith('⏳'));
    });
    assert.ok(reply.payload.text.length > 0, `resposta vazia para ${providerId}`);

      // 4.5. Verificar /usage exibindo percentual restante e data formatada (sem timestamp bruto) para todos os provedores
      const resetSec = Math.floor(Date.parse('2026-12-07T00:41:11Z') / 1000);
      const parsedLimits = providerId === 'claude'
        ? claudeLimits({ rateLimitType: 'five_hour', utilization: 0.25, resetsAt: resetSec })
        : providerId === 'codex'
          ? codexLimits({ rateLimitsByLimitId: { codex: { limitId: 'codex', primary: { windowDurationMins: 300, usedPercent: 25, resetsAt: resetSec } } } })
          : antigravityLimits({
              command: {
                data: {
                  groups: [{
                    name: 'Gemini Models',
                    buckets: [{ id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-07T00:41:11Z' }],
                  }],
                },
              },
            });
      session.limits = mergeLimits([], parsedLimits, true);
      await bot.handleUpdate(makeMsg(5, '/usage'));
      const usageMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
      assert.ok(usageMsg.payload.text.includes('75% restante'), `percentual ausente para ${providerId}: ${usageMsg.payload.text}`);
      assert.ok(/renova em \d{2}\/\d{2}\/\d{4}/.test(usageMsg.payload.text), `data formatada ausente para ${providerId}: ${usageMsg.payload.text}`);
      assert.ok(!usageMsg.payload.text.includes(String(resetSec)), `timestamp bruto exposto para ${providerId}: ${usageMsg.payload.text}`);

      // 5. Encerrar sessão via /stop
      await bot.handleUpdate(makeMsg(6, '/stop'));
    await waitFor(() => sessions.get(sessionId)?.exited === true);
    assert.equal(sessions.get(sessionId).exited, true);

    // 6. Paridade de Tópicos Automáticos: /setforum + /new + sync de sessão aberta no desktop
    await bot.handleUpdate(makeMsg(7, '/setforum', { chatId: -100555, isForum: true, chatTitle: 'Fórum Paridade' }));
    assert.equal((await configStore.getPublicConfig()).forumChatId, -100555);

    // 6a. /new <providerId> cria tópico automaticamente com o nome do provedor
    await bot.handleUpdate(makeMsg(8, `/new ${providerId} Tarefa ${providerId}`));
    const createdTopic = apiCalls.find(c => c.method === 'createForumTopic' && c.payload.chat_id === -100555);
    assert.ok(createdTopic, `createForumTopic não chamado para ${providerId}`);
    assert.equal(createdTopic.payload.name, `${drivers[providerId].displayName} · Tarefa ${providerId}`);

    // 6b. Sessão aberta pelo desktop (controller.launch) sincroniza criando tópico próprio no grupo configurado
    const topicsBeforeDesktop = apiCalls.filter(c => c.method === 'createForumTopic').length;
    const desktopSession = await controller.launch({
      driver: providerId,
      mode: 'interactive',
      integrated: true,
      project: projectDir,
      contextId: 'geral',
      prompt: `Desktop ${providerId}`,
    });
    const desktopTopic = await waitFor(() => {
      const topics = apiCalls.filter(c => c.method === 'createForumTopic');
      return topics.length > topicsBeforeDesktop ? topics.at(-1) : null;
    });
    assert.equal(desktopTopic.payload.chat_id, -100555);
    assert.ok(desktopTopic.payload.name.includes(drivers[providerId].displayName), `nome do tópico sem provedor para ${providerId}: ${desktopTopic.payload.name}`);

    const syncedBinding = (await configStore.findBindingsBySession(desktopSession.id))[0];
    assert.ok(syncedBinding, `binding não criado para sessão do desktop (${providerId})`);
    const syncedThreadId = Number(syncedBinding.key.split(':')[1]);
    assert.ok(Number.isInteger(syncedThreadId));

    // 6c. Enviar mensagem dentro do tópico sincronizado responde no mesmo tópico para todos os provedores
    const beforeTopicReply = apiCalls.filter(c => c.method === 'sendMessage').length;
    await bot.handleUpdate(makeMsg(9, 'Responder no tópico sincronizado', { chatId: -100555, threadId: syncedThreadId }));
    const topicReply = await waitFor(() => {
      const sent = apiCalls.slice(beforeTopicReply).filter(c => c.method === 'sendMessage' && c.payload.message_thread_id === syncedThreadId);
      return sent.find(c => !c.payload.text.startsWith('⏳'));
    });
    assert.ok(topicReply.payload.text.length > 0, `resposta no tópico vazia para ${providerId}`);

    // 6d. /new executado no tópico General (threadId 1) cria novo tópico automaticamente e não envia message_thread_id=1
    const topicsBeforeGeneralNew = apiCalls.filter(c => c.method === 'createForumTopic').length;
    await bot.handleUpdate(makeMsg(10, `/new ${providerId} General ${providerId}`, { chatId: -100555, threadId: 1, isForum: true, chatTitle: 'Fórum Paridade' }));
    assert.equal(apiCalls.filter(c => c.method === 'createForumTopic').length, topicsBeforeGeneralNew + 1);
    const generalTopic = apiCalls.filter(c => c.method === 'createForumTopic').at(-1);
    assert.equal(generalTopic.payload.name, `${drivers[providerId].displayName} · General ${providerId}`);
    assert.ok(!apiCalls.some(c => c.method === 'sendMessage' && c.payload.message_thread_id === 1), `message_thread_id=1 não deve ser enviado (${providerId})`);

    // 6e. Falha de permissão em createForumTopic exibe aviso claro em /new para todos os provedores
    failTopicReason = 'Bad Request: not enough rights to create a topic';
    await bot.handleUpdate(makeMsg(11, `/new ${providerId} SemPermissao`, { chatId: -100555, isForum: true, chatTitle: 'Fórum Paridade' }));
    const permWarnMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
    assert.ok(permWarnMsg.payload.text.includes('Gerenciar tópicos'), `aviso de permissão ausente para ${providerId}: ${permWarnMsg.payload.text}`);
    failTopicReason = null;

    // Encerrar todas as sessões abertas antes do cleanup de arquivos no Windows
    for (const [id, rec] of sessions.entries()) {
      if (!rec.exited) await controller.stop(id);
    }
    await waitFor(() => [...sessions.values()].every(rec => rec.exited === true));
  });
}
