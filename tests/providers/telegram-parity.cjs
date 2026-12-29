const assert = require('node:assert/strict');
const fs = require('node:fs');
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
const { claudeLimits, codexLimits, antigravityLimits, mergeLimits } = require('../../electron/providers/usage.cjs');

const PARITY_FRAME = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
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
      if (method === 'sendMessage' || method === 'sendDocument' || method === 'sendPhoto') {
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

function makeVideoMsg(updateId, caption, { chatId = 700, threadId, userId = 10, isForum = false } = {}) {
  const { message } = makeMsg(updateId, 'x', { chatId, threadId, userId, isForum });
  const { text: _text, entities: _entities, ...base } = message;
  return {
    update_id: updateId,
    message: {
      ...base,
      caption,
      video: { file_id: `parity-video-${updateId}`, file_unique_id: 'uv', width: 320, height: 240, duration: 6, file_size: 2048, mime_type: 'video/mp4' },
    },
  };
}

function makeCb(updateId, data, { chatId = 700, threadId, userId = 10, messageId = 990, isForum = false } = {}) {
  const isGroup = Boolean(threadId || isForum);
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-parity-${updateId}`,
      from: { id: userId, is_bot: false, first_name: 'Dev', username: 'dev' },
      chat_instance: 'ci-parity',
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

async function completeParityNewWizard(bot, apiCalls, {
  startUpdateId,
  chatId = 700,
  threadId = undefined,
  isForum = false,
  providerLabel = undefined,
  modelLabel = undefined,
  effortLabel = 'Padrão',
} = {}) {
  let uid = startUpdateId;
  const lastMarkupMsg = () => apiCalls
    .filter(c => (c.method === 'sendMessage' || c.method === 'editMessageText') && c.payload.reply_markup)
    .at(-1);
  const click = async matcher => {
    const msg = lastMarkupMsg();
    const btn = msg.payload.reply_markup.inline_keyboard.flat().find(matcher);
    assert.ok(btn, `botão não encontrado no wizard: ${msg?.payload?.text}`);
    uid += 1;
    await bot.handleUpdate(makeCb(uid, btn.callback_data, { chatId, threadId, isForum }));
  };
  if (providerLabel) await click(b => b.text.includes(providerLabel));
  await click(modelLabel ? (b => b.text.includes(modelLabel)) : (b => !b.text.startsWith('⬅️') && b.text !== 'Cancelar'));
  const maybeEffort = lastMarkupMsg();
  if (maybeEffort?.payload?.text?.includes('3/3 Esforço')) {
    await click(b => b.text === effortLabel || (effortLabel === 'Padrão' && b.text.startsWith('Padrão')));
  }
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
    t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }).catch(() => {}));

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

    const hiddenTerminals = new Set();
    const emittedEvents = [];
    controller = createSessionController({
      sessions,
      drivers,
      registry: { load: async () => [] },
      workflowStore: { list: async () => [] },
      projectStore: () => ({
        load: async () => ({ selected: projectDir, projects: [{ directory: projectDir, hiddenTerminals: [...hiddenTerminals] }] }),
        select: async () => {},
        setTerminalHidden: async (_dir, id, hidden) => {
          if (hidden) hiddenTerminals.add(id);
          else hiddenTerminals.delete(id);
        },
        forgetSession: async (_dir, id) => { hiddenTerminals.delete(id); },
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
        hiddenTerminals: [...hiddenTerminals],
        selection: { contextId: 'geral' },
      }),
      withMemory: (_storage, action) => action(),
      launchSession,
      stopSession: async session => {
        if (!session || session.exited) return;
        await new Promise(resolve => {
          const off = session.pty.onExit(() => { off.dispose(); resolve(); });
          session.pty.kill();
        });
      },
      prepareSessionTransfer: async () => ({ prompt: 'Assimile o contexto da sessão anterior', images: [] }),
      onEmit: event => emittedEvents.push(event),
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
      fetchImpl: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from('PARITY-VIDEO-BYTES') }),
      frameExtractor: { extract: async () => ({ status: 'ok', frames: [PARITY_FRAME] }) },
      rateLimitSleep: async () => {},
    });
    const bot = await service.start({ polling: false });
    t.after(() => service.stop());

    // 0. Menu nativo '/' registrado automaticamente via setMyCommands para todos os provedores
    const setCmds = apiCalls.find(c => c.method === 'setMyCommands');
    assert.ok(setCmds && Array.isArray(setCmds.payload.commands) && setCmds.payload.commands.length >= 20, `setMyCommands ausente para ${providerId}`);

    // 1. Abrir sessão via /new escolhendo provedor, modelo e esforço antes de iniciar (paridade entre provedores)
    const initialModelId = providerId === 'claude'
      ? 'claude-haiku-test'
      : providerId === 'codex'
        ? 'gpt-6-luna'
        : 'gemini-flash';
    const initialModelLabel = providerId === 'claude'
      ? 'Claude Haiku'
      : providerId === 'codex'
        ? 'GPT-6 Luna'
        : 'Gemini Flash';

    await bot.handleUpdate(makeMsg(1, '/new'));
    assert.equal(sessions.size, 0, `/new não deve iniciar sessão antes da seleção (${providerId})`);
    const provStep = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
    assert.ok(provStep.payload.text.includes('1/3 Provedor'), `etapa 1/3 ausente para ${providerId}`);
    const provBtn = provStep.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes(drivers[providerId].displayName));
    assert.ok(provBtn, `botão do provedor ${providerId} ausente em /new`);

    await bot.handleUpdate(makeCb(101, provBtn.callback_data));
    assert.equal(sessions.size, 0, `sessão não deve iniciar após apenas escolher provedor (${providerId})`);
    const modelStep = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
    assert.ok(modelStep.payload.text.includes('2/3 Modelo'), `etapa 2/3 ausente para ${providerId}`);
    const initModelBtn = modelStep.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes(initialModelLabel));
    assert.ok(initModelBtn, `botão do modelo ${initialModelLabel} ausente em /new (${providerId})`);

    await bot.handleUpdate(makeCb(102, initModelBtn.callback_data));
    assert.equal(sessions.size, 0, `sessão não deve iniciar antes de escolher esforço (${providerId})`);
    const effStep = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
    assert.ok(effStep.payload.text.includes('3/3 Esforço'), `etapa 3/3 ausente para ${providerId}`);
    const initEffortBtn = effStep.payload.reply_markup.inline_keyboard.flat().find(b => b.text === 'Alto');
    assert.ok(initEffortBtn, `botão de esforço Alto ausente em /new (${providerId})`);

    await bot.handleUpdate(makeCb(103, initEffortBtn.callback_data));
    assert.equal(sessions.size, 1);
    const [sessionId, session] = [...sessions.entries()][0];
    assert.equal(session.driver, providerId);
    assert.equal(session.pty.state().configuration.model, initialModelId, `modelo inicial incorreto para ${providerId}`);
    assert.equal(session.pty.state().configuration.effort, 'high', `esforço inicial incorreto para ${providerId}`);

    // 2. Verificar /status reportando provedor, modelo e esforço
    await bot.handleUpdate(makeMsg(2, '/status'));
    const statusMsg = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
    assert.ok(statusMsg.payload.text.includes(drivers[providerId].displayName));
    assert.ok(statusMsg.payload.text.includes('Provedor:'));
    assert.ok(statusMsg.payload.text.includes('Modelo:'));
    assert.ok(statusMsg.payload.text.includes('Esforço:'));

    // 3. Alternar modo autônomo com comportamento idêntico
    await bot.handleUpdate(makeMsg(3, '/autonomous on'));
    assert.equal(session.pty.state().autonomous, true);

    // 4. Múltiplas aprovações automáticas no mesmo turno são agrupadas em 1 mensagem editável para todos os provedores
    const idxBeforeAutoTurn1 = apiCalls.length;
    await bot.handleUpdate(makeMsg(41, 'approval-test ' + JSON.stringify({ command: 'echo auto', count: 3 })));
    await waitFor(() => (
      !session.pty.state().running
      && apiCalls.slice(idxBeforeAutoTurn1).some(c => c.method === 'sendMessage' && c.payload.text.includes('Permission granted'))
    ));

    const turn1Calls = apiCalls.slice(idxBeforeAutoTurn1);
    const turn1AutoSends = turn1Calls.filter(c => c.method === 'sendMessage' && c.payload.text.includes('automaticamente'));
    assert.equal(turn1AutoSends.length, 1, `esperada 1 mensagem agrupada de aprovação no turno 1 (${providerId}), recebeu ${turn1AutoSends.length}`);
    const turn1AutoTexts = turn1Calls
      .filter(c => (c.method === 'sendMessage' || c.method === 'editMessageText') && c.payload.text.includes('automaticamente'))
      .map(c => c.payload.text);
    assert.ok(
      turn1AutoTexts.at(-1)?.includes('3 permissões aprovadas automaticamente'),
      `contagem final esperada de 3 aprovações para ${providerId}, recebeu: ${turn1AutoTexts.at(-1)}`,
    );

    const idxBeforeAutoTurn2 = apiCalls.length;
    await bot.handleUpdate(makeMsg(42, 'approval-test ' + JSON.stringify({ command: 'echo auto', count: 2 })));
    await waitFor(() => (
      !session.pty.state().running
      && apiCalls.slice(idxBeforeAutoTurn2).some(c => c.method === 'sendMessage' && c.payload.text.includes('Permission granted'))
    ));

    const turn2Calls = apiCalls.slice(idxBeforeAutoTurn2);
    const turn2AutoSends = turn2Calls.filter(c => c.method === 'sendMessage' && c.payload.text.includes('automaticamente'));
    assert.equal(turn2AutoSends.length, 1, `esperada 1 nova mensagem agrupada no turno 2 (${providerId}), recebeu ${turn2AutoSends.length}`);
    const turn2AutoTexts = turn2Calls
      .filter(c => (c.method === 'sendMessage' || c.method === 'editMessageText') && c.payload.text.includes('automaticamente'))
      .map(c => c.payload.text);
    assert.ok(
      turn2AutoTexts.at(-1)?.includes('2 permissões aprovadas automaticamente'),
      `contagem final esperada de 2 aprovações para ${providerId}, recebeu: ${turn2AutoTexts.at(-1)}`,
    );

    // 4.1. Enviar prompt livre e receber resposta do assistente entregue no Telegram
    const beforeCount = apiCalls.length;
    await bot.handleUpdate(makeMsg(4, 'conversation-link-check'));

    const reply = await waitFor(() => {
      const sent = apiCalls.slice(beforeCount).filter(c => c.method === 'sendMessage');
      return sent.find(c => !c.payload.text.startsWith('⏳') && !c.payload.text.startsWith('ℹ️'));
    });
    assert.ok(reply.payload.text.length > 0, `resposta vazia para ${providerId}`);
    assert.ok(reply.payload.text.includes(drivers[providerId].displayName), `indicador de provedor ausente na resposta para ${providerId}: ${reply.payload.text}`);
    assert.ok(reply.payload.text.includes('Esforço:'), `indicador de esforço ausente na resposta para ${providerId}: ${reply.payload.text}`);

    // 4.1b. Seleção de modelo + esforço via /model e atualização de esforço via /effort com paridade entre provedores
    const targetModelId = providerId === 'claude'
      ? 'claude-haiku-test'
      : providerId === 'codex'
        ? 'gpt-6-luna'
        : 'gemini-flash';
    const targetModelLabel = providerId === 'claude'
      ? 'Claude Haiku'
      : providerId === 'codex'
        ? 'GPT-6 Luna'
        : 'Gemini Flash';

    await bot.handleUpdate(makeMsg(401, '/model'));
    const modelMenuMsg = apiCalls.filter(c => c.method === 'sendMessage' && c.payload.reply_markup).at(-1);
    assert.ok(modelMenuMsg.payload.text.includes(drivers[providerId].displayName), `indicador ausente em /model (${providerId})`);
    const targetModelBtn = modelMenuMsg.payload.reply_markup.inline_keyboard.flat().find(b => b.text.includes(targetModelLabel));
    assert.ok(targetModelBtn, `botão do modelo ${targetModelLabel} ausente para ${providerId}`);

    await bot.handleUpdate({
      update_id: 402,
      callback_query: {
        id: `cb-model-${providerId}`,
        from: { id: 10, is_bot: false, first_name: 'Dev', username: 'dev' },
        message: { message_id: 998, date: Math.floor(Date.now() / 1000), chat: { id: 700, type: 'private' } },
        chat_instance: 'ci-parity',
        data: targetModelBtn.callback_data,
      },
    });
    const effortStepMsg = apiCalls.filter(c => c.method === 'editMessageText' && c.payload.reply_markup).at(-1);
    assert.ok(effortStepMsg.payload.text.includes(targetModelLabel), `etapa de esforço não exibiu modelo para ${providerId}`);
    const lowEffortBtn = effortStepMsg.payload.reply_markup.inline_keyboard.flat().find(b => b.text.replace(/^✅\s*/, '') === 'Baixo');
    assert.ok(lowEffortBtn, `botão de esforço Baixo ausente para ${providerId}`);

    await bot.handleUpdate({
      update_id: 403,
      callback_query: {
        id: `cb-effort-${providerId}`,
        from: { id: 10, is_bot: false, first_name: 'Dev', username: 'dev' },
        message: { message_id: 998, date: Math.floor(Date.now() / 1000), chat: { id: 700, type: 'private' } },
        chat_instance: 'ci-parity',
        data: lowEffortBtn.callback_data,
      },
    });
    assert.equal(session.pty.state().configuration.model, targetModelId, `modelo não atualizado para ${providerId}`);
    assert.equal(session.pty.state().configuration.effort, 'low', `esforço não atualizado para ${providerId}`);
    const modelConfirmMsg = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
    assert.ok(modelConfirmMsg.payload.text.includes(drivers[providerId].displayName), `provedor ausente na confirmação (${providerId})`);
    assert.ok(modelConfirmMsg.payload.text.includes(targetModelId), `modelo ausente na confirmação (${providerId}): ${modelConfirmMsg.payload.text}`);
    assert.ok(modelConfirmMsg.payload.text.includes('Esforço: <b>Baixo</b>'), `esforço ausente na confirmação (${providerId}): ${modelConfirmMsg.payload.text}`);

    // Troca apenas o esforço via /effort sem alterar o modelo
    await bot.handleUpdate(makeMsg(404, '/effort high'));
    assert.equal(session.pty.state().configuration.model, targetModelId, `modelo alterado indevidamente em /effort (${providerId})`);
    assert.equal(session.pty.state().configuration.effort, 'high', `esforço não atualizado via /effort (${providerId})`);

    // /status reflete exatamente provedor, modelo e esforço selecionados
    await bot.handleUpdate(makeMsg(405, '/status'));
    const statusAfterModel = apiCalls.filter(c => c.method === 'sendMessage').at(-1);
    assert.ok(statusAfterModel.payload.text.includes(`Provedor:</b> ${drivers[providerId].displayName}`), `provedor incorreto em /status (${providerId})`);
    assert.ok(statusAfterModel.payload.text.includes(`Modelo:</b> <code>${targetModelId}</code>`), `modelo incorreto em /status (${providerId}): ${statusAfterModel.payload.text}`);
    assert.ok(statusAfterModel.payload.text.includes('Esforço:</b> Alto'), `esforço incorreto em /status (${providerId}): ${statusAfterModel.payload.text}`);

      // 4.2. Pergunta interativa exibe opções como botões inline e responde com paridade em todos os provedores
      const idxBeforeQuestion = apiCalls.length;
      await bot.handleUpdate(makeMsg(43, 'question-test'));
      const questionMsg = await waitFor(() => apiCalls
        .slice(idxBeforeQuestion)
        .find(c => c.method === 'sendMessage' && c.payload.text?.includes('Qual modo preferido?') && c.payload.reply_markup));
      assert.ok(questionMsg.payload.text.includes('Agrupado'), `opção Agrupado ausente no texto para ${providerId}`);
      assert.ok(questionMsg.payload.text.includes('Silencioso'), `opção Silencioso ausente no texto para ${providerId}`);
      const optionRows = questionMsg.payload.reply_markup.inline_keyboard;
      const opt1Btn = optionRows.flat().find(b => b.text.includes('Agrupado'));
      const opt2Btn = optionRows.flat().find(b => b.text.includes('Silencioso'));
      assert.ok(opt1Btn, `botão inline Agrupado ausente para ${providerId}`);
      assert.ok(opt2Btn, `botão inline Silencioso ausente para ${providerId}`);

      await bot.handleUpdate({
        update_id: 44,
        callback_query: {
          id: `cb-q-${providerId}`,
          from: { id: 10, is_bot: false, first_name: 'Dev', username: 'dev' },
          message: { message_id: 999, date: Math.floor(Date.now() / 1000), chat: { id: 700, type: 'private' } },
          chat_instance: 'ci-parity',
          data: opt1Btn.callback_data,
        },
      });
      await waitFor(() => (
        !session.pty.state().running
        && apiCalls.slice(idxBeforeQuestion).some(c => c.method === 'sendMessage' && c.payload.text?.includes('Resposta recebida:'))
      ));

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

      // 4.6. Mensagens com links file://, caminhos do projeto, listas, tabelas e streaming preview chegam legíveis no Telegram em todos os provedores
      const fileUrlRoot = projectDir.replace(/\\/g, '/').replace(/^\/?/, '/');
      const idxBeforeReadable = apiCalls.length;
      controller.emit({
        type: 'conversation-preview',
        id: sessionId,
        preview: {
          tools: [{ name: 'read_file', status: 'running' }],
          drafts: [`- Analisando [telegram-format.cjs](file://${fileUrlRoot}/electron/services/telegram-format.cjs#L65-L93)`],
        },
      });
      const previewMsg = await waitFor(() => apiCalls
        .slice(idxBeforeReadable)
        .find(c => c.method === 'sendMessage' && c.payload.text?.includes('Em andamento...')));
      assert.ok(previewMsg.payload.text.includes('<code>telegram-format.cjs:65-93</code>'), `preview não formatou link file:// para ${providerId}: ${previewMsg.payload.text}`);
      assert.ok(!previewMsg.payload.text.includes('file://'), `preview expôs file:// para ${providerId}: ${previewMsg.payload.text}`);
      assert.equal(previewMsg.payload.link_preview_options?.is_disabled, true, `link preview deveria estar desabilitado no preview (${providerId})`);

      const idxBeforeRichMsg = apiCalls.length;
      session.conversation.add({
        kind: 'assistant',
        text: [
          `- Testes: [telegram-parity.cjs](file://${fileUrlRoot}/tests/providers/telegram-parity.cjs#L510-L535) e [ver bot](file://${fileUrlRoot}/electron/services/telegram-bot.cjs#L400).`,
          '',
          '> Resumo validado',
          '',
          '| Arquivo | Status |',
          '| --- | --- |',
          '| `telegram-format.cjs` | OK |',
        ].join('\n'),
      });
      controller.emit({ type: 'conversation-changed', id: sessionId });
      const richMsg = await waitFor(() => apiCalls
        .slice(idxBeforeRichMsg)
        .find(c => c.method === 'sendMessage' && c.payload.text?.includes('telegram-parity.cjs:510-535')));
      assert.equal(richMsg.payload.parse_mode, 'HTML', `parse_mode HTML esperado para ${providerId}`);
      assert.equal(richMsg.payload.link_preview_options?.is_disabled, true, `link preview deveria estar desabilitado (${providerId})`);
      assert.ok(!richMsg.payload.text.includes('file://'), `URL file:// não deve vazar para ${providerId}: ${richMsg.payload.text}`);
      assert.ok(richMsg.payload.text.includes('• Testes: <code>telegram-parity.cjs:510-535</code>'), `lista/link de arquivo mal formatado para ${providerId}: ${richMsg.payload.text}`);
      assert.ok(richMsg.payload.text.includes('ver bot (<code>electron/services/telegram-bot.cjs:400</code>)'), `caminho relativo descritivo ausente para ${providerId}: ${richMsg.payload.text}`);
      assert.ok(richMsg.payload.text.includes('<blockquote>Resumo validado</blockquote>'), `blockquote ausente para ${providerId}: ${richMsg.payload.text}`);
      assert.ok(richMsg.payload.text.includes('• <b><code>telegram-format.cjs</code></b>: OK'), `tabela não convertida para ${providerId}: ${richMsg.payload.text}`);
      assert.ok(!richMsg.payload.text.includes('| --- |'), `separador de tabela cru exposto para ${providerId}: ${richMsg.payload.text}`);

      // 4.7. Vídeo recebido no Telegram vira caminho + quadros no provedor real e há feedback 👀 → 👍
      const videoUpdateId = 470;
      const idxBeforeVideo = apiCalls.length;
      await bot.handleUpdate(makeVideoMsg(videoUpdateId, 'conversation-link-check Analise o vídeo'));
      const videoReactions = () => apiCalls.slice(idxBeforeVideo)
        .filter(c => c.method === 'setMessageReaction' && c.payload.message_id === videoUpdateId)
        .map(c => c.payload.reaction[0].emoji);
      assert.equal(videoReactions()[0], '👀', `reação imediata ausente para vídeo (${providerId})`);
      assert.ok(apiCalls.slice(idxBeforeVideo).some(c => c.method === 'sendChatAction' && c.payload.action === 'typing'), `typing ausente (${providerId})`);
      await waitFor(() => !session.pty.state().running && videoReactions().includes('👍'));
      assert.deepEqual(videoReactions(), ['👀', '👍'], `reações do turno de vídeo (${providerId})`);
      const videoTurn = session.conversation.history().filter(entry => entry.kind === 'user').at(-1);
      assert.ok(videoTurn.text.includes('.arsenal/tmp/telegram/video-'), `caminho do vídeo não chegou ao provedor (${providerId}): ${videoTurn.text}`);
      assert.deepEqual(videoTurn.images, [PARITY_FRAME], `quadros do vídeo não chegaram como imagem (${providerId})`);
      const savedVideos = await fsp.readdir(path.join(projectDir, '.arsenal', 'tmp', 'telegram'));
      assert.ok(savedVideos.some(name => name.startsWith('video-') && name.endsWith('.mp4')), `vídeo não salvo no projeto (${providerId})`);

      // 5. Encerrar sessão via /stop fecha no desktop (detach + hidden + session-closed) sem duplicar aviso no Telegram
      const beforeStopMsgs = apiCalls.filter(c => c.method === 'sendMessage').length;
      await bot.handleUpdate(makeMsg(6, '/stop'));
      assert.equal(session.exited, true);
      assert.equal(sessions.has(sessionId), false, `sessão ${sessionId} deveria ser removida do mapa ativo para ${providerId}`);
      assert.equal(hiddenTerminals.has(sessionId), true, `sessão ${sessionId} deveria ser ocultada no desktop para ${providerId}`);
      const closedEvent = emittedEvents.find(ev => ev.type === 'session-closed' && ev.id === sessionId);
      assert.ok(closedEvent, `evento session-closed não emitido para ${providerId}`);
      assert.equal(closedEvent.project, projectDir);
      assert.equal(closedEvent.contextId, 'geral');
      assert.equal(closedEvent.source, 'telegram');
      const stopMsgs = apiCalls.filter(c => c.method === 'sendMessage').slice(beforeStopMsgs);
      const stopNotices = stopMsgs.filter(c => /Sessão encerrada/i.test(c.payload.text));
      assert.equal(stopNotices.length, 1, `mensagem de encerramento duplicada para ${providerId}: ${stopNotices.map(m => m.payload.text).join(' | ')}`);

    // 6. Paridade de Tópicos Automáticos: /setforum + /new + sync de sessão aberta no desktop
    await bot.handleUpdate(makeMsg(7, '/setforum', { chatId: -100555, isForum: true, chatTitle: 'Fórum Paridade' }));
    assert.equal((await configStore.getPublicConfig()).forumChatId, -100555);

    // 6a. /new <providerId> conclui wizard e cria tópico automaticamente com o nome do provedor
    await bot.handleUpdate(makeMsg(8, `/new ${providerId} Tarefa ${providerId}`));
    await completeParityNewWizard(bot, apiCalls, { startUpdateId: 800, modelLabel: targetModelLabel, effortLabel: 'Padrão' });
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
    const beforeTopicReply = apiCalls.length;
    await bot.handleUpdate(makeMsg(9, 'Responder no tópico sincronizado', { chatId: -100555, threadId: syncedThreadId }));
    const topicReply = await waitFor(() => {
      const sent = apiCalls.slice(beforeTopicReply).filter(c => c.method === 'sendMessage' && c.payload.message_thread_id === syncedThreadId);
      return sent.find(c => !c.payload.text.startsWith('⏳') && !c.payload.text.startsWith('ℹ️'));
    });
    assert.ok(topicReply.payload.text.length > 0, `resposta no tópico vazia para ${providerId}`);

    // 6c.1. Imagem citada pelo agente é enviada ao mesmo tópico com legenda (sendPhoto) para todos os provedores
    await fsp.mkdir(path.join(projectDir, 'shots'), { recursive: true });
    const shotBytes = Buffer.alloc(40);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(shotBytes, 0);
    shotBytes.writeUInt32BE(13, 8);
    shotBytes.write('IHDR', 12, 'ascii');
    shotBytes.writeUInt32BE(640, 16);
    shotBytes.writeUInt32BE(480, 20);
    await fsp.writeFile(path.join(projectDir, 'shots', `${providerId}.png`), shotBytes);
    const desktopRecord = sessions.get(desktopSession.id);
    const beforeImageSend = apiCalls.length;
    desktopRecord.conversation.add({ kind: 'assistant', text: `Screenshot gerado em \`shots/${providerId}.png\`` });
    controller.emit({ type: 'conversation-changed', id: desktopSession.id });
    const photoCall = await waitFor(() => apiCalls.slice(beforeImageSend).find(c => c.method === 'sendPhoto'));
    assert.equal(photoCall.payload.chat_id, -100555);
    assert.equal(photoCall.payload.message_thread_id, syncedThreadId, `foto fora do tópico para ${providerId}`);
    assert.ok(photoCall.payload.caption.includes(`shots/${providerId}.png`), `legenda ausente para ${providerId}: ${photoCall.payload.caption}`);

    // 6d. /new executado no tópico General (threadId 1) cria novo tópico automaticamente e não envia message_thread_id=1
    const topicsBeforeGeneralNew = apiCalls.filter(c => c.method === 'createForumTopic').length;
    await bot.handleUpdate(makeMsg(10, `/new ${providerId} General ${providerId}`, { chatId: -100555, threadId: 1, isForum: true, chatTitle: 'Fórum Paridade' }));
    await completeParityNewWizard(bot, apiCalls, {
      startUpdateId: 820,
      chatId: -100555,
      threadId: 1,
      isForum: true,
      modelLabel: targetModelLabel,
      effortLabel: 'Padrão',
    });
    assert.equal(apiCalls.filter(c => c.method === 'createForumTopic').length, topicsBeforeGeneralNew + 1);
    const generalTopic = apiCalls.filter(c => c.method === 'createForumTopic').at(-1);
    assert.equal(generalTopic.payload.name, `${drivers[providerId].displayName} · General ${providerId}`);
    assert.ok(!apiCalls.some(c => c.method === 'sendMessage' && c.payload.message_thread_id === 1), `message_thread_id=1 não deve ser enviado (${providerId})`);

    // 6e. Falha de permissão em createForumTopic exibe aviso claro em /new para todos os provedores
    failTopicReason = 'Bad Request: not enough rights to create a topic';
    await bot.handleUpdate(makeMsg(11, `/new ${providerId} SemPermissao`, { chatId: -100555, isForum: true, chatTitle: 'Fórum Paridade' }));
    await completeParityNewWizard(bot, apiCalls, {
      startUpdateId: 840,
      chatId: -100555,
      isForum: true,
      modelLabel: targetModelLabel,
      effortLabel: 'Padrão',
    });
    const permWarnMsg = apiCalls.filter(c => c.method === 'editMessageText').at(-1);
    assert.ok(permWarnMsg.payload.text.includes('Gerenciar tópicos'), `aviso de permissão ausente para ${providerId}: ${permWarnMsg.payload.text}`);
    failTopicReason = null;

    // Encerrar todas as sessões abertas antes do cleanup de arquivos no Windows
    for (const [id, rec] of sessions.entries()) {
      if (!rec.exited) await controller.stop(id);
    }
    await waitFor(() => [...sessions.values()].every(rec => rec.exited === true));
  });
}
