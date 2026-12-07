const crypto = require('node:crypto');
const path = require('node:path');
const { Bot, InlineKeyboard, InputFile } = require('grammy');
const {
  escapeHtml,
  splitMarkdownForTelegram,
  formatPreviewText,
  formatApprovalMessage,
  formatQuestionMessage,
  formatUsageMessage,
  formatStatusMessage,
} = require('./telegram-format.cjs');

const LONG_DOCUMENT_THRESHOLD = 14000;

const BOT_COMMANDS = [
  { command: 'help', description: 'Ver ajuda e comandos disponíveis' },
  { command: 'status', description: 'Status da sessão atual e git status' },
  { command: 'projects', description: 'Listar e trocar de projeto' },
  { command: 'contexts', description: 'Listar e trocar de contexto' },
  { command: 'newcontext', description: 'Criar novo contexto' },
  { command: 'sessions', description: 'Listar e selecionar sessões' },
  { command: 'new', description: 'Abrir novo chat integrado' },
  { command: 'resume', description: 'Retomar sessão vinculada' },
  { command: 'interrupt', description: 'Interromper turno em execução' },
  { command: 'stop', description: 'Encerrar sessão atual' },
  { command: 'delete', description: 'Excluir sessão vinculada' },
  { command: 'provider', description: 'Trocar provedor (Claude, Codex, Antigravity)' },
  { command: 'model', description: 'Trocar modelo ou esforço' },
  { command: 'autonomous', description: 'Alternar modo autônomo (on/off)' },
  { command: 'skills', description: 'Selecionar skills para a próxima mensagem' },
  { command: 'workflow', description: 'Executar ou controlar workflow' },
  { command: 'queue', description: 'Gerenciar fila de mensagens' },
  { command: 'usage', description: 'Ver uso de tokens e limites' },
  { command: 'memory', description: 'Ler ou salvar notas do contexto/projeto' },
  { command: 'handoff', description: 'Ler ou salvar repasse da sessão' },
  { command: 'setforum', description: 'Vincular este grupo com Tópicos automáticos' },
  { command: 'unsetforum', description: 'Desvincular grupo de Tópicos automático' },
  { command: 'pair', description: 'Parear conta com código do Agent Arsenal' },
  { command: 'start', description: 'Iniciar conversa com o bot' },
];

function normalizeThreadId(threadId) {
  return Number.isInteger(threadId) && threadId > 1 ? threadId : undefined;
}

function bindingKey(chatId, threadId) {
  const normalized = normalizeThreadId(threadId);
  return normalized ? `${chatId}:${normalized}` : `${chatId}`;
}

function parseBindingKey(key) {
  const [chatPart, threadPart] = String(key).split(':');
  const chatId = Number(chatPart);
  const parsedThread = threadPart !== undefined ? Number(threadPart) : undefined;
  return { chatId, threadId: normalizeThreadId(parsedThread) };
}

function threadOptions(threadId, extra = {}) {
  const normalized = normalizeThreadId(threadId);
  return normalized ? { ...extra, message_thread_id: normalized } : extra;
}

function cleanTopicSegment(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function formatTopicCreationError(error) {
  const raw = cleanTopicSegment(error?.description || error?.message || '');
  if (/not enough rights|chat_admin_required|right_forbidden|can_manage_topics|have no rights|administrator/i.test(raw)) {
    return 'o bot precisa ser administrador do grupo com a permissão "Gerenciar tópicos" (can_manage_topics).';
  }
  if (/not a forum|forum_not_found|topics?.*disabled/i.test(raw)) {
    return 'o grupo precisa ter o modo Tópicos ativado e vinculado via /setforum.';
  }
  return raw || 'erro ao chamar a API de Tópicos do Telegram.';
}

async function checkForumTopicPermissions(api, chatId, botId) {
  if (!botId || typeof api?.getChatMember !== 'function') return { checked: false, allowed: true };
  try {
    const member = await api.getChatMember(chatId, botId);
    if (!member || typeof member !== 'object' || typeof member.status !== 'string') {
      return { checked: false, allowed: true };
    }
    const allowed = member.status === 'creator'
      || (member.status === 'administrator' && member.can_manage_topics === true);
    return { checked: true, allowed, status: member.status };
  } catch {
    return { checked: false, allowed: true };
  }
}

function formatTopicName({ driverName = '', title = '', contextName = '', project = '', sessionId = '' } = {}) {
  const driver = cleanTopicSegment(driverName) || 'Agente';
  const cleanTitle = cleanTopicSegment(title);
  const cleanContext = cleanTopicSegment(contextName);
  const projectName = project ? cleanTopicSegment(path.basename(project)) : '';
  const shortId = cleanTopicSegment(sessionId).slice(0, 6);

  let raw;
  if (cleanTitle) {
    raw = `${driver} · ${cleanTitle}`;
  } else if (cleanContext && projectName) {
    raw = `${driver} · ${cleanContext} · ${projectName}`;
  } else if (projectName) {
    raw = `${driver} · ${projectName}`;
  } else if (cleanContext) {
    raw = `${driver} · ${cleanContext}`;
  } else {
    raw = shortId ? `${driver} · #${shortId}` : driver;
  }

  return raw.slice(0, 128);
}

function guessImageMime(filePath, fallback = 'image/jpeg') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return fallback;
}

function createTelegramBotService({
  configStore,
  controller,
  createBot = token => new Bot(token),
  fetchImpl = (url, init) => globalThis.fetch(url, init),
  streamThrottleMs = 900,
  onStatusChange = undefined,
}) {
  let bot = null;
  let runningPromise = null;
  let status = { state: 'disconnected', botUsername: '', error: '' };
  let unsubscribeEvents = null;

  // Per-binding ephemeral UI state (pending skills, pending workflow, custom question input)
  const pendingSkills = new Map(); // key -> Array<{ id, scope, name }>
  const pendingWorkflows = new Map(); // key -> { id, name }
  const awaitingQuestionText = new Map(); // key -> { sessionId, project, contextId, requestId }

  // Short-lived callback registry to stay well within Telegram's 64-byte callback_data limit
  const callbacks = new Map(); // token -> payload
  const callbackOrder = [];
  function registerCallback(payload) {
    const token = crypto.randomBytes(6).toString('hex');
    callbacks.set(token, payload);
    callbackOrder.push(token);
    if (callbackOrder.length > 1000) {
      const oldest = callbackOrder.shift();
      callbacks.delete(oldest);
    }
    return `cb:${token}`;
  }

  // Per-session sync state
  const deliveredCounts = new Map(); // sessionId -> number of history items already synced
  const streamingState = new Map(); // `${key}|${sessionId}` -> { messageId, lastText, timer, pendingText }
  const postedApprovals = new Map(); // `${key}|${sessionId}|${requestId}` -> { chatId, threadId, messageId }
  const postedQuestions = new Map(); // `${key}|${sessionId}|${requestId}` -> { chatId, threadId, messageId, selected: Set<string>, multi: boolean, question }
  const syncingSessions = new Set(); // sessionId currently being auto-synced to forum
  let telegramLaunchDepth = 0;
  let lastForumSyncError = '';

  async function withTelegramLaunch(fn) {
    telegramLaunchDepth += 1;
    try {
      return await fn();
    } finally {
      telegramLaunchDepth -= 1;
    }
  }

  async function resolveContextName(project, contextId) {
    if (!project || !contextId) return contextId || 'Geral';
    try {
      const contexts = await controller.listContexts(project);
      return contexts.find(c => c.id === contextId)?.name || contextId;
    } catch {
      return contextId;
    }
  }

  async function resolveForumChatId(chat) {
    const cfg = await configStore.getPublicConfig();
    if (cfg.autoTopics === false) return null;
    if (chat?.type === 'supergroup' && chat?.is_forum) return chat.id;
    if (Number.isInteger(cfg.forumChatId)) return cfg.forumChatId;
    return null;
  }

  async function createTopicBinding(api, targetChatId, { project, contextId, sessionId = null, topicName }) {
    const name = cleanTopicSegment(topicName).slice(0, 128) || 'Sessão';
    const topic = await api.createForumTopic(targetChatId, name);
    const threadId = topic?.message_thread_id;
    if (!Number.isInteger(threadId)) {
      throw new Error('Telegram não retornou o ID do tópico criado.');
    }
    const key = bindingKey(targetChatId, threadId);
    await configStore.setBinding(key, {
      project,
      contextId,
      sessionId,
      topicName: name,
    });
    return { chatId: targetChatId, threadId, key, topicName: name };
  }

  async function syncTopicName(api, session, bindings, fallbackTitle = '') {
    if (!session || !bindings?.length) return;
    const topicBindings = bindings.filter(b => parseBindingKey(b.key).threadId !== undefined);
    if (!topicBindings.length) return;
    const contextName = await resolveContextName(session.project, session.contextId);
    const nextName = formatTopicName({
      driverName: session.name || controller.drivers?.[session.driver]?.displayName || session.driver,
      title: session.title || session.task || fallbackTitle,
      contextName,
      project: session.project,
      sessionId: session.id,
    });
    for (const binding of topicBindings) {
      if (binding.topicName === nextName) continue;
      const { chatId, threadId } = parseBindingKey(binding.key);
      if (!threadId) continue;
      try {
        await api.editForumTopic(chatId, threadId, { name: nextName });
        await configStore.setBinding(binding.key, {
          project: binding.project,
          contextId: binding.contextId,
          sessionId: binding.sessionId,
          topicName: nextName,
        });
      } catch {
        // Ignore permission errors or TOPIC_NOT_MODIFIED
      }
    }
  }

  async function syncDesktopSessionToForum(api, session, { resumed = false } = {}) {
    if (!session?.id || !session.integrated || session.mode === 'background-subagent') return;
    const cfg = await configStore.getPublicConfig();
    if (!cfg.autoTopics || !Number.isInteger(cfg.forumChatId)) return;
    if (syncingSessions.has(session.id)) return;
    syncingSessions.add(session.id);
    try {
      const existingBindings = await configStore.findBindingsBySession(session.id);
      const forumBinding = existingBindings.find(b => {
        const parsed = parseBindingKey(b.key);
        return parsed.chatId === cfg.forumChatId && parsed.threadId !== undefined;
      });
      const info = controller.getSessionInfo(session.id);
      if (forumBinding) {
        if (!deliveredCounts.has(session.id)) {
          deliveredCounts.set(session.id, info?.history?.length ?? 0);
        }
        const { chatId, threadId } = parseBindingKey(forumBinding.key);
        if (resumed) {
          await safeSendHtml(api, chatId, threadId, `▶️ Sessão <code>${escapeHtml(session.id.slice(0, 8))}</code> retomada no desktop.`);
        }
        await syncTopicName(api, info || session, [forumBinding]);
        return;
      }

      const project = session.project || controller.getProject();
      const contextId = session.contextId || 'geral';
      const contextName = await resolveContextName(project, contextId);
      const driverName = session.name || controller.drivers?.[session.driver]?.displayName || session.driver || 'Agente';
      const topicName = formatTopicName({
        driverName,
        title: info?.title || session.title || session.task || '',
        contextName,
        project,
        sessionId: session.id,
      });

      const created = await createTopicBinding(api, cfg.forumChatId, {
        project,
        contextId,
        sessionId: session.id,
        topicName,
      });
      lastForumSyncError = '';
      deliveredCounts.set(session.id, info?.history?.length ?? 0);
      const projectLabel = project ? path.basename(project) : '—';
      await safeSendHtml(
        api,
        created.chatId,
        created.threadId,
        [
          '🖥️ <b>Sessão sincronizada do desktop</b>',
          `Projeto: <code>${escapeHtml(projectLabel)}</code>`,
          `Contexto: <b>${escapeHtml(contextName)}</b>`,
          `Provedor: <b>${escapeHtml(driverName)}</b>`,
          `Sessão: <code>${escapeHtml(session.id.slice(0, 8))}</code>`,
        ].join('\n'),
      );
    } catch (error) {
      const reason = formatTopicCreationError(error);
      console.warn('Telegram desktop topic sync:', error?.description || error?.message || error);
      if (lastForumSyncError !== reason) {
        lastForumSyncError = reason;
        await safeSendHtml(
          api,
          cfg.forumChatId,
          undefined,
          `⚠️ Não foi possível criar tópico automaticamente para a sessão do desktop: ${escapeHtml(reason)}`,
        ).catch(() => {});
      }
    } finally {
      syncingSessions.delete(session.id);
    }
  }

  function setStatus(next) {
    status = { ...status, ...next };
    try { onStatusChange?.({ ...status }); } catch {}
    controller.emit({ type: 'telegram-status', status: { ...status } });
  }

  function getStatus() {
    return { ...status };
  }

  async function safeSendHtml(api, chatId, threadId, html, extra = {}) {
    try {
      return await api.sendMessage(chatId, html, threadOptions(threadId, { parse_mode: 'HTML', ...extra }));
    } catch {
      const plain = html.replace(/<[^>]+>/g, '');
      return api.sendMessage(chatId, plain.slice(0, 4096), threadOptions(threadId, extra));
    }
  }

  async function sendFormattedMarkdown(api, chatId, threadId, markdown) {
    const text = String(markdown ?? '').trim();
    if (!text) return;
    if (text.length > LONG_DOCUMENT_THRESHOLD) {
      const preview = text.slice(0, 1200) + '\n\n... (resposta completa anexada em arquivo)';
      const chunks = splitMarkdownForTelegram(preview);
      for (const chunk of chunks) {
        await api.sendMessage(chatId, chunk.text, threadOptions(threadId, chunk.parseMode ? { parse_mode: chunk.parseMode } : {}));
      }
      await api.sendDocument(
        chatId,
        new InputFile(Buffer.from(text, 'utf8'), 'resposta-agente.md'),
        threadOptions(threadId, { caption: 'Resposta completa' }),
      );
      return;
    }
    const chunks = splitMarkdownForTelegram(text);
    for (const chunk of chunks) {
      try {
        await api.sendMessage(chatId, chunk.text, threadOptions(threadId, chunk.parseMode ? { parse_mode: chunk.parseMode } : {}));
      } catch {
        await api.sendMessage(chatId, chunk.text.replace(/<[^>]+>/g, '').slice(0, 4096), threadOptions(threadId));
      }
    }
  }

  async function resolveBinding(key) {
    const binding = await configStore.getBinding(key);
    const snap = await controller.snapshot();
    const project = binding?.project && snap.projects.some(p => p.directory === binding.project && p.available)
      ? binding.project
      : snap.project;
    let contextId = binding?.contextId || snap.selection?.contextId || 'geral';
    if (project && controller.getProject() !== project) {
      await controller.selectProject(project);
    }
    if (project) {
      try {
        const contexts = await controller.listContexts(project);
        if (!contexts.some(c => c.id === contextId)) {
          contextId = contexts[0]?.id || 'geral';
        }
      } catch {}
    }
    return {
      project,
      contextId,
      sessionId: binding?.sessionId || null,
      topicName: binding?.topicName || '',
    };
  }

  async function ensureActiveSession(key, { autoCreate = true, driverOverride = undefined, initialPrompt = '' } = {}) {
    const resolved = await resolveBinding(key);
    if (!resolved.project) {
      throw new Error('Nenhum projeto selecionado no Agent Arsenal. Use /projects para escolher um.');
    }

    if (resolved.sessionId) {
      const live = controller.getSessionInfo(resolved.sessionId);
      if (live && live.integrated && !live.exited) {
        return { ...resolved, session: live };
      }
      // Try resuming archived integrated session
      try {
        const resumed = await withTelegramLaunch(() => controller.resumeAgent({
          project: resolved.project,
          contextId: resolved.contextId,
          id: resolved.sessionId,
          fresh: false,
          integrated: true,
        }, { announce: true }));
        const info = controller.getSessionInfo(resumed.id);
        deliveredCounts.set(resumed.id, info?.history?.length ?? 0);
        await configStore.setBinding(key, {
          project: resolved.project,
          contextId: resolved.contextId,
          sessionId: resumed.id,
          ...(resolved.topicName ? { topicName: resolved.topicName } : {}),
        });
        return { ...resolved, sessionId: resumed.id, session: info };
      } catch {
        // Session no longer exists or cannot be resumed; fall through to autoCreate if allowed
      }
    }

    if (!autoCreate) return { ...resolved, session: null };

    const cfg = await configStore.getPublicConfig();
    const snap = await controller.snapshot();
    const preferred = driverOverride || cfg.defaultDriver || 'claude';
    const availableDriver = snap.harnesses.find(h => h.id === preferred && h.path)?.id
      || snap.harnesses.find(h => h.path)?.id;
    if (!availableDriver) {
      throw new Error('Nenhum provedor (Claude, Codex ou Antigravity) está disponível nesta máquina.');
    }

    const launched = await withTelegramLaunch(() => controller.launch({
      driver: availableDriver,
      mode: 'interactive',
      integrated: true,
      project: resolved.project,
      contextId: resolved.contextId,
      prompt: initialPrompt,
    }, { announce: true }));

    const info = controller.getSessionInfo(launched.id);
    deliveredCounts.set(launched.id, info?.history?.length ?? 0);
    await configStore.setBinding(key, {
      project: resolved.project,
      contextId: resolved.contextId,
      sessionId: launched.id,
      ...(resolved.topicName ? { topicName: resolved.topicName } : {}),
    });
    return { ...resolved, sessionId: launched.id, session: info };
  }

  async function flushStreamMessage(api, streamKey, chatId, threadId) {
    const entry = streamingState.get(streamKey);
    if (!entry) return;
    entry.timer = null;
    const text = entry.pendingText;
    if (!text || text === entry.lastText) return;
    const snippet = text.length > 3500 ? `...\n${text.slice(-3400)}` : text;
    const formatted = `⏳ <b>Em andamento...</b>\n\n${escapeHtml(snippet)}`;
    try {
      if (!entry.messageId) {
        const sent = await api.sendMessage(chatId, formatted, threadOptions(threadId, { parse_mode: 'HTML' }));
        entry.messageId = sent.message_id;
      } else {
        await api.editMessageText(chatId, entry.messageId, formatted, { parse_mode: 'HTML' });
      }
      entry.lastText = text;
    } catch {
      // Ignore Telegram "message is not modified" or transient edit errors
    }
  }

  function clearStreamFor(key, sessionId) {
    const streamKey = `${key}|${sessionId}`;
    const entry = streamingState.get(streamKey);
    if (entry?.timer) clearTimeout(entry.timer);
    streamingState.delete(streamKey);
    return entry;
  }

  async function syncApprovalsAndQuestions(api, session, bindings) {
    const activeApprovalIds = new Set((session.state?.approvals || []).map(a => a.id));
    const activeQuestionIds = new Set((session.state?.questions || []).map(q => q.id));

    // Resolve approvals that disappeared (answered from desktop or Telegram)
    for (const [mapKey, posted] of postedApprovals.entries()) {
      const [, sessId, reqId] = mapKey.split('|');
      if (sessId === session.id && !activeApprovalIds.has(reqId)) {
        postedApprovals.delete(mapKey);
        try {
          await api.editMessageReplyMarkup(posted.chatId, posted.messageId, { reply_markup: undefined });
        } catch {}
      }
    }

    // Resolve questions that disappeared
    for (const [mapKey, posted] of postedQuestions.entries()) {
      const [, sessId, reqId] = mapKey.split('|');
      if (sessId === session.id && !activeQuestionIds.has(reqId)) {
        postedQuestions.delete(mapKey);
        try {
          await api.editMessageReplyMarkup(posted.chatId, posted.messageId, { reply_markup: undefined });
        } catch {}
      }
    }

    for (const binding of bindings) {
      const { chatId, threadId } = parseBindingKey(binding.key);

      // Post new approvals
      for (const approval of session.state?.approvals || []) {
        const mapKey = `${binding.key}|${session.id}|${approval.id}`;
        if (postedApprovals.has(mapKey)) continue;
        const kb = new InlineKeyboard()
          .text('✅ Permitir', registerCallback({ action: 'approval', sessionId: session.id, project: session.project, contextId: session.contextId, requestId: approval.id, allowed: true, remember: false }))
          .text('🔓 Sempre', registerCallback({ action: 'approval', sessionId: session.id, project: session.project, contextId: session.contextId, requestId: approval.id, allowed: true, remember: true }))
          .text('❌ Negar', registerCallback({ action: 'approval', sessionId: session.id, project: session.project, contextId: session.contextId, requestId: approval.id, allowed: false, remember: false }));
        const sent = await safeSendHtml(api, chatId, threadId, formatApprovalMessage(approval), { reply_markup: kb });
        postedApprovals.set(mapKey, { chatId, threadId, messageId: sent.message_id });
      }

      // Post new questions
      for (const question of session.state?.questions || []) {
        const mapKey = `${binding.key}|${session.id}|${question.id}`;
        if (postedQuestions.has(mapKey)) continue;
        const items = Array.isArray(question.questions) ? question.questions : [question];
        const first = items[0] || {};
        const kb = new InlineKeyboard();
        const options = Array.isArray(first.options) ? first.options : [];
        if (items.length === 1 && options.length) {
          options.forEach((opt, idx) => {
            const label = typeof opt === 'string' ? opt : opt.label;
            kb.text(String(label).slice(0, 48), registerCallback({
              action: 'question-opt',
              mapKey,
              sessionId: session.id,
              project: session.project,
              contextId: session.contextId,
              requestId: question.id,
              label,
              index: idx,
              multi: Boolean(first.multiSelect || first.is_multi_select),
            })).row();
          });
          if (first.multiSelect || first.is_multi_select) {
            kb.text('📨 Enviar seleção', registerCallback({
              action: 'question-submit',
              mapKey,
              sessionId: session.id,
              project: session.project,
              contextId: session.contextId,
              requestId: question.id,
            })).row();
          }
        }
        kb.text('✍️ Responder por texto', registerCallback({
          action: 'question-text',
          bindingKey: binding.key,
          sessionId: session.id,
          project: session.project,
          contextId: session.contextId,
          requestId: question.id,
        }))
          .text('🚫 Cancelar', registerCallback({
            action: 'question-cancel',
            sessionId: session.id,
            project: session.project,
            contextId: session.contextId,
            requestId: question.id,
          }));

        const sent = await safeSendHtml(api, chatId, threadId, formatQuestionMessage(question), { reply_markup: kb });
        postedQuestions.set(mapKey, {
          chatId,
          threadId,
          messageId: sent.message_id,
          selected: new Set(),
          multi: Boolean(first.multiSelect || first.is_multi_select),
          question,
        });
      }
    }
  }

  async function handleControllerEvent(event) {
    if (!bot) return;
    const api = bot.api;

    if (event.type === 'session-opened' && event.session) {
      if (telegramLaunchDepth > 0) return;
      await syncDesktopSessionToForum(api, event.session, { resumed: Boolean(event.resumed) });
      return;
    }

    if (event.type === 'conversation-preview' && event.id) {
      const bindings = await configStore.findBindingsBySession(event.id);
      if (!bindings.length) return;
      const previewText = formatPreviewText(event.preview);
      if (!previewText) return;

      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        const streamKey = `${binding.key}|${event.id}`;
        let entry = streamingState.get(streamKey);
        if (!entry) {
          entry = { messageId: null, lastText: '', timer: null, pendingText: '' };
          streamingState.set(streamKey, entry);
        }
        entry.pendingText = previewText;
        if (!entry.timer) {
          if (streamThrottleMs <= 0) {
            await flushStreamMessage(api, streamKey, chatId, threadId);
          } else {
            entry.timer = setTimeout(() => {
              void flushStreamMessage(api, streamKey, chatId, threadId);
            }, streamThrottleMs);
          }
        }
      }
      return;
    }

    if (event.type === 'conversation-changed' && event.id) {
      const bindings = await configStore.findBindingsBySession(event.id);
      if (!bindings.length) return;
      const session = controller.getSessionInfo(event.id);
      if (!session) return;

      await syncApprovalsAndQuestions(api, session, bindings);

      const history = session.history || [];
      const prevCount = deliveredCounts.get(event.id) ?? 0;
      if (history.length > prevCount) {
        const newEntries = history.slice(prevCount);
        deliveredCounts.set(event.id, history.length);
        for (const entry of newEntries) {
          if (entry.kind === 'assistant' && entry.text) {
            for (const binding of bindings) {
              const { chatId, threadId } = parseBindingKey(binding.key);
              const stream = clearStreamFor(binding.key, event.id);
              if (stream?.messageId) {
                try { await api.deleteMessage(chatId, stream.messageId); } catch {}
              }
              await sendFormattedMarkdown(api, chatId, threadId, entry.text);
            }
          } else if (entry.kind === 'error' && entry.text) {
            for (const binding of bindings) {
              const { chatId, threadId } = parseBindingKey(binding.key);
              clearStreamFor(binding.key, event.id);
              await safeSendHtml(api, chatId, threadId, `⚠️ <b>Erro:</b> ${escapeHtml(entry.text)}`);
            }
          } else if (entry.kind === 'notice' && entry.text) {
            for (const binding of bindings) {
              const { chatId, threadId } = parseBindingKey(binding.key);
              await safeSendHtml(api, chatId, threadId, `ℹ️ ${escapeHtml(entry.text)}`);
            }
          }
        }
      }
      await syncTopicName(api, session, bindings);
      return;
    }

    if (event.type === 'session-provider' && event.id && event.provider) {
      const bindings = await configStore.findBindingsBySession(event.id);
      const session = controller.getSessionInfo(event.id);
      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        await safeSendHtml(
          api,
          chatId,
          threadId,
          `🔄 Provedor alterado para <b>${escapeHtml(event.provider.name || event.provider.driver)}</b>.`,
        );
      }
      if (session) {
        await syncTopicName(api, { ...session, driver: event.provider.driver, name: event.provider.name || event.provider.driver }, bindings);
      }
      return;
    }

    if (event.type === 'session-error' && event.id && event.text) {
      const bindings = await configStore.findBindingsBySession(event.id);
      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        await safeSendHtml(api, chatId, threadId, `⚠️ ${escapeHtml(event.text)}`);
      }
      return;
    }

    if (event.type === 'exit' && event.id) {
      const bindings = await configStore.findBindingsBySession(event.id);
      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        clearStreamFor(binding.key, event.id);
        await safeSendHtml(api, chatId, threadId, `⏹️ Sessão encerrada (código ${escapeHtml(event.exitCode ?? 0)}).`);
      }
    }
  }

  function wireBotHandlers(instance) {
    // Pairing command works before authorization
    instance.command('pair', async ctx => {
      const code = (ctx.match || '').trim();
      const from = ctx.from;
      if (!from?.id) return;
      if (!code) {
        await ctx.reply('Uso: /pair <código de 6 dígitos gerado no Agent Arsenal>');
        return;
      }
      const ok = await configStore.consumePairCode(code, {
        id: from.id,
        username: from.username || '',
        name: [from.first_name, from.last_name].filter(Boolean).join(' '),
      });
      if (!ok) {
        await ctx.reply('Código inválido ou expirado. Gere um novo código nas configurações do Agent Arsenal.');
        return;
      }
      controller.emit({ type: 'telegram-config-changed' });
      await ctx.reply('✅ Pareamento concluído! Você já pode controlar o Agent Arsenal por aqui. Envie /help para ver os comandos.');
    });

    instance.command('start', async ctx => {
      const allowed = await configStore.isUserAllowed(ctx.from?.id);
      if (!allowed) {
        await ctx.reply('🔒 Acesso não autorizado. Gere um código de pareamento no Agent Arsenal e envie /pair <código>.');
        return;
      }
      await safeSendHtml(
        ctx.api,
        ctx.chat.id,
        ctx.message?.message_thread_id,
        '🤖 <b>Agent Arsenal conectado!</b>\nEnvie qualquer mensagem para conversar com o agente ou use /help para ver todos os comandos.',
      );
    });

    // Strict authorization middleware for all other updates
    instance.use(async (ctx, next) => {
      const userId = ctx.from?.id;
      if (!await configStore.isUserAllowed(userId)) {
        if (ctx.callbackQuery) {
          await ctx.answerCallbackQuery({ text: 'Acesso não autorizado.', show_alert: true }).catch(() => {});
        }
        return;
      }
      await next();
    });

    instance.command('help', async ctx => {
      const help = [
        '🤖 <b>Comandos do Agent Arsenal</b>',
        '',
        '<b>Geral & Status</b>',
        '/status — status da sessão + git status',
        '/projects — listar e trocar de projeto',
        '/contexts — listar e trocar de contexto',
        '/newcontext &lt;nome&gt; — criar novo contexto',
        '',
        '<b>Sessões</b>',
        '/sessions — listar/selecionar sessões',
        '/new [provedor] [tarefa] — abrir novo chat integrado',
        '/resume [fresh] — retomar sessão vinculada',
        '/interrupt — interromper turno em execução',
        '/stop — encerrar sessão',
        '/delete — excluir sessão',
        '',
        '<b>Configuração do Chat</b>',
        '/provider — trocar provedor (Claude, Codex, Antigravity)',
        '/model — trocar modelo / esforço',
        '/autonomous [on|off] — alternar modo autônomo',
        '/skills — selecionar skills para a próxima mensagem',
        '/workflow — executar ou controlar workflow',
        '/queue — gerenciar fila de mensagens',
        '/usage — ver uso de tokens e limites',
        '/memory [context|project] [texto] — ler/salvar notas',
        '/handoff [texto] — ler/salvar repasse da sessão',
        '',
        '<b>Tópicos (Fórum)</b>',
        '/setforum — definir este grupo com Tópicos para criar e sincronizar sessões',
        '/unsetforum — desvincular grupo de Tópicos automático',
        '',
        '<i>Dica: com um grupo de Tópicos configurado, /new, /newcontext e novas sessões do desktop criam e renomeiam tópicos automaticamente.</i>',
      ].join('\n');
      await safeSendHtml(ctx.api, ctx.chat.id, ctx.message?.message_thread_id, help);
    });

    instance.command('setforum', async ctx => {
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      if (ctx.chat?.type !== 'supergroup' || !ctx.chat?.is_forum) {
        await safeSendHtml(
          ctx.api,
          ctx.chat.id,
          threadId,
          '⚠️ Execute <code>/setforum</code> dentro de um grupo do Telegram com <b>Tópicos</b> ativados (e o bot como administrador com permissão "Gerenciar tópicos").',
        );
        return;
      }
      const title = ctx.chat.title || 'Grupo de Tópicos';
      const perm = await checkForumTopicPermissions(ctx.api, ctx.chat.id, ctx.me?.id);
      await configStore.updateConfig({
        forumChatId: ctx.chat.id,
        forumChatTitle: title,
        autoTopics: true,
      });
      lastForumSyncError = '';
      controller.emit({ type: 'telegram-config-changed' });
      const permWarning = perm.checked && !perm.allowed
        ? '\n\n⚠️ <b>Atenção:</b> o bot ainda não tem permissão de administrador <b>Gerenciar tópicos</b> neste grupo. Promova o bot a administrador e ative "Gerenciar tópicos" para que <code>/new</code> e sessões do desktop criem tópicos automaticamente.'
        : '';
      await safeSendHtml(
        ctx.api,
        ctx.chat.id,
        threadId,
        `✅ Grupo <b>${escapeHtml(title)}</b> configurado para tópicos automáticos!\nNovas sessões (via <code>/new</code> ou abertas no desktop) criarão tópicos aqui automaticamente.${permWarning}`,
      );
    });

    instance.command('unsetforum', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      await configStore.updateConfig({ forumChatId: null });
      controller.emit({ type: 'telegram-config-changed' });
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, '✅ Grupo de tópicos automáticos desvinculado.');
    });

    instance.command('status', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      let contextName = resolved.contextId;
      if (resolved.project) {
        try {
          const contexts = await controller.listContexts(resolved.project);
          contextName = contexts.find(c => c.id === resolved.contextId)?.name || resolved.contextId;
        } catch {}
      }
      const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
      const git = await controller.gitStatus(resolved.project);
      const html = formatStatusMessage({
        project: resolved.project,
        contextName,
        session,
        git,
        pendingSkills: pendingSkills.get(key) || [],
      });
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, html);
    });

    instance.command('projects', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const snap = await controller.snapshot();
      if (!snap.projects.length) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhum projeto cadastrado no Agent Arsenal.');
        return;
      }
      const kb = new InlineKeyboard();
      for (const item of snap.projects) {
        const mark = item.directory === snap.project ? '✅ ' : '';
        const label = `${mark}${path.basename(item.directory)}${item.available ? '' : ' (indisponível)'}`;
        kb.text(label.slice(0, 56), registerCallback({ action: 'select-project', key, directory: item.directory })).row();
      }
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, '📁 <b>Selecione o projeto:</b>', { reply_markup: kb });
    });

    instance.command('contexts', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.project) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Selecione um projeto primeiro com /projects.');
        return;
      }
      const contexts = await controller.listContexts(resolved.project);
      const kb = new InlineKeyboard();
      for (const item of contexts) {
        const mark = item.id === resolved.contextId ? '✅ ' : '';
        kb.text(`${mark}${item.name}`.slice(0, 56), registerCallback({ action: 'select-context', key, project: resolved.project, contextId: item.id })).row();
      }
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, '🗂️ <b>Selecione o contexto:</b>', { reply_markup: kb });
    });

    instance.command('newcontext', async ctx => {
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      const key = bindingKey(ctx.chat.id, threadId);
      const name = (ctx.match || '').trim();
      if (!name) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Uso: <code>/newcontext Nome do contexto</code>');
        return;
      }
      const resolved = await resolveBinding(key);
      if (!resolved.project) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Selecione um projeto primeiro com /projects.');
        return;
      }
      const created = await controller.createContext(resolved.project, name);
      const forumChatId = await resolveForumChatId(ctx.chat);
      let topicError = '';
      if (forumChatId) {
        const projectName = path.basename(resolved.project);
        const topicName = cleanTopicSegment(`🗂️ ${created.name} · ${projectName}`).slice(0, 128);
        let topic = null;
        try {
          topic = await createTopicBinding(ctx.api, forumChatId, {
            project: resolved.project,
            contextId: created.id,
            sessionId: null,
            topicName,
          });
          lastForumSyncError = '';
        } catch (err) {
          topicError = formatTopicCreationError(err);
          console.warn('Telegram /newcontext createForumTopic:', err?.description || err?.message || err);
        }
        if (topic) {
          await safeSendHtml(
            ctx.api,
            topic.chatId,
            topic.threadId,
            `🗂️ Contexto <b>${escapeHtml(created.name)}</b> pronto neste tópico. Envie uma mensagem ou <code>/new</code> para iniciar.`,
          );
          await safeSendHtml(
            ctx.api,
            ctx.chat.id,
            threadId,
            `✅ Contexto <b>${escapeHtml(created.name)}</b> criado com o tópico <b>${escapeHtml(topic.topicName)}</b>.`,
          );
          return;
        }
      }
      await configStore.setBinding(key, { project: resolved.project, contextId: created.id, sessionId: null });
      const warning = topicError ? `\n\n⚠️ Não foi possível criar o tópico automaticamente: ${escapeHtml(topicError)}` : '';
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, `✅ Contexto <b>${escapeHtml(created.name)}</b> criado e selecionado.${warning}`);
    });

    instance.command('sessions', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.project) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Selecione um projeto primeiro com /projects.');
        return;
      }
      const context = await controller.readContext(resolved.project, resolved.contextId);
      const liveIds = new Set(controller.listLiveSessions(resolved.project, resolved.contextId).map(s => s.id));
      const agents = (context.agents || []).filter(a => a.mode !== 'background-subagent').slice(0, 15);
      const kb = new InlineKeyboard();
      for (const agent of agents) {
        const current = agent.id === resolved.sessionId ? '✅ ' : liveIds.has(agent.id) ? '🟢 ' : '⚪ ';
        const label = `${current}${agent.agent} · ${(agent.title || agent.task || agent.id.slice(0, 8)).slice(0, 32)}`;
        kb.text(label, registerCallback({
          action: 'select-session',
          key,
          project: resolved.project,
          contextId: resolved.contextId,
          sessionId: agent.id,
        })).row();
      }
      kb.text('➕ Nova sessão', registerCallback({ action: 'new-session', key, project: resolved.project, contextId: resolved.contextId }));
      await safeSendHtml(
        ctx.api,
        ctx.chat.id,
        threadId,
        `💬 <b>Sessões em ${escapeHtml(context.name)}:</b>\n🟢 ativa | ⚪ arquivada | ✅ vinculada`,
        { reply_markup: kb },
      );
    });

    instance.command('new', async ctx => {
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      const key = bindingKey(ctx.chat.id, threadId);
      const raw = (ctx.match || '').trim();
      const [firstToken, ...rest] = raw ? raw.split(/\s+/) : [];
      const driverIds = Object.keys(controller.drivers);
      let driverOverride;
      let initialPrompt = raw;
      if (firstToken && driverIds.includes(firstToken.toLowerCase())) {
        driverOverride = firstToken.toLowerCase();
        initialPrompt = rest.join(' ');
      }
      try {
        const resolved = await resolveBinding(key);
        if (!resolved.project) {
          throw new Error('Nenhum projeto selecionado no Agent Arsenal. Use /projects para escolher um.');
        }
        const forumChatId = await resolveForumChatId(ctx.chat);
        let topicError = '';
        if (forumChatId) {
          const cfg = await configStore.getPublicConfig();
          const snap = await controller.snapshot();
          const preferred = driverOverride || cfg.defaultDriver || 'claude';
          const availableDriver = snap.harnesses.find(h => h.id === preferred && h.path)?.id
            || snap.harnesses.find(h => h.path)?.id;
          if (!availableDriver) {
            throw new Error('Nenhum provedor (Claude, Codex ou Antigravity) está disponível nesta máquina.');
          }
          const contextName = await resolveContextName(resolved.project, resolved.contextId);
          const driverName = controller.drivers?.[availableDriver]?.displayName || availableDriver;
          const topicName = formatTopicName({
            driverName,
            title: initialPrompt,
            contextName,
            project: resolved.project,
          });
          let topic = null;
          try {
            topic = await createTopicBinding(ctx.api, forumChatId, {
              project: resolved.project,
              contextId: resolved.contextId,
              sessionId: null,
              topicName,
            });
            lastForumSyncError = '';
          } catch (topicErr) {
            topicError = formatTopicCreationError(topicErr);
            console.warn('Telegram /new createForumTopic:', topicErr?.description || topicErr?.message || topicErr);
          }
          if (topic) {
            const created = await ensureActiveSession(topic.key, { autoCreate: true, driverOverride: availableDriver, initialPrompt });
            await safeSendHtml(
              ctx.api,
              topic.chatId,
              topic.threadId,
              `✨ Nova sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code> iniciada com <b>${escapeHtml(created.session.name)}</b>.`,
            );
            if (ctx.chat.id !== topic.chatId || threadId !== topic.threadId) {
              await safeSendHtml(
                ctx.api,
                ctx.chat.id,
                threadId,
                `✨ Tópico <b>${escapeHtml(topic.topicName)}</b> criado com a sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code>.`,
              );
            }
            return;
          }
        }
        // Clear current session binding so ensureActiveSession creates a fresh one
        await configStore.setBinding(key, { project: resolved.project, contextId: resolved.contextId, sessionId: null });
        const created = await ensureActiveSession(key, { autoCreate: true, driverOverride, initialPrompt });
        const fallbackWarning = topicError
          ? `\n\n⚠️ Não foi possível criar o tópico automaticamente: ${escapeHtml(topicError)}`
          : '';
        await safeSendHtml(
          ctx.api,
          ctx.chat.id,
          threadId,
          `✨ Nova sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code> iniciada com <b>${escapeHtml(created.session.name)}</b>.${fallbackWarning}`,
        );
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    instance.command('resume', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const fresh = (ctx.match || '').trim().toLowerCase() === 'fresh';
      const resolved = await resolveBinding(key);
      if (!resolved.project || !resolved.sessionId) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão vinculada. Use /sessions para escolher uma.');
        return;
      }
      try {
        const resumed = await withTelegramLaunch(() => controller.resumeAgent({
          project: resolved.project,
          contextId: resolved.contextId,
          id: resolved.sessionId,
          fresh,
          integrated: true,
        }, { announce: true }));
        const info = controller.getSessionInfo(resumed.id);
        deliveredCounts.set(resumed.id, info?.history?.length ?? 0);
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `▶️ Sessão <code>${escapeHtml(resumed.id.slice(0, 8))}</code> retomada (${fresh ? 'nova conversa com memória' : 'continuação'}).`);
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    instance.command('interrupt', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.sessionId) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão vinculada.');
        return;
      }
      try {
        controller.interrupt(resolved.sessionId);
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, '⏸️ Interrupção solicitada.');
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    instance.command('stop', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.sessionId) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão vinculada.');
        return;
      }
      try {
        await controller.stop(resolved.sessionId);
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, '⏹️ Sessão encerrada.');
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    instance.command('delete', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.project || !resolved.sessionId) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão vinculada para excluir.');
        return;
      }
      const kb = new InlineKeyboard()
        .text('🗑️ Confirmar exclusão', registerCallback({ action: 'delete-confirm', key, project: resolved.project, contextId: resolved.contextId, sessionId: resolved.sessionId }))
        .text('Cancelar', registerCallback({ action: 'noop' }));
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, `Excluir permanentemente a sessão <code>${escapeHtml(resolved.sessionId.slice(0, 8))}</code>?`, { reply_markup: kb });
    });

    instance.command('provider', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
      const snap = await controller.snapshot();
      const kb = new InlineKeyboard();
      for (const h of snap.harnesses) {
        const mark = session?.driver === h.id ? '✅ ' : '';
        const statusLabel = h.path ? '' : ' (indisponível)';
        kb.text(`${mark}${h.name}${statusLabel}`, registerCallback({
          action: 'change-provider',
          key,
          provider: h.id,
        })).row();
      }
      await safeSendHtml(
        ctx.api,
        ctx.chat.id,
        threadId,
        session && !session.exited
          ? `🔄 <b>Trocar provedor da sessão</b> (atual: ${escapeHtml(session.name)}):`
          : '🔄 <b>Definir provedor padrão para novas sessões:</b>',
        { reply_markup: kb },
      );
    });

    instance.command('model', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      try {
        const { project, contextId, sessionId, session } = await ensureActiveSession(key, { autoCreate: false });
        if (!session) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão ativa. Use /new ou /sessions primeiro.');
          return;
        }
        const models = await controller.harnessModels(project, session.driver);
        if (!models.length) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, `Nenhum catálogo de modelos retornado para ${escapeHtml(session.name)}.`);
          return;
        }
        const currentModel = session.state?.configuration?.model || session.state?.effective?.model;
        const kb = new InlineKeyboard();
        for (const item of models.slice(0, 15)) {
          const mark = item.id === currentModel ? '✅ ' : '';
          kb.text(`${mark}${item.label || item.id}`.slice(0, 56), registerCallback({
            action: 'change-model',
            project,
            contextId,
            sessionId,
            model: item.id,
          })).row();
        }
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `🧠 <b>Modelos disponíveis (${escapeHtml(session.name)}):</b>`, { reply_markup: kb });
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    instance.command('autonomous', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const arg = (ctx.match || '').trim().toLowerCase();
      try {
        const { project, contextId, sessionId, session } = await ensureActiveSession(key, { autoCreate: false });
        if (!session) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão ativa. Use /new ou /sessions primeiro.');
          return;
        }
        const next = arg === 'on' || arg === 'true' ? true : arg === 'off' || arg === 'false' ? false : !session.state?.autonomous;
        controller.setAutonomous(project, contextId, sessionId, next);
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚡ Modo autônomo: <b>${next ? 'ATIVADO' : 'DESATIVADO'}</b>.`);
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    instance.command('skills', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      const skills = await controller.listSkills(resolved.project);
      if (!skills.length) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma skill utilizável encontrada.');
        return;
      }
      const chosen = pendingSkills.get(key) || [];
      const kb = new InlineKeyboard();
      for (const skill of skills.slice(0, 20)) {
        const selected = chosen.some(s => s.id === skill.id && s.scope === skill.scope);
        kb.text(`${selected ? '✅ ' : ''}${skill.name} (${skill.scope})`.slice(0, 56), registerCallback({
          action: 'toggle-skill',
          key,
          skill: { id: skill.id, scope: skill.scope, name: skill.name },
        })).row();
      }
      if (chosen.length) {
        kb.text('🧹 Limpar seleção', registerCallback({ action: 'clear-skills', key }));
      }
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, '🧩 <b>Skills para a próxima mensagem:</b>', { reply_markup: kb });
    });

    instance.command('workflow', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
      const activeWf = session?.state?.workflow;
      const kb = new InlineKeyboard();
      if (activeWf && activeWf.status !== 'completed' && activeWf.status !== 'cancelled') {
        kb.text('▶️ Retomar workflow', registerCallback({ action: 'wf-control', sessionId: session.id, runId: activeWf.id, wfAction: 'resume' }))
          .text('⏹️ Cancelar workflow', registerCallback({ action: 'wf-control', sessionId: session.id, runId: activeWf.id, wfAction: 'cancel' }))
          .row();
      }
      const workflows = await controller.listWorkflows();
      const selected = pendingWorkflows.get(key);
      for (const wf of workflows.slice(0, 15)) {
        const mark = selected?.id === wf.id ? '✅ ' : '';
        kb.text(`${mark}${wf.name}`.slice(0, 56), registerCallback({ action: 'select-workflow', key, workflow: { id: wf.id, name: wf.name } })).row();
      }
      if (selected) {
        kb.text('🧹 Desmarcar workflow', registerCallback({ action: 'clear-workflow', key }));
      }
      if (!workflows.length && !activeWf) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhum workflow configurado no Agent Arsenal.');
        return;
      }
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, '🔀 <b>Workflows:</b> selecione um para disparar na próxima mensagem ou controle o ativo.', { reply_markup: kb });
    });

    instance.command('queue', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
      const pending = session?.state?.pendingMessages || [];
      if (!pending.length) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, '📭 A fila de mensagens está vazia.');
        return;
      }
      const kb = new InlineKeyboard();
      const lines = ['📬 <b>Mensagens na fila:</b>'];
      pending.forEach((item, idx) => {
        lines.push(`${idx + 1}. ${escapeHtml((item.message || '(imagem)').slice(0, 80))}`);
        kb.text(`❌ Remover #${idx + 1}`, registerCallback({ action: 'remove-queued', sessionId: session.id, messageId: item.id })).row();
      });
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, lines.join('\n'), { reply_markup: kb });
    });

    instance.command('usage', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
      if (!session) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão ativa vinculada.');
        return;
      }
      try { controller.refreshSessionLimits(resolved.project, resolved.contextId, resolved.sessionId); } catch {}
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, formatUsageMessage(session.usage, session.limits));
    });

    instance.command('memory', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.project) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Selecione um projeto primeiro com /projects.');
        return;
      }
      const raw = (ctx.match || '').trim();
      const match = /^(context|project)\s+([\s\S]+)$/i.exec(raw);
      if (match) {
        const kind = match[1].toLowerCase();
        await controller.saveMemory(resolved.project, resolved.contextId, kind, match[2].trim());
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `💾 Notas de <b>${escapeHtml(kind)}</b> atualizadas.`);
        return;
      }
      const context = await controller.readContext(resolved.project, resolved.contextId);
      const lines = [
        `📒 <b>Memória — ${escapeHtml(context.name)}</b>`,
        '',
        '<b>Notas do projeto:</b>',
        escapeHtml((context.projectNotes || '(vazio)').slice(0, 1500)),
        '',
        '<b>Notas do contexto:</b>',
        escapeHtml((context.contextNotes || '(vazio)').slice(0, 1500)),
        '',
        '<i>Para editar: /memory context &lt;texto&gt; ou /memory project &lt;texto&gt;</i>',
      ];
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, lines.join('\n'));
    });

    instance.command('handoff', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.project || !resolved.sessionId) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão vinculada.');
        return;
      }
      const text = (ctx.match || '').trim();
      if (text) {
        await controller.saveHandoff(resolved.project, resolved.contextId, resolved.sessionId, text);
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, '📝 Repasse salvo com sucesso.');
        return;
      }
      const context = await controller.readContext(resolved.project, resolved.contextId);
      const agent = (context.agents || []).find(a => a.id === resolved.sessionId);
      const existing = agent?.handoff || '(nenhum repasse salvo nesta sessão)';
      await safeSendHtml(
        ctx.api,
        ctx.chat.id,
        threadId,
        `📝 <b>Repasse da sessão:</b>\n\n${escapeHtml(String(existing).slice(0, 3200))}\n\n<i>Para salvar: /handoff &lt;resumo&gt;</i>`,
      );
    });

    // Inline keyboard callbacks
    instance.on('callback_query:data', async ctx => {
      const data = ctx.callbackQuery.data;
      if (!data.startsWith('cb:')) {
        await ctx.answerCallbackQuery().catch(() => {});
        return;
      }
      const payload = callbacks.get(data.slice(3));
      if (!payload) {
        await ctx.answerCallbackQuery({ text: 'Ação expirada. Execute o comando novamente.' }).catch(() => {});
        return;
      }

      try {
        switch (payload.action) {
          case 'noop':
            await ctx.answerCallbackQuery({ text: 'Cancelado.' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;

          case 'select-project':
            await controller.selectProject(payload.directory);
            await configStore.setBinding(payload.key, { project: payload.directory, contextId: 'geral', sessionId: null });
            await ctx.answerCallbackQuery({ text: 'Projeto selecionado!' });
            await ctx.editMessageText(`✅ Projeto selecionado: <code>${escapeHtml(payload.directory)}</code>`, { parse_mode: 'HTML' }).catch(() => {});
            break;

          case 'select-context':
            await configStore.setBinding(payload.key, { project: payload.project, contextId: payload.contextId, sessionId: null });
            await ctx.answerCallbackQuery({ text: 'Contexto selecionado!' });
            await ctx.editMessageText(`✅ Contexto alterado.`, { parse_mode: 'HTML' }).catch(() => {});
            break;

          case 'select-session': {
            await configStore.setBinding(payload.key, { project: payload.project, contextId: payload.contextId, sessionId: payload.sessionId });
            const info = controller.getSessionInfo(payload.sessionId);
            if (info) deliveredCounts.set(payload.sessionId, info.history?.length ?? 0);
            await ctx.answerCallbackQuery({ text: 'Sessão vinculada!' });
            await ctx.editMessageText(`✅ Sessão <code>${escapeHtml(payload.sessionId.slice(0, 8))}</code> vinculada a este chat.`, { parse_mode: 'HTML' }).catch(() => {});
            break;
          }

          case 'new-session': {
            const forumChatId = await resolveForumChatId(ctx.callbackQuery?.message?.chat);
            let topicError = '';
            if (forumChatId) {
              const cfg = await configStore.getPublicConfig();
              const snap = await controller.snapshot();
              const preferred = cfg.defaultDriver || 'claude';
              const availableDriver = snap.harnesses.find(h => h.id === preferred && h.path)?.id
                || snap.harnesses.find(h => h.path)?.id;
              if (availableDriver) {
                const contextName = await resolveContextName(payload.project, payload.contextId);
                const driverName = controller.drivers?.[availableDriver]?.displayName || availableDriver;
                const topicName = formatTopicName({ driverName, contextName, project: payload.project });
                let topic = null;
                try {
                  topic = await createTopicBinding(ctx.api, forumChatId, {
                    project: payload.project,
                    contextId: payload.contextId,
                    sessionId: null,
                    topicName,
                  });
                  lastForumSyncError = '';
                } catch (err) {
                  topicError = formatTopicCreationError(err);
                  console.warn('Telegram new-session createForumTopic:', err?.description || err?.message || err);
                }
                if (topic) {
                  const created = await ensureActiveSession(topic.key, { autoCreate: true, driverOverride: availableDriver });
                  await safeSendHtml(
                    ctx.api,
                    topic.chatId,
                    topic.threadId,
                    `✨ Nova sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code> iniciada com <b>${escapeHtml(created.session.name)}</b>.`,
                  );
                  await ctx.answerCallbackQuery({ text: 'Tópico e sessão criados!' });
                  await ctx.editMessageText(`✨ Tópico <b>${escapeHtml(topic.topicName)}</b> criado com a sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code>.`, { parse_mode: 'HTML' }).catch(() => {});
                  break;
                }
              }
            }
            await configStore.setBinding(payload.key, { project: payload.project, contextId: payload.contextId, sessionId: null });
            const created = await ensureActiveSession(payload.key, { autoCreate: true });
            const warning = topicError ? `\n\n⚠️ Não foi possível criar o tópico automaticamente: ${escapeHtml(topicError)}` : '';
            await ctx.answerCallbackQuery({ text: 'Sessão criada!' });
            await ctx.editMessageText(`✨ Nova sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code> (${escapeHtml(created.session.name)}) iniciada.${warning}`, { parse_mode: 'HTML' }).catch(() => {});
            break;
          }

          case 'delete-confirm':
            await controller.deleteAgent(payload.project, payload.contextId, payload.sessionId);
            await configStore.deleteBindingsBySession(payload.sessionId);
            deliveredCounts.delete(payload.sessionId);
            await ctx.answerCallbackQuery({ text: 'Sessão excluída.' });
            await ctx.editMessageText(`🗑️ Sessão <code>${escapeHtml(payload.sessionId.slice(0, 8))}</code> excluída.`, { parse_mode: 'HTML' }).catch(() => {});
            break;

          case 'change-provider': {
            const resolved = await resolveBinding(payload.key);
            const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
            if (session && session.integrated && !session.exited) {
              await ctx.answerCallbackQuery({ text: 'Transferindo sessão...' });
              await controller.changeSessionProvider(resolved.project, resolved.contextId, resolved.sessionId, payload.provider);
              await ctx.editMessageText(`✅ Provedor alterado para <b>${escapeHtml(payload.provider)}</b>.`, { parse_mode: 'HTML' }).catch(() => {});
            } else {
              await configStore.updateConfig({ defaultDriver: payload.provider });
              await ctx.answerCallbackQuery({ text: 'Provedor padrão atualizado!' });
              await ctx.editMessageText(`✅ Provedor padrão definido para <b>${escapeHtml(payload.provider)}</b>.`, { parse_mode: 'HTML' }).catch(() => {});
            }
            break;
          }

          case 'change-model':
            await ctx.answerCallbackQuery({ text: 'Atualizando modelo...' });
            await controller.changeSessionModel(payload.project, payload.contextId, payload.sessionId, { model: payload.model });
            await ctx.editMessageText(`✅ Modelo alterado para <code>${escapeHtml(payload.model)}</code>.`, { parse_mode: 'HTML' }).catch(() => {});
            break;

          case 'toggle-skill': {
            const list = pendingSkills.get(payload.key) || [];
            const exists = list.some(s => s.id === payload.skill.id && s.scope === payload.skill.scope);
            const next = exists
              ? list.filter(s => !(s.id === payload.skill.id && s.scope === payload.skill.scope))
              : [...list, payload.skill];
            pendingSkills.set(payload.key, next);
            await ctx.answerCallbackQuery({ text: exists ? `Removida: ${payload.skill.name}` : `Selecionada: ${payload.skill.name}` });
            break;
          }

          case 'clear-skills':
            pendingSkills.delete(payload.key);
            await ctx.answerCallbackQuery({ text: 'Skills limpas.' });
            await ctx.editMessageText('🧹 Seleção de skills limpa.').catch(() => {});
            break;

          case 'select-workflow':
            pendingWorkflows.set(payload.key, payload.workflow);
            await ctx.answerCallbackQuery({ text: `Workflow selecionado: ${payload.workflow.name}` });
            await ctx.editMessageText(`🔀 Workflow <b>${escapeHtml(payload.workflow.name)}</b> será usado na próxima mensagem.`, { parse_mode: 'HTML' }).catch(() => {});
            break;

          case 'clear-workflow':
            pendingWorkflows.delete(payload.key);
            await ctx.answerCallbackQuery({ text: 'Workflow desmarcado.' });
            await ctx.editMessageText('🧹 Workflow desmarcado.').catch(() => {});
            break;

          case 'wf-control':
            controller.controlWorkflow(payload.sessionId, payload.runId, payload.wfAction, true);
            await ctx.answerCallbackQuery({ text: payload.wfAction === 'resume' ? 'Retomando workflow...' : 'Cancelando workflow...' });
            break;

          case 'remove-queued':
            controller.removeMessage(payload.sessionId, payload.messageId, false);
            await ctx.answerCallbackQuery({ text: 'Mensagem removida da fila.' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;

          case 'approval':
            controller.decideApproval(payload.project, payload.contextId, payload.sessionId, payload.requestId, payload.allowed, payload.remember);
            await ctx.answerCallbackQuery({ text: payload.allowed ? (payload.remember ? 'Sempre permitido!' : 'Permitido!') : 'Negado.' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;

          case 'question-opt': {
            const state = postedQuestions.get(payload.mapKey);
            if (payload.multi && state) {
              if (state.selected.has(payload.label)) state.selected.delete(payload.label);
              else state.selected.add(payload.label);
              await ctx.answerCallbackQuery({ text: `Selecionadas: ${[...state.selected].join(', ') || '(nenhuma)'}` });
            } else {
              controller.answerQuestion(payload.project, payload.contextId, payload.sessionId, payload.requestId, [[payload.label]]);
              await ctx.answerCallbackQuery({ text: `Respondido: ${payload.label}` });
              await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            }
            break;
          }

          case 'question-submit': {
            const state = postedQuestions.get(payload.mapKey);
            const selected = state ? [...state.selected] : [];
            if (!selected.length) {
              await ctx.answerCallbackQuery({ text: 'Selecione ao menos uma opção.', show_alert: true });
              break;
            }
            controller.answerQuestion(payload.project, payload.contextId, payload.sessionId, payload.requestId, [selected]);
            await ctx.answerCallbackQuery({ text: 'Resposta enviada!' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;
          }

          case 'question-text':
            awaitingQuestionText.set(payload.bindingKey, {
              sessionId: payload.sessionId,
              project: payload.project,
              contextId: payload.contextId,
              requestId: payload.requestId,
            });
            await ctx.answerCallbackQuery({ text: 'Envie sua resposta como mensagem de texto.' });
            break;

          case 'question-cancel':
            controller.answerQuestion(payload.project, payload.contextId, payload.sessionId, payload.requestId, null);
            await ctx.answerCallbackQuery({ text: 'Pergunta cancelada.' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;

          default:
            await ctx.answerCallbackQuery().catch(() => {});
        }
      } catch (error) {
        await ctx.answerCallbackQuery({ text: (error?.message || 'Erro ao executar ação.').slice(0, 180), show_alert: true }).catch(() => {});
      }
    });

    // Helper to download Telegram file as data URL
    async function downloadTelegramImage(api, fileId, fallbackMime) {
      const file = await api.getFile(fileId);
      const token = await configStore.getToken();
      const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
      const response = await fetchImpl(url);
      if (!response.ok) throw new Error('Falha ao baixar imagem do Telegram.');
      const buffer = Buffer.from(await response.arrayBuffer());
      const mime = guessImageMime(file.file_path, fallbackMime);
      return `data:${mime};base64,${buffer.toString('base64')}`;
    }

    // Handle photo / image document messages
    instance.on(['message:photo', 'message:document'], async ctx => {
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      const key = bindingKey(ctx.chat.id, threadId);
      let fileId;
      let fallbackMime = 'image/jpeg';

      if (ctx.message.photo?.length) {
        fileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
      } else if (ctx.message.document?.mime_type?.startsWith('image/')) {
        fileId = ctx.message.document.file_id;
        fallbackMime = ctx.message.document.mime_type;
      } else {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'ℹ️ Apenas imagens (PNG, JPEG, WebP, GIF) podem ser anexadas ao chat.');
        return;
      }

      try {
        const dataUrl = await downloadTelegramImage(ctx.api, fileId, fallbackMime);
        const { sessionId, session } = await ensureActiveSession(key, { autoCreate: true });
        const skills = pendingSkills.get(key) || [];
        const workflow = pendingWorkflows.get(key);
        pendingSkills.delete(key);
        pendingWorkflows.delete(key);
        const caption = (ctx.message.caption || '').trim();
        await controller.sendPrompt(sessionId, caption, [dataUrl], workflow?.id, skills);
        if (threadId && caption && session && !session.title) {
          const bindings = await configStore.findBindingsBySession(sessionId);
          await syncTopicName(ctx.api, session, bindings, caption);
        }
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    // Handle regular text messages
    instance.on('message:text', async ctx => {
      const text = ctx.message.text;
      if (!text || text.startsWith('/')) return;
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      const key = bindingKey(ctx.chat.id, threadId);

      // Check if replying to an open custom-text question
      const pendingQ = awaitingQuestionText.get(key);
      if (pendingQ) {
        awaitingQuestionText.delete(key);
        try {
          controller.answerQuestion(pendingQ.project, pendingQ.contextId, pendingQ.sessionId, pendingQ.requestId, [[text]]);
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, '✅ Resposta enviada ao agente.');
        } catch (error) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
        }
        return;
      }

      try {
        const { sessionId, session } = await ensureActiveSession(key, { autoCreate: true });
        const skills = pendingSkills.get(key) || [];
        const workflow = pendingWorkflows.get(key);
        pendingSkills.delete(key);
        pendingWorkflows.delete(key);
        await controller.sendPrompt(sessionId, text, [], workflow?.id, skills);
        if (threadId && session && !session.title) {
          const bindings = await configStore.findBindingsBySession(sessionId);
          await syncTopicName(ctx.api, session, bindings, text);
        }
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error.message)}`);
      }
    });

    instance.catch(err => {
      console.warn('Telegram bot error:', err?.message || err);
    });
  }

  async function start({ polling = true } = {}) {
    await stop();
    const token = await configStore.getToken();
    const pub = await configStore.getPublicConfig();
    if (!pub.enabled || !token) {
      setStatus({ state: 'disconnected', botUsername: '', error: '' });
      return null;
    }

    setStatus({ state: 'connecting', error: '' });
    const instance = createBot(token);
    wireBotHandlers(instance);
    bot = instance;
    unsubscribeEvents = controller.onEvent(event => {
      void handleControllerEvent(event).catch(error => console.warn('Telegram event sync:', error?.message || error));
    });

    try {
      await instance.init();
      await instance.api.setMyCommands(BOT_COMMANDS).catch(error => {
        console.warn('Telegram setMyCommands:', error?.message || error);
      });
      const username = instance.botInfo?.username || '';
      if (polling) {
        runningPromise = instance.start({
          drop_pending_updates: false,
          onStart: () => setStatus({ state: 'connected', botUsername: username, error: '' }),
        }).catch(error => {
          if (bot === instance) {
            setStatus({ state: 'error', error: error?.message || String(error) });
          }
        });
      } else {
        setStatus({ state: 'connected', botUsername: username, error: '' });
      }
      return instance;
    } catch (error) {
      await stop();
      setStatus({ state: 'error', botUsername: '', error: error?.message || String(error) });
      return null;
    }
  }

  async function stop() {
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    for (const entry of streamingState.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    streamingState.clear();
    const current = bot;
    bot = null;
    if (current) {
      try { await current.stop(); } catch {}
    }
    runningPromise = null;
    setStatus({ state: 'disconnected', botUsername: '', error: '' });
  }

  return {
    start,
    stop,
    getStatus,
    getBot: () => bot,
    handleControllerEvent,
  };
}

module.exports = {
  createTelegramBotService,
  bindingKey,
  parseBindingKey,
  normalizeThreadId,
  formatTopicName,
  formatTopicCreationError,
  BOT_COMMANDS,
};
