const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Bot } = require('grammy');
const { createTelegramConfigStore } = require('../../electron/services/telegram-config.cjs');
const {
  createTelegramBotService,
  bindingKey,
  normalizeThreadId,
  formatTopicName,
  formatTopicCreationError,
  BOT_COMMANDS,
} = require('../../electron/services/telegram-bot.cjs');

function createMockBotFactory(calls, options = {}) {
  let msgId = 100;
  let topicId = 500;
  return token => {
    const bot = new Bot(token, {
      botInfo: {
        id: 999000,
        is_bot: true,
        first_name: 'AgentArsenalBot',
        username: 'agent_arsenal_test_bot',
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      },
    });
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload });
      if (method === 'getMe') {
        return { ok: true, result: bot.botInfo };
      }
      if (method === 'getChatMember' && options.chatMember) {
        const member = typeof options.chatMember === 'function' ? options.chatMember(payload) : options.chatMember;
        return { ok: true, result: member };
      }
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
      if (method === 'getFile') {
        return { ok: true, result: { file_id: payload.file_id, file_unique_id: 'u1', file_path: 'photos/test.png' } };
      }
      return { ok: true, result: true };
    });
    return bot;
  };
}

function makeMessageUpdate(updateId, { chatId = 500, userId = 42, text, threadId, photo, caption, isForum = false, chatTitle = '' } = {}) {
  const isGroup = Boolean(threadId || isForum);
  const message = {
    message_id: updateId,
    date: Math.floor(Date.now() / 1000),
    chat: {
      id: chatId,
      type: isGroup ? 'supergroup' : 'private',
      ...(isForum ? { is_forum: true } : {}),
      ...(chatTitle ? { title: chatTitle } : {}),
    },
    from: { id: userId, is_bot: false, first_name: 'Tester', username: 'tester' },
    ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
  };
  if (text !== undefined) {
    message.text = text;
    if (text.startsWith('/')) {
      const cmdLen = text.split(/\s+/)[0].length;
      message.entities = [{ offset: 0, length: cmdLen, type: 'bot_command' }];
    }
  }
  if (photo) {
    message.photo = photo;
    if (caption) message.caption = caption;
  }
  return { update_id: updateId, message };
}

function makeCallbackUpdate(updateId, { chatId = 500, userId = 42, messageId = 101, data, threadId } = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq_${updateId}`,
      from: { id: userId, is_bot: false, first_name: 'Tester', username: 'tester' },
      chat_instance: 'ci_1',
      data,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: threadId ? 'supergroup' : 'private' },
        ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
        text: 'msg',
      },
    },
  };
}

function createFakeController() {
  const events = new EventEmitter();
  const sessions = new Map();
  let seq = 0;
  let currentProject = '/workspace/app';
  const calls = [];

  const controller = {
    drivers: { claude: { id: 'claude', displayName: 'Claude Code' }, codex: { id: 'codex', displayName: 'Codex' }, antigravity: { id: 'antigravity', displayName: 'Antigravity' } },
    emit: event => events.emit('event', event),
    onEvent: fn => { events.on('event', fn); return () => events.off('event', fn); },
    getProject: () => currentProject,
    snapshot: async () => ({
      project: currentProject,
      projects: [{ directory: '/workspace/app', available: true }, { directory: '/workspace/other', available: true }],
      harnesses: [
        { id: 'claude', name: 'Claude Code', path: '/bin/claude' },
        { id: 'codex', name: 'Codex', path: '/bin/codex' },
        { id: 'antigravity', name: 'Antigravity', path: '/bin/agy' },
      ],
      skills: [{ id: 'review', scope: 'personal', name: 'Code Review', usable: true }],
      selection: { contextId: 'geral' },
    }),
    selectProject: async dir => { currentProject = dir; calls.push(['selectProject', dir]); return controller.snapshot(); },
    listContexts: async () => [{ id: 'geral', name: 'Geral' }],
    readContext: async () => ({
      id: 'geral',
      name: 'Geral',
      projectNotes: 'Notas do projeto',
      contextNotes: 'Notas do contexto',
      agents: [...sessions.values()].map(s => ({ id: s.id, agent: s.name, driver: s.driver, title: s.title, mode: 'interactive', handoff: s.handoff || '' })),
    }),
    createContext: async (_proj, name) => ({ id: 'ctx-new', name }),
    saveMemory: async (proj, ctxId, kind, text) => calls.push(['saveMemory', proj, ctxId, kind, text]),
    saveHandoff: async (proj, ctxId, sessId, text) => {
      calls.push(['saveHandoff', proj, ctxId, sessId, text]);
      const s = sessions.get(sessId);
      if (s) s.handoff = text;
    },
    launch: async (opts, meta) => {
      seq += 1;
      const id = `00000000-0000-0000-0000-00000000000${seq}`;
      const record = {
        id,
        driver: opts.driver,
        name: controller.drivers[opts.driver].displayName,
        mode: 'interactive',
        integrated: true,
        project: opts.project,
        contextId: opts.contextId,
        title: opts.prompt || '',
        exited: false,
        usage: { total: 420, current: 200 },
        limits: [{ id: 'five_hour', remaining: 88, resetsAt: 1796604071 }],
        state: {
          running: false,
          queued: 0,
          approvals: [],
          questions: [],
          autonomous: false,
          configuration: { model: 'default' },
          pendingMessages: [],
        },
        preview: { drafts: [], tools: [] },
        history: [],
      };
      sessions.set(id, record);
      calls.push(['launch', opts, meta]);
      return record;
    },
    resumeAgent: async opts => {
      const existing = sessions.get(opts.id);
      if (!existing) throw new Error('Sessão inexistente');
      existing.exited = false;
      calls.push(['resumeAgent', opts]);
      return existing;
    },
    deleteAgent: async (proj, ctxId, id) => { sessions.delete(id); calls.push(['deleteAgent', proj, ctxId, id]); },
    sendPrompt: async (id, text, images, workflowId, skills) => {
      calls.push(['sendPrompt', id, text, images, workflowId, skills]);
      const s = sessions.get(id);
      s.history.push({ kind: 'user', text });
    },
    controlWorkflow: (id, runId, action, confirmed) => calls.push(['controlWorkflow', id, runId, action, confirmed]),
    interrupt: id => calls.push(['interrupt', id]),
    stop: async id => { const s = sessions.get(id); if (s) s.exited = true; calls.push(['stop', id]); },
    removeMessage: (id, msgId) => calls.push(['removeMessage', id, msgId]),
    decideApproval: (proj, ctxId, id, reqId, allowed, remember) => {
      calls.push(['decideApproval', id, reqId, allowed, remember]);
      const s = sessions.get(id);
      s.state.approvals = s.state.approvals.filter(a => a.id !== reqId);
      controller.emit({ type: 'conversation-changed', id });
    },
    setAutonomous: (proj, ctxId, id, enabled) => {
      const s = sessions.get(id);
      s.state.autonomous = enabled;
      calls.push(['setAutonomous', id, enabled]);
    },
    answerQuestion: (proj, ctxId, id, reqId, answers) => {
      calls.push(['answerQuestion', id, reqId, answers]);
      const s = sessions.get(id);
      s.state.questions = s.state.questions.filter(q => q.id !== reqId);
      controller.emit({ type: 'conversation-changed', id });
    },
    refreshSessionLimits: () => calls.push(['refreshSessionLimits']),
    harnessModels: async () => [{ id: 'model-a', label: 'Model A' }, { id: 'model-b', label: 'Model B' }],
    changeSessionModel: async (proj, ctxId, id, opts) => {
      const s = sessions.get(id);
      s.state.configuration.model = opts.model;
      calls.push(['changeSessionModel', id, opts]);
    },
    changeSessionProvider: async (proj, ctxId, id, provider) => {
      const s = sessions.get(id);
      s.driver = provider;
      s.name = controller.drivers[provider].displayName;
      calls.push(['changeSessionProvider', id, provider]);
      controller.emit({ type: 'session-provider', id, provider: { driver: provider, name: s.name } });
    },
    getSessionInfo: id => sessions.get(id) || null,
    listLiveSessions: () => [...sessions.values()],
    listWorkflows: async () => [{ id: 'wf-1', name: 'Revisão Completa' }],
    listSkills: async () => [{ id: 'review', scope: 'personal', name: 'Code Review', usable: true }],
    gitStatus: async () => ({ available: true, branch: 'main...origin/main', files: [' M README.md'] }),
  };

  return { controller, sessions, calls };
}

test('telegram-bot bloqueia usuários não autorizados, realiza pareamento e opera chat privado + tópicos', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-bot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ enabled: true, token: '12345:TEST_TOKEN' });

  const { controller, sessions, calls: ctrlCalls } = createFakeController();
  const apiCalls = [];
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls),
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => pngBytes }),
    streamThrottleMs: 0,
  });

  const bot = await service.start({ polling: false });
  t.after(() => service.stop());
  assert.equal(service.getStatus().state, 'connected');

  // 1. Usuário não autorizado é ignorado em comandos comuns
  await bot.handleUpdate(makeMessageUpdate(1, { userId: 999, text: '/status' }));
  assert.equal(apiCalls.filter(c => c.method === 'sendMessage').length, 0);

  // 2. Pareamento via /pair
  const { code } = configStore.createPairCode();
  await bot.handleUpdate(makeMessageUpdate(2, { userId: 42, text: `/pair ${code}` }));
  assert.equal(await configStore.isUserAllowed(42), true);

  // 3. /status retorna status + git status
  await bot.handleUpdate(makeMessageUpdate(3, { userId: 42, text: '/status' }));
  const statusMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(statusMsg.payload.text.includes('main...origin/main'));
  assert.ok(statusMsg.payload.text.includes('M README.md'));

  // 4. Mensagem no chat privado cria sessão 1 e envia prompt
  await bot.handleUpdate(makeMessageUpdate(4, { chatId: 500, userId: 42, text: 'Olá agente' }));
  assert.equal(sessions.size, 1);
  const sess1 = [...sessions.values()][0];
  assert.equal(ctrlCalls.some(c => c[0] === 'sendPrompt' && c[1] === sess1.id && c[2] === 'Olá agente'), true);

  // 5. Mensagem em Tópico de Fórum (threadId 77) cria sessão 2 independente!
  await bot.handleUpdate(makeMessageUpdate(5, { chatId: -100999, threadId: 77, userId: 42, text: 'Trabalho no tópico' }));
  assert.equal(sessions.size, 2);
  const sess2 = [...sessions.values()][1];
  assert.notEqual(sess1.id, sess2.id);

  // 6. Streaming preview + resposta final do assistente sincronizam para o tópico certo (threadId 77)
  controller.emit({ type: 'conversation-preview', id: sess2.id, preview: { drafts: ['Pensando...'], tools: [] } });
  await new Promise(r => setTimeout(r, 10));
  assert.ok(apiCalls.some(c => c.method === 'sendMessage' && c.payload.message_thread_id === 77 && c.payload.text.includes('Pensando...')));

  sess2.history.push({ kind: 'assistant', text: 'Concluído no **tópico**!' });
  controller.emit({ type: 'conversation-changed', id: sess2.id });
  await new Promise(r => setTimeout(r, 10));
  assert.ok(apiCalls.some(c => c.method === 'sendMessage' && c.payload.message_thread_id === 77 && c.payload.text.includes('<b>tópico</b>')));

  // 7. Aprovação via botão inline
  sess1.state.approvals = [{ id: 'req-1', title: 'Executar comando', command: 'npm test' }];
  controller.emit({ type: 'conversation-changed', id: sess1.id });
  await new Promise(r => setTimeout(r, 10));
  const approvalMsg = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const allowBtn = approvalMsg.payload.reply_markup.inline_keyboard[0][0];
  await bot.handleUpdate(makeCallbackUpdate(6, { chatId: 500, userId: 42, data: allowBtn.callback_data }));
  assert.equal(ctrlCalls.some(c => c[0] === 'decideApproval' && c[1] === sess1.id && c[2] === 'req-1' && c[3] === true), true);

  // 8. Pergunta interativa via botão inline
  sess1.state.questions = [{ id: 'q-1', questions: [{ question: 'Qual banco?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] }];
  controller.emit({ type: 'conversation-changed', id: sess1.id });
  await new Promise(r => setTimeout(r, 10));
  const qMsg = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const optBtn = qMsg.payload.reply_markup.inline_keyboard[0][0];
  await bot.handleUpdate(makeCallbackUpdate(7, { chatId: 500, userId: 42, data: optBtn.callback_data }));
  assert.equal(ctrlCalls.some(c => c[0] === 'answerQuestion' && c[1] === sess1.id && c[2] === 'q-1' && c[3][0][0] === 'Postgres'), true);

  // 9. Troca de provedor, modo autônomo, skill e imagem
  await bot.handleUpdate(makeMessageUpdate(8, { chatId: 500, userId: 42, text: '/autonomous on' }));
  assert.equal(sess1.state.autonomous, true);

  await bot.handleUpdate(makeMessageUpdate(9, { chatId: 500, userId: 42, text: '/provider' }));
  const provMsg = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const codexBtn = provMsg.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Codex'));
  await bot.handleUpdate(makeCallbackUpdate(10, { chatId: 500, userId: 42, data: codexBtn.callback_data }));
  assert.equal(sess1.driver, 'codex');

  await bot.handleUpdate(makeMessageUpdate(11, {
    chatId: 500,
    userId: 42,
    photo: [{ file_id: 'f1', file_unique_id: 'u1', width: 100, height: 100 }],
    caption: 'Analise este print',
  }));
  const imgCall = ctrlCalls.find(c => c[0] === 'sendPrompt' && c[2] === 'Analise este print');
  assert.ok(imgCall);
  assert.equal(imgCall[3].length, 1);
  assert.ok(imgCall[3][0].startsWith('data:image/png;base64,'));

  // 10. /usage formata percentual restante e data legível (não timestamp bruto)
  await bot.handleUpdate(makeMessageUpdate(12, { chatId: 500, userId: 42, text: '/usage' }));
  const usageMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(usageMsg.payload.text.includes('5 horas'));
  assert.ok(usageMsg.payload.text.includes('88% restante'));
  assert.ok(usageMsg.payload.text.includes('renova em '));
  assert.ok(!usageMsg.payload.text.includes('1796604071'));
});

test('telegram-bot cria, renomeia e sincroniza tópicos automaticamente (/setforum, /new, /newcontext e sessões do desktop)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-topics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(formatTopicName({ driverName: 'Claude Code', title: 'Corrigir login' }), 'Claude Code · Corrigir login');
  assert.equal(formatTopicName({ driverName: 'Codex', contextName: 'Geral', project: '/workspace/app' }), 'Codex · Geral · app');
  assert.equal(formatTopicName({ driverName: 'Antigravity', title: 'x'.repeat(200) }).length, 128);

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ token: '123456:TOPICS_TOKEN', enabled: true, defaultDriver: 'claude' });
  await configStore.addUser({ id: 42, username: 'tester', name: 'Tester' });

  const { controller, sessions } = createFakeController();
  const apiCalls = [];
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  // 0. Verifica registro automático dos comandos no menu '/' do Telegram (setMyCommands)
  const setCommandsCall = apiCalls.find(c => c.method === 'setMyCommands');
  assert.ok(setCommandsCall);
  assert.equal(setCommandsCall.payload.commands.length, BOT_COMMANDS.length);
  for (const required of ['help', 'status', 'new', 'sessions', 'provider', 'model', 'setforum', 'unsetforum', 'pair']) {
    assert.ok(setCommandsCall.payload.commands.some(c => c.command === required), `comando ausente em setMyCommands: ${required}`);
  }

  // 1. /setforum rejeita chat privado e aceita supergrupo com Tópicos
  await bot.handleUpdate(makeMessageUpdate(1, { chatId: 500, userId: 42, text: '/setforum' }));
  assert.equal((await configStore.getPublicConfig()).forumChatId, null);

  await bot.handleUpdate(makeMessageUpdate(2, {
    chatId: -100777,
    userId: 42,
    text: '/setforum',
    isForum: true,
    chatTitle: 'Arsenal Tópicos',
  }));
  const cfgAfterSet = await configStore.getPublicConfig();
  assert.equal(cfgAfterSet.forumChatId, -100777);
  assert.equal(cfgAfterSet.forumChatTitle, 'Arsenal Tópicos');
  assert.equal(cfgAfterSet.autoTopics, true);

  // 2. /new no chat privado cria tópico automaticamente no grupo fórum e vincula a nova sessão
  await bot.handleUpdate(makeMessageUpdate(3, { chatId: 500, userId: 42, text: '/new codex Refatorar API' }));
  const topicCall1 = apiCalls.find(c => c.method === 'createForumTopic' && c.payload.chat_id === -100777);
  assert.ok(topicCall1);
  assert.equal(topicCall1.payload.name, 'Codex · Refatorar API');
  const sess1 = [...sessions.values()][0];
  assert.equal(sess1.driver, 'codex');
  const binding1 = await configStore.getBinding('-100777:501');
  assert.equal(binding1.sessionId, sess1.id);

  // 3. Troca de provedor renomeia o tópico automaticamente
  sess1.driver = 'antigravity';
  sess1.name = 'Antigravity';
  await service.handleControllerEvent({ type: 'session-provider', id: sess1.id, provider: { driver: 'antigravity', name: 'Antigravity' } });
  assert.ok(apiCalls.some(c => c.method === 'editForumTopic' && c.payload.message_thread_id === 501 && c.payload.name === 'Antigravity · Refatorar API'));

  // 4. /newcontext cria tópico próprio para o contexto
  await bot.handleUpdate(makeMessageUpdate(4, { chatId: 500, userId: 42, text: '/newcontext Pagamentos' }));
  const ctxTopicCall = apiCalls.filter(c => c.method === 'createForumTopic').at(-1);
  assert.equal(ctxTopicCall.payload.chat_id, -100777);
  assert.ok(ctxTopicCall.payload.name.includes('Pagamentos'));
  const ctxBinding = await configStore.getBinding('-100777:502');
  assert.equal(ctxBinding.contextId, 'ctx-new');
  assert.equal(ctxBinding.sessionId, null);

  // 5. Sessão aberta no desktop (evento session-opened) sincroniza criando novo tópico no fórum
  const desktopSess = await controller.launch({
    driver: 'claude',
    mode: 'interactive',
    integrated: true,
    project: '/workspace/app',
    contextId: 'geral',
    prompt: 'Revisar autenticação',
  });
  await service.handleControllerEvent({ type: 'session-opened', session: desktopSess, resumed: false });
  const desktopTopicCall = apiCalls.filter(c => c.method === 'createForumTopic').at(-1);
  assert.equal(desktopTopicCall.payload.chat_id, -100777);
  assert.equal(desktopTopicCall.payload.name, 'Claude Code · Revisar autenticação');
  const desktopBinding = await configStore.getBinding('-100777:503');
  assert.equal(desktopBinding.sessionId, desktopSess.id);

  // Retomar a mesma sessão no desktop reutiliza o tópico existente sem duplicar
  const topicsCountBeforeResume = apiCalls.filter(c => c.method === 'createForumTopic').length;
  await service.handleControllerEvent({ type: 'session-opened', session: desktopSess, resumed: true });
  assert.equal(apiCalls.filter(c => c.method === 'createForumTopic').length, topicsCountBeforeResume);
  assert.ok(apiCalls.some(c => c.method === 'sendMessage' && c.payload.message_thread_id === 503 && c.payload.text.includes('retomada no desktop')));

  // 6. Com autoTopics desativado ou /unsetforum, não cria novos tópicos automaticamente
  await configStore.updateConfig({ autoTopics: false });
  const topicsCountBeforeDisabled = apiCalls.filter(c => c.method === 'createForumTopic').length;
  const desktopSess2 = await controller.launch({
    driver: 'codex',
    mode: 'interactive',
    integrated: true,
    project: '/workspace/app',
    contextId: 'geral',
    prompt: 'Sem tópico',
  });
  await service.handleControllerEvent({ type: 'session-opened', session: desktopSess2, resumed: false });
  assert.equal(apiCalls.filter(c => c.method === 'createForumTopic').length, topicsCountBeforeDisabled);

  await bot.handleUpdate(makeMessageUpdate(5, { chatId: 500, userId: 42, text: '/unsetforum' }));
  assert.equal((await configStore.getPublicConfig()).forumChatId, null);
});

test('telegram-bot normaliza tópico General (threadId 1), valida permissão can_manage_topics e avisa em falha de createForumTopic', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-topic-diag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(normalizeThreadId(undefined), undefined);
  assert.equal(normalizeThreadId(1), undefined);
  assert.equal(normalizeThreadId(77), 77);
  assert.equal(bindingKey(-100777, 1), '-100777');
  assert.equal(bindingKey(-100777, 501), '-100777:501');
  assert.ok(formatTopicCreationError({ description: 'Bad Request: not enough rights to create a topic' }).includes('Gerenciar tópicos'));
  assert.ok(formatTopicCreationError({ description: 'Bad Request: chat is not a forum' }).includes('Tópicos ativado'));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ token: '123456:DIAG_TOKEN', enabled: true, defaultDriver: 'antigravity' });
  await configStore.addUser({ id: 42, username: 'tester', name: 'Tester' });

  const { controller, sessions } = createFakeController();
  const apiCalls = [];
  let failTopicReason = null;
  let botMember = { status: 'administrator', can_manage_topics: false };

  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls, {
      chatMember: () => botMember,
      failCreateForumTopic: () => failTopicReason,
    }),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  // 1. /setforum avisa quando o bot não tem can_manage_topics
  await bot.handleUpdate(makeMessageUpdate(1, {
    chatId: -100888,
    threadId: 1,
    userId: 42,
    text: '/setforum',
    isForum: true,
    chatTitle: 'Arsenal_local',
  }));
  const setForumWarn = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(setForumWarn.payload.text.includes('Gerenciar tópicos'));
  assert.equal(setForumWarn.payload.message_thread_id, undefined, 'não deve enviar message_thread_id=1 no tópico General');

  // 2. /new quando createForumTopic falha por permissão informa o motivo claramente (não falha silenciosamente)
  failTopicReason = 'Bad Request: not enough rights to create a topic';
  await bot.handleUpdate(makeMessageUpdate(2, {
    chatId: -100888,
    threadId: 1,
    userId: 42,
    text: '/new ola',
    isForum: true,
    chatTitle: 'Arsenal_local',
  }));
  const fallbackMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(fallbackMsg.payload.text.includes('Não foi possível criar o tópico automaticamente'));
  assert.ok(fallbackMsg.payload.text.includes('Gerenciar tópicos'));
  assert.equal(fallbackMsg.payload.message_thread_id, undefined);

  // 3. Sessão do desktop com falha de createForumTopic avisa no grupo em vez de falhar silenciosamente
  const desktopSessFail = await controller.launch({
    driver: 'claude',
    mode: 'interactive',
    integrated: true,
    project: '/workspace/app',
    contextId: 'geral',
    prompt: 'Desktop sem permissão',
  });
  await service.handleControllerEvent({ type: 'session-opened', session: desktopSessFail, resumed: false });
  const desktopWarn = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(desktopWarn.payload.text.includes('Não foi possível criar tópico automaticamente'));
  assert.ok(desktopWarn.payload.text.includes('Gerenciar tópicos'));

  // 4. Após conceder permissão, /setforum não exibe aviso e /new no General (threadId 1) cria novo tópico automaticamente
  botMember = { status: 'administrator', can_manage_topics: true };
  failTopicReason = null;
  await bot.handleUpdate(makeMessageUpdate(3, {
    chatId: -100888,
    userId: 42,
    text: '/setforum',
    isForum: true,
    chatTitle: 'Arsenal_local',
  }));
  const setForumOk = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(!setForumOk.payload.text.includes('Atenção'));

  const sessionsBefore = sessions.size;
  await bot.handleUpdate(makeMessageUpdate(4, {
    chatId: -100888,
    threadId: 1,
    userId: 42,
    text: '/new ola mundo',
    isForum: true,
    chatTitle: 'Arsenal_local',
  }));
  assert.equal(sessions.size, sessionsBefore + 1);
  const createdTopic = apiCalls.filter(c => c.method === 'createForumTopic').at(-1);
  assert.equal(createdTopic.payload.chat_id, -100888);
  assert.equal(createdTopic.payload.name, 'Antigravity · ola mundo');
  const topicBinding = await configStore.getBinding('-100888:501');
  assert.ok(topicBinding?.sessionId);
  assert.ok(apiCalls.some(c => c.method === 'sendMessage' && c.payload.message_thread_id === 501 && c.payload.text.includes('Nova sessão')));
  const generalConfirm = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.message_thread_id === undefined).at(-1);
  assert.ok(generalConfirm.payload.text.includes('Tópico'));
});
