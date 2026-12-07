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
      if (method === 'editMessageText' && options.failEditMessageText) {
        const err = typeof options.failEditMessageText === 'function'
          ? options.failEditMessageText(payload)
          : options.failEditMessageText;
        if (err) {
          return { ok: false, error_code: 400, description: String(err) };
        }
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

function makeCallbackUpdate(updateId, { chatId = 500, userId = 42, messageId = 101, data, threadId, isForum = false } = {}) {
  const isGroup = Boolean(threadId || isForum);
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
        chat: {
          id: chatId,
          type: isGroup ? 'supergroup' : 'private',
          ...(isForum ? { is_forum: true } : {}),
        },
        ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
        text: 'msg',
      },
    },
  };
}

async function completeNewWizard(bot, apiCalls, {
  startUpdateId = 9000,
  chatId = 500,
  userId = 42,
  threadId = undefined,
  isForum = false,
  providerLabel = undefined,
  modelLabel = undefined,
  effortLabel = 'Padrão',
} = {}) {
  let uid = startUpdateId;
  const lastMarkupMsg = () => {
    const sendsAndEdits = apiCalls.filter(c => (c.method === 'sendMessage' || c.method === 'editMessageText') && c.payload.reply_markup);
    return sendsAndEdits.at(-1);
  };
  const clickButton = async matcher => {
    const msg = lastMarkupMsg();
    const btn = msg.payload.reply_markup.inline_keyboard.flat().find(matcher);
    assert.ok(btn, `botão não encontrado na etapa do wizard: ${msg?.payload?.text}`);
    uid += 1;
    await bot.handleUpdate(makeCallbackUpdate(uid, { chatId, userId, threadId, isForum, data: btn.callback_data }));
  };

  if (providerLabel) {
    await clickButton(b => b.text.includes(providerLabel));
  }
  await clickButton(modelLabel ? (b => b.text.includes(modelLabel)) : (b => !b.text.startsWith('⬅️') && b.text !== 'Cancelar'));
  const maybeEffort = lastMarkupMsg();
  if (maybeEffort?.payload?.text?.includes('3/3 Esforço')) {
    await clickButton(b => b.text === effortLabel || (effortLabel === 'Padrão' && b.text.startsWith('Padrão')));
  }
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
          configuration: {
            model: opts.model ?? 'default',
            ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
          },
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
    sendPrompt: async (id, text, images, workflowId, skills, options) => {
      calls.push(['sendPrompt', id, text, images, workflowId, skills, options]);
      const s = sessions.get(id);
      s.history.push({ kind: 'user', text });
      const msgId = `msg-${calls.length}`;
      if (s.state.running && !options?.force) {
        s.state.pendingMessages = [...(s.state.pendingMessages || []), { id: msgId, message: text }];
      }
      return msgId;
    },
    controlWorkflow: (id, runId, action, confirmed) => calls.push(['controlWorkflow', id, runId, action, confirmed]),
    interrupt: id => calls.push(['interrupt', id]),
    stop: async id => { const s = sessions.get(id); if (s) s.exited = true; calls.push(['stop', id]); },
    closeSession: async (id, opts = {}) => {
      const s = sessions.get(id);
      if (s) {
        s.exited = true;
        controller.emit({ type: 'exit', id, exitCode: 0 });
        sessions.delete(id);
      }
      calls.push(['closeSession', id, opts]);
      controller.emit({ type: 'session-closed', id, project: opts.project || s?.project, contextId: opts.contextId || s?.contextId, source: opts.source });
    },
    removeMessage: (id, msgId) => calls.push(['removeMessage', id, msgId]),
    forceMessage: (id, msgId) => calls.push(['forceMessage', id, msgId]),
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
    harnessModels: async (_proj, driver) => (
      driver === 'codex'
        ? [
            { id: 'gpt-main', label: 'GPT Main', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], isDefault: true, defaultEffort: 'medium' },
            { id: 'gpt-fast', label: 'GPT Fast', efforts: ['none', 'low', 'medium'], isDefault: false, defaultEffort: 'low' },
          ]
        : [
            { id: 'model-a', label: 'Model A', efforts: ['low', 'medium', 'high', 'max'], isDefault: true, defaultEffort: 'medium' },
            { id: 'model-b', label: 'Model B', efforts: ['low', 'high'], isDefault: false },
            { id: 'model-no-effort', label: 'Model No Effort', efforts: [], isDefault: false },
          ]
    ),
    changeSessionModel: async (proj, ctxId, id, opts) => {
      const s = sessions.get(id);
      s.state.configuration = { model: opts.model, effort: opts.effort };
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
  for (const required of ['help', 'status', 'new', 'sessions', 'provider', 'model', 'effort', 'setforum', 'unsetforum', 'pair']) {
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

  // 2. /new no chat privado passa pela seleção de modelo e esforço e cria tópico automaticamente no grupo fórum
  await bot.handleUpdate(makeMessageUpdate(3, { chatId: 500, userId: 42, text: '/new codex Refatorar API' }));
  assert.equal(sessions.size, 0, 'sessão não deve iniciar antes da escolha de modelo e esforço');
  await completeNewWizard(bot, apiCalls, { startUpdateId: 30, chatId: 500, userId: 42, modelLabel: 'GPT Main', effortLabel: 'Médio' });
  const topicCall1 = apiCalls.find(c => c.method === 'createForumTopic' && c.payload.chat_id === -100777);
  assert.ok(topicCall1);
  assert.equal(topicCall1.payload.name, 'Codex · Refatorar API');
  const sess1 = [...sessions.values()][0];
  assert.equal(sess1.driver, 'codex');
  assert.equal(sess1.state.configuration.model, 'gpt-main');
  assert.equal(sess1.state.configuration.effort, 'medium');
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
  await completeNewWizard(bot, apiCalls, {
    startUpdateId: 20,
    chatId: -100888,
    threadId: 1,
    isForum: true,
    userId: 42,
    providerLabel: 'Antigravity',
    modelLabel: 'Model A',
    effortLabel: 'Padrão',
  });
  const fallbackMsg = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
  assert.ok(fallbackMsg.payload.text.includes('Não foi possível criar o tópico automaticamente'));
  assert.ok(fallbackMsg.payload.text.includes('Gerenciar tópicos'));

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
  await completeNewWizard(bot, apiCalls, {
    startUpdateId: 40,
    chatId: -100888,
    threadId: 1,
    isForum: true,
    userId: 42,
    providerLabel: 'Antigravity',
    modelLabel: 'Model A',
    effortLabel: 'Padrão',
  });
  assert.equal(sessions.size, sessionsBefore + 1);
  const createdTopic = apiCalls.filter(c => c.method === 'createForumTopic').at(-1);
  assert.equal(createdTopic.payload.chat_id, -100888);
  assert.equal(createdTopic.payload.name, 'Antigravity · ola mundo');
  const topicBinding = await configStore.getBinding('-100888:501');
  assert.ok(topicBinding?.sessionId);
  assert.ok(apiCalls.some(c => c.method === 'sendMessage' && c.payload.message_thread_id === 501 && c.payload.text.includes('Nova sessão')));
  const generalConfirm = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
  assert.ok(generalConfirm.payload.text.includes('Tópico'));
});

test('telegram-bot agrupa avisos de aprovação automática em uma única mensagem editável por turno', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-auto-group-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ token: '123456:GROUP_TOKEN', enabled: true, defaultDriver: 'codex' });
  await configStore.addUser({ id: 42, username: 'tester', name: 'Tester' });

  const { controller, sessions } = createFakeController();
  const apiCalls = [];
  let failEditOnce = false;
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls, {
      failEditMessageText: () => {
        if (!failEditOnce) return null;
        failEditOnce = false;
        return 'Bad Request: message to edit not found';
      },
    }),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  // Criar sessão vinculada ao chat privado
  await bot.handleUpdate(makeMessageUpdate(1, { chatId: 500, userId: 42, text: 'Execute as tarefas' }));
  const sess = [...sessions.values()][0];
  apiCalls.length = 0;

  // 1. Três aprovações em rajada concorrente no mesmo turno (sem await entre eventos)
  sess.history.push({ kind: 'notice', text: 'Permissão aprovada automaticamente pelo modo autônomo · Executar comando' });
  const p1 = service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });
  sess.history.push({ kind: 'notice', text: 'Permissão aprovada automaticamente pelo modo autônomo · Executar comando' });
  const p2 = service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });
  sess.history.push({ kind: 'notice', text: 'Permissão aprovada automaticamente pelo modo autônomo · Alterar arquivos' });
  const p3 = service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });
  await Promise.all([p1, p2, p3]);

  // Um aviso comum no meio do turno continua sendo enviado separadamente
  sess.history.push({ kind: 'notice', text: 'Skills aplicadas · Code Review' });
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });

  // Mais uma aprovação automática ainda no mesmo turno (edita a mesma mensagem agrupada -> 4x)
  sess.history.push({ kind: 'notice', text: 'Permissão aprovada automaticamente pelo modo autônomo · Autorizar ferramenta' });
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });

  const autoSendsTurn1 = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.text.includes('automaticamente'));
  assert.equal(autoSendsTurn1.length, 1, 'deve enviar apenas 1 mensagem de aprovação automática no turno');
  const firstAutoMsgId = 101;
  const editsTurn1 = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.message_id === firstAutoMsgId);
  assert.ok(editsTurn1.length >= 1, 'deve atualizar a mesma mensagem via editMessageText');
  assert.ok(editsTurn1.at(-1).payload.text.includes('4 permissões aprovadas automaticamente'));
  assert.ok(apiCalls.some(c => c.method === 'sendMessage' && c.payload.text.includes('Skills aplicadas')));

  // 2. Resposta do assistente encerra o turno atual
  sess.history.push({ kind: 'assistant', text: 'Turno 1 concluído.' });
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });
  assert.ok(apiCalls.some(c => c.method === 'sendMessage' && c.payload.text.includes('Turno 1 concluído.')));

  // 3. Novo turno: cria uma nova mensagem editável e combina modo autônomo + histórico
  const sendsBeforeTurn2 = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.text.includes('automaticamente')).length;
  sess.history.push({ kind: 'user', text: 'Segundo turno' });
  sess.history.push({ kind: 'notice', text: 'Permissão aprovada automaticamente pelo modo autônomo · Executar comando' });
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });
  sess.history.push({ kind: 'notice', text: 'Comando aprovado automaticamente pelo histórico do Agent Arsenal.\nnpm test' });
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });

  const autoSendsTurn2 = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.text.includes('automaticamente'));
  assert.equal(autoSendsTurn2.length, sendsBeforeTurn2 + 1, 'novo turno deve iniciar nova mensagem agrupada');
  const lastEditTurn2 = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
  assert.notEqual(lastEditTurn2.payload.message_id, firstAutoMsgId);
  assert.ok(lastEditTurn2.payload.text.includes('2 permissões aprovadas automaticamente'));
  assert.ok(lastEditTurn2.payload.text.includes('1 modo autônomo, 1 histórico'));

  // 4. Fallback caso a mensagem anterior não possa ser editada (ex: apagada no Telegram)
  failEditOnce = true;
  const sendsBeforeFallback = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.text.includes('automaticamente')).length;
  sess.history.push({ kind: 'notice', text: 'Permissão aprovada automaticamente pelo modo autônomo · Executar comando' });
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });
  const autoSendsAfterFallback = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.text.includes('automaticamente'));
  assert.equal(autoSendsAfterFallback.length, sendsBeforeFallback + 1);
  assert.ok(autoSendsAfterFallback.at(-1).payload.text.includes('3 permissões aprovadas automaticamente'));
});

test('telegram-bot exibe opções inline para question.prompts (seleção única, múltipla e múltiplas perguntas)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-qprompts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ enabled: true, token: '999:qprompts', defaultDriver: 'antigravity' });
  await configStore.addUser({ id: 42, username: 'dev', name: 'Dev' });

  const { controller, sessions, calls: ctrlCalls } = createFakeController();
  const apiCalls = [];
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  await bot.handleUpdate(makeMessageUpdate(1, { chatId: 500, userId: 42, text: '/new antigravity' }));
  await completeNewWizard(bot, apiCalls, { startUpdateId: 10, chatId: 500, userId: 42, modelLabel: 'Model A', effortLabel: 'Padrão' });
  const sess = [...sessions.values()][0];

  // 1. Pergunta no formato canônico `prompts` com 2 etapas (1ª única, 2ª múltipla)
  sess.state.questions = [{
    id: 'q-canonical',
    prompts: [
      {
        key: 'q0',
        text: 'Como devem aparecer os avisos no Telegram?',
        multiple: false,
        custom: true,
        secret: false,
        options: [
          { label: '(Recommended) Agrupar em 1 mensagem' },
          { label: 'Mostrar apenas 1 vez' },
        ],
      },
      {
        key: 'q1',
        text: 'Quais canais ativar?',
        multiple: true,
        custom: true,
        secret: false,
        options: [
          { label: 'Desktop' },
          { label: 'Telegram' },
        ],
      },
    ],
  }];
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });

  const qMsg = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  assert.ok(qMsg.payload.text.includes('Como devem aparecer os avisos no Telegram?'));
  assert.ok(qMsg.payload.text.includes('(1/2)'));
  const rowsStep0 = qMsg.payload.reply_markup.inline_keyboard;
  assert.ok(rowsStep0[0][0].text.includes('1. (Recommended) Agrupar'));
  assert.ok(rowsStep0[1][0].text.includes('2. Mostrar apenas 1 vez'));

  // Clicar na 1ª opção avança para a 2ª pergunta (sem finalizar ainda)
  await bot.handleUpdate(makeCallbackUpdate(2, { chatId: 500, userId: 42, data: rowsStep0[0][0].callback_data }));
  assert.equal(ctrlCalls.some(c => c[0] === 'answerQuestion' && c[2] === 'q-canonical'), false);

  const step1Edit = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  assert.ok(step1Edit.payload.text.includes('(2/2)'));
  assert.ok(step1Edit.payload.text.includes('Quais canais ativar?'));
  const rowsStep1 = step1Edit.payload.reply_markup.inline_keyboard;
  assert.ok(rowsStep1[0][0].text.includes('1. Desktop'));
  assert.ok(rowsStep1[1][0].text.includes('2. Telegram'));

  // Selecionar 2 opções na 2ª pergunta e enviar seleção
  await bot.handleUpdate(makeCallbackUpdate(3, { chatId: 500, userId: 42, data: rowsStep1[0][0].callback_data }));
  const toggledMarkup = apiCalls.filter(c => c.method === 'editMessageReplyMarkup').at(-1);
  assert.ok(toggledMarkup.payload.reply_markup.inline_keyboard[0][0].text.startsWith('✅ 1. Desktop'));

  await bot.handleUpdate(makeCallbackUpdate(4, { chatId: 500, userId: 42, data: rowsStep1[1][0].callback_data }));
  const submitBtn = rowsStep1.flat().find(b => b.text.includes('Enviar seleção'));
  assert.ok(submitBtn);
  await bot.handleUpdate(makeCallbackUpdate(5, { chatId: 500, userId: 42, data: submitBtn.callback_data }));

  const answered = ctrlCalls.find(c => c[0] === 'answerQuestion' && c[2] === 'q-canonical');
  assert.ok(answered);
  assert.deepEqual(answered[3], [['(Recommended) Agrupar em 1 mensagem'], ['Desktop', 'Telegram']]);
});

test('telegram-bot permite selecionar modelo + esforço em etapas, alterar apenas esforço via /effort e exibe indicador de provedor/modelo/esforço', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-model-effort-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ enabled: true, token: '777:model-effort', defaultDriver: 'claude' });
  await configStore.addUser({ id: 42, username: 'dev', name: 'Dev' });

  const { controller, sessions, calls: ctrlCalls } = createFakeController();
  const apiCalls = [];
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  // 1. /new exibe seleção antes de criar sessão e inicia com indicador de provedor, modelo e esforço
  await bot.handleUpdate(makeMessageUpdate(1, { chatId: 500, userId: 42, text: '/new claude' }));
  await completeNewWizard(bot, apiCalls, { startUpdateId: 100, chatId: 500, userId: 42, modelLabel: 'Model A', effortLabel: 'Padrão' });
  const sess = [...sessions.values()][0];
  const newMsg = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
  assert.ok(newMsg.payload.text.includes('Claude Code'));
  assert.ok(newMsg.payload.text.includes('model-a'));
  assert.ok(newMsg.payload.text.includes('Esforço: <b>Padrão</b>'));

  // 2. /model exibe indicador atual, modelos e botão para alterar apenas o esforço
  await bot.handleUpdate(makeMessageUpdate(2, { chatId: 500, userId: 42, text: '/model' }));
  const modelMenu = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  assert.ok(modelMenu.payload.text.includes('Claude Code'));
  assert.ok(modelMenu.payload.text.includes('Esforço:'));
  const modelButtons = modelMenu.payload.reply_markup.inline_keyboard.flat();
  const modelBBtn = modelButtons.find(b => b.text.includes('Model B'));
  const effortOnlyBtn = modelButtons.find(b => b.text.includes('Alterar esforço'));
  assert.ok(modelBBtn, 'botão do Model B ausente');
  assert.ok(effortOnlyBtn, 'botão Alterar esforço ausente');

  // 3. Clicar em Model B abre etapa de seleção de esforço com opção de voltar
  await bot.handleUpdate(makeCallbackUpdate(3, { chatId: 500, userId: 42, data: modelBBtn.callback_data }));
  const effortStep = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  assert.ok(effortStep.payload.text.includes('Esforço para Model B'));
  const effortButtons = effortStep.payload.reply_markup.inline_keyboard.flat();
  const highBtn = effortButtons.find(b => b.text.includes('Alto'));
  const backBtn = effortButtons.find(b => b.text.includes('Voltar aos modelos'));
  assert.ok(highBtn, 'botão de esforço Alto ausente');
  assert.ok(backBtn, 'botão Voltar aos modelos ausente');

  // 3b. Botão Voltar retorna à lista de modelos
  await bot.handleUpdate(makeCallbackUpdate(4, { chatId: 500, userId: 42, data: backBtn.callback_data }));
  const backMenu = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  assert.ok(backMenu.payload.text.includes('Modelo e esforço'));

  // 3c. Selecionar Model B -> Alto aplica ambos (model + effort) e exibe indicador atualizado
  const modelBBtn2 = backMenu.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Model B'));
  await bot.handleUpdate(makeCallbackUpdate(5, { chatId: 500, userId: 42, data: modelBBtn2.callback_data }));
  const effortStep2 = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  const highBtn2 = effortStep2.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Alto'));
  await bot.handleUpdate(makeCallbackUpdate(6, { chatId: 500, userId: 42, data: highBtn2.callback_data }));

  const changeCall = ctrlCalls.filter(c => c[0] === 'changeSessionModel').at(-1);
  assert.deepEqual(changeCall[2], { model: 'model-b', effort: 'high' });
  const confirmEdit = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
  assert.ok(confirmEdit.payload.text.includes('Claude Code'));
  assert.ok(confirmEdit.payload.text.includes('<code>model-b</code>'));
  assert.ok(confirmEdit.payload.text.includes('Esforço: <b>Alto</b>'));

  // 4. Streaming preview e resposta do assistente exibem o indicador de provedor, modelo e esforço
  await service.handleControllerEvent({ type: 'conversation-preview', id: sess.id, preview: { drafts: ['Gerando resposta...'], tools: [] } });
  const previewMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(previewMsg.payload.text.includes('⏳'));
  assert.ok(previewMsg.payload.text.includes('Claude Code'));
  assert.ok(previewMsg.payload.text.includes('<code>model-b</code>'));
  assert.ok(previewMsg.payload.text.includes('Esforço: <b>Alto</b>'));

  sess.history.push({ kind: 'assistant', text: 'Resposta pronta!' });
  await service.handleControllerEvent({ type: 'conversation-changed', id: sess.id });
  const assistantMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(assistantMsg.payload.text.includes('Resposta pronta!'));
  assert.ok(assistantMsg.payload.text.includes('Claude Code'));
  assert.ok(assistantMsg.payload.text.includes('<code>model-b</code>'));
  assert.ok(assistantMsg.payload.text.includes('Esforço: <b>Alto</b>'));

  // 5. /effort altera apenas o esforço mantendo o modelo atual
  await bot.handleUpdate(makeMessageUpdate(7, { chatId: 500, userId: 42, text: '/effort' }));
  const effortMenu = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const lowBtn = effortMenu.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Baixo'));
  assert.ok(lowBtn);
  await bot.handleUpdate(makeCallbackUpdate(8, { chatId: 500, userId: 42, data: lowBtn.callback_data }));
  const effortOnlyCall = ctrlCalls.filter(c => c[0] === 'changeSessionModel').at(-1);
  assert.deepEqual(effortOnlyCall[2], { model: 'model-b', effort: 'low' });

  // 6. Atalhos por texto: /effort alto e /model model-a médio
  await bot.handleUpdate(makeMessageUpdate(9, { chatId: 500, userId: 42, text: '/effort alto' }));
  assert.deepEqual(ctrlCalls.filter(c => c[0] === 'changeSessionModel').at(-1)[2], { model: 'model-b', effort: 'high' });

  await bot.handleUpdate(makeMessageUpdate(10, { chatId: 500, userId: 42, text: '/model model-a médio' }));
  assert.deepEqual(ctrlCalls.filter(c => c[0] === 'changeSessionModel').at(-1)[2], { model: 'model-a', effort: 'medium' });

  // 7. /status exibe Provedor, Modelo e Esforço explicitamente
  await bot.handleUpdate(makeMessageUpdate(11, { chatId: 500, userId: 42, text: '/status' }));
  const statusMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
  assert.ok(statusMsg.payload.text.includes('Provedor:</b> Claude Code'));
  assert.ok(statusMsg.payload.text.includes('Modelo:</b> <code>model-a</code>'));
  assert.ok(statusMsg.payload.text.includes('Esforço:</b> Médio'));

  // 8. Modelo sem suporte a esforço (efforts: []) aplica imediatamente sem etapa extra
  await bot.handleUpdate(makeMessageUpdate(12, { chatId: 500, userId: 42, text: '/model' }));
  const menuForNoEffort = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const noEffortBtn = menuForNoEffort.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Model No Effort'));
  assert.ok(noEffortBtn);
  await bot.handleUpdate(makeCallbackUpdate(13, { chatId: 500, userId: 42, data: noEffortBtn.callback_data }));
  assert.deepEqual(ctrlCalls.filter(c => c[0] === 'changeSessionModel').at(-1)[2], { model: 'model-no-effort', effort: undefined });
});

test('telegram-bot /new exige escolha de provedor, modelo e esforço antes de iniciar a sessão (com voltar, cancelar e /sessions)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arsenal-tg-new-wizard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ enabled: true, token: '888:new-wizard', defaultDriver: 'claude' });
  await configStore.addUser({ id: 42, username: 'dev', name: 'Dev' });

  const { controller, sessions, calls: ctrlCalls } = createFakeController();
  const apiCalls = [];
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  // 1. /new sem argumentos exibe etapa 1/3 (Provedor) e NÃO cria sessão ainda
  await bot.handleUpdate(makeMessageUpdate(1, { chatId: 500, userId: 42, text: '/new' }));
  assert.equal(sessions.size, 0);
  const step1Msg = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  assert.ok(step1Msg.payload.text.includes('1/3 Provedor'));
  const step1Btns = step1Msg.payload.reply_markup.inline_keyboard.flat();
  assert.ok(step1Btns.some(b => b.text.includes('Claude Code')));
  assert.ok(step1Btns.some(b => b.text.includes('Codex')));
  assert.ok(step1Btns.some(b => b.text.includes('Antigravity')));

  // 2. Selecionar Codex abre etapa 2/3 (Modelo) sem criar sessão
  const codexBtn = step1Btns.find(b => b.text.includes('Codex'));
  await bot.handleUpdate(makeCallbackUpdate(2, { chatId: 500, userId: 42, data: codexBtn.callback_data }));
  assert.equal(sessions.size, 0);
  const step2Msg = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  assert.ok(step2Msg.payload.text.includes('2/3 Modelo'));
  assert.ok(step2Msg.payload.text.includes('Codex'));
  const step2Btns = step2Msg.payload.reply_markup.inline_keyboard.flat();
  const gptFastBtn = step2Btns.find(b => b.text.includes('GPT Fast'));
  const backToProvBtn = step2Btns.find(b => b.text.includes('Voltar aos provedores'));
  assert.ok(gptFastBtn);
  assert.ok(backToProvBtn);

  // 3. Voltar aos provedores funciona e permite trocar para Claude Code
  await bot.handleUpdate(makeCallbackUpdate(3, { chatId: 500, userId: 42, data: backToProvBtn.callback_data }));
  assert.equal(sessions.size, 0);
  const backStep1 = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  assert.ok(backStep1.payload.text.includes('1/3 Provedor'));
  const claudeBtn = backStep1.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Claude Code'));
  await bot.handleUpdate(makeCallbackUpdate(4, { chatId: 500, userId: 42, data: claudeBtn.callback_data }));

  // 4. Selecionar Model B abre etapa 3/3 (Esforço) sem criar sessão ainda
  const step2Claude = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  const modelBBtn = step2Claude.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Model B'));
  await bot.handleUpdate(makeCallbackUpdate(5, { chatId: 500, userId: 42, data: modelBBtn.callback_data }));
  assert.equal(sessions.size, 0);
  const step3Msg = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  assert.ok(step3Msg.payload.text.includes('3/3 Esforço'));
  assert.ok(step3Msg.payload.text.includes('Model B'));

  // 5. Voltar aos modelos e escolher Model B -> Alto finalmente cria a sessão com driver/model/effort exatos
  const backToModelsBtn = step3Msg.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Voltar aos modelos'));
  assert.ok(backToModelsBtn);
  await bot.handleUpdate(makeCallbackUpdate(6, { chatId: 500, userId: 42, data: backToModelsBtn.callback_data }));
  const step2Again = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  const modelBBtn2 = step2Again.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Model B'));
  await bot.handleUpdate(makeCallbackUpdate(7, { chatId: 500, userId: 42, data: modelBBtn2.callback_data }));
  const step3Again = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  const highBtn = step3Again.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Alto'));
  await bot.handleUpdate(makeCallbackUpdate(8, { chatId: 500, userId: 42, data: highBtn.callback_data }));

  assert.equal(sessions.size, 1);
  const launchCall = ctrlCalls.filter(c => c[0] === 'launch').at(-1);
  assert.equal(launchCall[1].driver, 'claude');
  assert.equal(launchCall[1].model, 'model-b');
  assert.equal(launchCall[1].effort, 'high');
  const confirmMsg = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
  assert.ok(confirmMsg.payload.text.includes('Claude Code'));
  assert.ok(confirmMsg.payload.text.includes('<code>model-b</code>'));
  assert.ok(confirmMsg.payload.text.includes('Esforço: <b>Alto</b>'));

  // 6. Cancelar durante o wizard não cria sessão
  await bot.handleUpdate(makeMessageUpdate(9, { chatId: 500, userId: 42, text: '/new' }));
  const cancelMenu = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const cancelBtn = cancelMenu.payload.reply_markup.inline_keyboard.flat().find(b => b.text === 'Cancelar');
  await bot.handleUpdate(makeCallbackUpdate(10, { chatId: 500, userId: 42, data: cancelBtn.callback_data }));
  assert.equal(sessions.size, 1);

  // 7. Modelo sem esforço (efforts: []) inicia sessão imediatamente após selecionar o modelo
  await bot.handleUpdate(makeMessageUpdate(11, { chatId: 500, userId: 42, text: '/new claude Tarefa direta' }));
  const directModelMenu = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const noEffortBtn = directModelMenu.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Model No Effort'));
  await bot.handleUpdate(makeCallbackUpdate(12, { chatId: 500, userId: 42, data: noEffortBtn.callback_data }));
  assert.equal(sessions.size, 2);
  const directLaunch = ctrlCalls.filter(c => c[0] === 'launch').at(-1);
  assert.equal(directLaunch[1].driver, 'claude');
  assert.equal(directLaunch[1].model, 'model-no-effort');
  assert.equal(directLaunch[1].effort, undefined);
  assert.equal(directLaunch[1].prompt, 'Tarefa direta');

  // 8. Botão "➕ Nova sessão" em /sessions também abre o wizard (1/3 Provedor) antes de criar
  await bot.handleUpdate(makeMessageUpdate(13, { chatId: 500, userId: 42, text: '/sessions' }));
  const sessionsMenu = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  const newSessBtn = sessionsMenu.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Nova sessão'));
  await bot.handleUpdate(makeCallbackUpdate(14, { chatId: 500, userId: 42, data: newSessBtn.callback_data }));
  assert.equal(sessions.size, 2);
  const fromSessionsStep1 = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
  assert.ok(fromSessionsStep1.payload.text.includes('1/3 Provedor'));
});

test('telegram-bot suporta /force (texto, reply, foto) e botão inline para forçar mensagem na fila', async t => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-tg-force-unit-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ enabled: true, token: '777:FORCE' });
  await configStore.addUser({ id: 42, username: 'dev', name: 'Dev' });

  const { controller, calls: ctrlCalls, sessions } = createFakeController();
  const launched = await controller.launch({ project: '/proj/a', driver: 'claude', contextId: 'geral', integrated: true });
  await configStore.setBinding('501', { project: '/proj/a', contextId: 'geral', sessionId: launched.id });
  sessions.get(launched.id).state.running = true;

  const apiCalls = [];
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls),
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from([137, 80, 78, 71]) }),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  // 1. /force sem texto orienta uso
  await bot.handleUpdate(makeMessageUpdate(1, { chatId: 501, userId: 42, text: '/force' }));
  assert.ok(apiCalls.at(-1).payload.text.includes('Informe a mensagem após'));

  // 2. /force com texto envia com { force: true } e avisa interrupção
  await bot.handleUpdate(makeMessageUpdate(2, { chatId: 501, userId: 42, text: '/force Prioridade máxima' }));
  const forceTextCall = ctrlCalls.filter(c => c[0] === 'sendPrompt').at(-1);
  assert.equal(forceTextCall[2], 'Prioridade máxima');
  assert.deepEqual(forceTextCall[6], { force: true });
  assert.ok(apiCalls.at(-1).payload.text.includes('Execução interrompida'));

  // 3. /force respondendo a uma mensagem usa texto da mensagem respondida
  const replyUpdate = makeMessageUpdate(3, { chatId: 501, userId: 42, text: '/force' });
  replyUpdate.message.reply_to_message = { message_id: 99, text: 'Reenviar isto agora' };
  await bot.handleUpdate(replyUpdate);
  const forceReplyCall = ctrlCalls.filter(c => c[0] === 'sendPrompt').at(-1);
  assert.equal(forceReplyCall[2], 'Reenviar isto agora');
  assert.deepEqual(forceReplyCall[6], { force: true });

  // 4. Foto com legenda /force envia imagem com { force: true }
  await bot.handleUpdate(makeMessageUpdate(4, {
    chatId: 501,
    userId: 42,
    photo: [{ file_id: 'photo-force-1', file_unique_id: 'u-force-1', width: 100, height: 100 }],
    caption: '/force Analise urgente',
  }));
  const forcePhotoCall = ctrlCalls.filter(c => c[0] === 'sendPrompt').at(-1);
  assert.equal(forcePhotoCall[2], 'Analise urgente');
  assert.equal(forcePhotoCall[3].length, 1);
  assert.deepEqual(forcePhotoCall[6], { force: true });

  // 5. Mensagem normal enquanto running exibe botão inline "Forçar envio agora" que aciona forceMessage
  const beforeNormal = apiCalls.length;
  await bot.handleUpdate(makeMessageUpdate(5, { chatId: 501, userId: 42, text: 'Mensagem comum' }));
  const queuedMsg = apiCalls.slice(beforeNormal).find(c => c.method === 'sendMessage' && c.payload.reply_markup);
  assert.ok(queuedMsg);
  const forceBtn = queuedMsg.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes('Forçar envio agora'));
  assert.ok(forceBtn);
  await bot.handleUpdate(makeCallbackUpdate(6, { chatId: 501, userId: 42, data: forceBtn.callback_data }));
  assert.ok(ctrlCalls.some(c => c[0] === 'forceMessage' && c[1] === launched.id));
});

test('telegram-bot sincroniza /stop, exit do desktop e session-deleted sem duplicar mensagens e limpando botões pendentes', async t => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-tg-close-unit-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));

  const configStore = createTelegramConfigStore(dir);
  await configStore.updateConfig({ enabled: true, token: '777:CLOSE' });
  await configStore.addUser({ id: 42, username: 'dev', name: 'Dev' });

  const { controller, calls: ctrlCalls, sessions } = createFakeController();
  const s1 = await controller.launch({ project: '/workspace/app', driver: 'claude', contextId: 'geral', integrated: true });
  await configStore.setBinding('510', { project: '/workspace/app', contextId: 'geral', sessionId: s1.id });

  const apiCalls = [];
  const service = createTelegramBotService({
    configStore,
    controller,
    createBot: createMockBotFactory(apiCalls),
    streamThrottleMs: 0,
  });
  const bot = await service.start({ polling: false });
  t.after(() => service.stop());

  // Publica aprovação pendente antes do /stop
  sessions.get(s1.id).state.approvals = [{ id: 'req-close-1', command: 'npm test', summary: 'Executar testes' }];
  controller.emit({ type: 'conversation-changed', id: s1.id });
  await new Promise(r => setTimeout(r, 20));
  const approvalMsg = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
  assert.ok(approvalMsg);

  // 1. /stop usa closeSession, remove teclado pendente e envia apenas 1 mensagem de encerramento
  const beforeStop = apiCalls.length;
  await bot.handleUpdate(makeMessageUpdate(1, { chatId: 510, userId: 42, text: '/stop' }));
  await new Promise(r => setTimeout(r, 20));
  const closeCall = ctrlCalls.find(c => c[0] === 'closeSession' && c[1] === s1.id);
  assert.ok(closeCall);
  assert.equal(closeCall[2].project, '/workspace/app');
  assert.equal(closeCall[2].contextId, 'geral');
  assert.equal(closeCall[2].source, 'telegram');
  const stopSent = apiCalls.slice(beforeStop).filter(c => c.method === 'sendMessage');
  assert.equal(stopSent.length, 1);
  assert.ok(stopSent[0].payload.text.includes('Sessão encerrada'));
  assert.ok(apiCalls.slice(beforeStop).some(c => c.method === 'editMessageReplyMarkup'));

  // 2. Encerramento vindo do desktop (evento exit) notifica Telegram e limpa teclado pendente
  const s2 = await controller.launch({ project: '/workspace/app', driver: 'codex', contextId: 'geral', integrated: true });
  await configStore.setBinding('511', { project: '/workspace/app', contextId: 'geral', sessionId: s2.id });
  sessions.get(s2.id).state.approvals = [{ id: 'req-exit-1', command: 'git status', summary: 'Status' }];
  controller.emit({ type: 'conversation-changed', id: s2.id });
  await new Promise(r => setTimeout(r, 20));
  const beforeDesktopExit = apiCalls.length;
  controller.emit({ type: 'exit', id: s2.id, exitCode: 0 });
  await new Promise(r => setTimeout(r, 20));
  const exitSent = apiCalls.slice(beforeDesktopExit).filter(c => c.method === 'sendMessage');
  assert.equal(exitSent.length, 1);
  assert.ok(exitSent[0].payload.text.includes('Sessão encerrada (código 0)'));
  assert.ok(apiCalls.slice(beforeDesktopExit).some(c => c.method === 'editMessageReplyMarkup'));

  // 3. Exclusão vinda do desktop (session-deleted) notifica Telegram e remove vínculo
  const s3 = await controller.launch({ project: '/workspace/app', driver: 'antigravity', contextId: 'geral', integrated: true });
  await configStore.setBinding('512', { project: '/workspace/app', contextId: 'geral', sessionId: s3.id });
  const beforeDesktopDelete = apiCalls.length;
  controller.emit({ type: 'session-deleted', id: s3.id, project: '/workspace/app', contextId: 'geral' });
  await new Promise(r => setTimeout(r, 20));
  const delSent = apiCalls.slice(beforeDesktopDelete).filter(c => c.method === 'sendMessage');
  assert.equal(delSent.length, 1);
  assert.ok(delSent[0].payload.text.includes('excluída no desktop'));
  assert.equal((await configStore.findBindingsBySession(s3.id)).length, 0);
});
