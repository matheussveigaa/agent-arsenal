const crypto = require('node:crypto');
const path = require('node:path');
const { Bot, InlineKeyboard, InputFile } = require('grammy');
const {
  escapeHtml,
  stripHtmlToPlainText,
  splitMarkdownForTelegram,
  formatStreamingPreviewHtml,
  formatPreviewText,
  formatApprovalMessage,
  formatPlanReviewMessage,
  parseAutoApprovalNotice,
  formatAutoApprovalSummary,
  normalizeQuestionPrompts,
  formatQuestionMessage,
  formatUsageMessage,
  formatStatusMessage,
  formatEffortLabel,
  parseEffortInput,
  resolveModelEfforts,
  getSessionModelInfo,
  formatSessionIndicator,
} = require('./telegram-format.cjs');
const { DEFAULT_CAVEMAN_MODE, cavemanLabel, parseCavemanMode } = require('./caveman.cjs');
const { createActivityTracker } = require('./telegram-activity.cjs');
const { sendReferencedImages } = require('./telegram-image-send.cjs');
const { redactToken, safeErrorMessage, readBodyWithLimit } = require('./telegram-security.cjs');
const {
  VIDEO_DOWNLOAD_LIMIT_BYTES,
  extractVideoAttachment,
  formatVideoTooLargeMessage,
  isFileTooBigError,
  saveVideoToProject,
  pruneProjectMedia,
  PRUNE_INTERVAL_MS,
  createFrameExtractor,
  buildVideoPrompt,
} = require('./telegram-video.cjs');

const LONG_DOCUMENT_THRESHOLD = 14000;

const BOT_COMMANDS = [
  { command: 'help', description: 'Ver ajuda e comandos disponíveis' },
  { command: 'status', description: 'Status da sessão atual e git status' },
  { command: 'projects', description: 'Listar e trocar de projeto' },
  { command: 'contexts', description: 'Listar e trocar de contexto' },
  { command: 'newcontext', description: 'Criar novo contexto' },
  { command: 'sessions', description: 'Listar e selecionar sessões' },
  { command: 'new', description: 'Abrir novo chat (escolher provedor, modelo e esforço)' },
  { command: 'resume', description: 'Retomar sessão vinculada' },
  { command: 'interrupt', description: 'Interromper turno em execução' },
  { command: 'force', description: 'Forçar envio de mensagem interrompendo execução atual' },
  { command: 'stop', description: 'Encerrar sessão atual' },
  { command: 'delete', description: 'Excluir sessão vinculada' },
  { command: 'provider', description: 'Trocar provedor (Claude, Codex, Antigravity)' },
  { command: 'model', description: 'Trocar modelo e esforço' },
  { command: 'effort', description: 'Trocar nível de esforço do modelo atual' },
  { command: 'autonomous', description: 'Alternar modo autônomo (on/off)' },
  { command: 'caveman', description: 'Alterar modo Caveman (off|lite|full|ultra)' },
  { command: 'skills', description: 'Selecionar skills para a próxima mensagem' },
  { command: 'workflow', description: 'Executar ou controlar workflow' },
  { command: 'crons', description: 'Listar e controlar crons agendadas da sessão atual' },
  { command: 'review', description: 'Ver ou decidir a revisão de plano/OpenSpec pendente' },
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
  typingIntervalMs = undefined,
  statusThrottleMs = undefined,
  startGraceMs = undefined,
  frameExtractor = createFrameExtractor(),
  rateLimitSleep = undefined,
}) {
  const activity = createActivityTracker({ typingIntervalMs, statusThrottleMs, startGraceMs });
  const sentImages = new Set();
  let bot = null;
  let runningPromise = null;
  let status = { state: 'disconnected', botUsername: '', error: '' };
  let unsubscribeEvents = null;
  let pruneTimer = null;

  // Per-binding ephemeral UI state (pending skills, pending workflow, custom question input)
  const pendingSkills = new Map(); // key -> Array<{ id, scope, name }>
  const pendingWorkflows = new Map(); // key -> { id, name }
  const awaitingQuestionText = new Map(); // key -> { sessionId, project, contextId, requestId }
  const awaitingReviewFeedback = new Map(); // key -> { sessionId, project, contextId, reviewId, mapKey }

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
  const autoApprovalNotices = new Map(); // `${key}|${sessionId}` -> { messageId, autonomousCount, historyCount, lastHtml }
  const sessionEventQueues = new Map(); // sessionId -> Promise<void>
  const postedApprovals = new Map(); // `${key}|${sessionId}|${requestId}` -> { chatId, threadId, messageId }
  const postedQuestions = new Map(); // `${key}|${sessionId}|${requestId}` -> { chatId, threadId, messageId, selected: Set<string>, multi: boolean, question }
  const postedPlanReviews = new Map(); // `${key}|${sessionId}|${reviewId}` -> { chatId, threadId, messageId, bindingKey, status }
  const syncingSessions = new Set(); // sessionId currently being auto-synced to forum
  const telegramStoppingSessions = new Map(); // sessionId -> bindingKey initiating /stop
  const telegramDeletingSessions = new Set(); // sessionId currently being deleted from Telegram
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
      const syncedInfo = info || session;
      await safeSendHtml(
        api,
        created.chatId,
        created.threadId,
        [
          '🖥️ <b>Sessão sincronizada do desktop</b>',
          `Projeto: <code>${escapeHtml(projectLabel)}</code>`,
          `Contexto: <b>${escapeHtml(contextName)}</b>`,
          formatSessionIndicator(syncedInfo, controller.drivers),
          `Sessão: <code>${escapeHtml(session.id.slice(0, 8))}</code>`,
        ].join('\n'),
      );
    } catch (error) {
      const reason = formatTopicCreationError(error);
      console.warn('Telegram desktop topic sync:', safeErrorMessage(error));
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
      const plain = stripHtmlToPlainText(html);
      return api.sendMessage(chatId, plain.slice(0, 4096), threadOptions(threadId, extra));
    }
  }

  async function safeEditHtml(api, chatId, messageId, html, extra = {}) {
    try {
      return await api.editMessageText(chatId, messageId, html, { parse_mode: 'HTML', ...extra });
    } catch (error) {
      const desc = String(error?.description || error?.message || '');
      if (/message is not modified/i.test(desc)) return null;
      if (!/can't parse entities/i.test(desc)) throw error;
      const plain = stripHtmlToPlainText(html);
      return api.editMessageText(chatId, messageId, plain.slice(0, 4096), extra);
    }
  }

  function enqueueSessionEvent(sessionId, task) {
    if (!sessionId) return task();
    const prev = sessionEventQueues.get(sessionId) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tracked = next.finally(() => {
      if (sessionEventQueues.get(sessionId) === tracked) {
        sessionEventQueues.delete(sessionId);
      }
    });
    sessionEventQueues.set(sessionId, tracked);
    return next;
  }

  async function sendFormattedMarkdown(api, chatId, threadId, markdown, { footerHtml = '', projectDir = undefined } = {}) {
    const text = String(markdown ?? '').trim();
    if (!text) return;
    const formatOpts = projectDir ? { projectDir } : undefined;
    const suffix = footerHtml ? `\n\n${footerHtml}` : '';
    const linkPreviewExtra = { link_preview_options: { is_disabled: true } };
    if (text.length > LONG_DOCUMENT_THRESHOLD) {
      const preview = text.slice(0, 1200) + '\n\n... (resposta completa anexada em arquivo)';
      const chunks = splitMarkdownForTelegram(preview, undefined, formatOpts);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const isLast = i === chunks.length - 1;
        const body = isLast && suffix && chunk.parseMode === 'HTML' && (chunk.text.length + suffix.length) <= 4096
          ? chunk.text + suffix
          : chunk.text;
        await api.sendMessage(
          chatId,
          body,
          threadOptions(threadId, chunk.parseMode ? { parse_mode: chunk.parseMode, ...linkPreviewExtra } : linkPreviewExtra),
        );
      }
      await api.sendDocument(
        chatId,
        new InputFile(Buffer.from(text, 'utf8'), 'resposta-agente.md'),
        threadOptions(threadId, { caption: 'Resposta completa' }),
      );
      return;
    }
    const chunks = splitMarkdownForTelegram(text, undefined, formatOpts);
    let footerSent = !suffix;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      const isLast = i === chunks.length - 1;
      let body = chunk.text;
      if (isLast && suffix && chunk.parseMode === 'HTML' && (body.length + suffix.length) <= 4096) {
        body += suffix;
        footerSent = true;
      }
      try {
        await api.sendMessage(
          chatId,
          body,
          threadOptions(threadId, chunk.parseMode ? { parse_mode: chunk.parseMode, ...linkPreviewExtra } : linkPreviewExtra),
        );
      } catch {
        const plainFooter = footerSent && footerHtml ? `\n\n${stripHtmlToPlainText(footerHtml)}` : '';
        await api.sendMessage(chatId, (stripHtmlToPlainText(chunk.text) + plainFooter).slice(0, 4096), threadOptions(threadId));
      }
    }
    if (!footerSent && footerHtml) {
      await safeSendHtml(api, chatId, threadId, footerHtml);
    }
  }

  /** Envia ao tópico as imagens (png/jpg/webp/gif) citadas na resposta do agente; falhas viram aviso, nunca exceção. */
  async function deliverReferencedImages(api, { chatId, threadId, sessionId, text, projectDir }) {
    try {
      const result = await sendReferencedImages({
        api, chatId, threadId, text, projectDir, sessionId, sentRegistry: sentImages, sleep: rateLimitSleep,
      });
      const notices = [
        ...result.failed.map(item => `não foi possível enviar <code>${escapeHtml(item.path)}</code> (${escapeHtml(String(item.error).slice(0, 120))})`),
        ...result.skipped.map(item => `<code>${escapeHtml(item)}</code> não enviada (limite de imagens por resposta ou de 50 MB do Telegram)`),
      ];
      if (notices.length) await safeSendHtml(api, chatId, threadId, `ℹ️ ${notices.join('\nℹ️ ')}`);
    } catch (error) {
      console.warn('Telegram image delivery:', safeErrorMessage(error));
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

  async function ensureActiveSession(key, {
    autoCreate = true,
    driverOverride = undefined,
    model = undefined,
    effort = undefined,
    initialPrompt = '',
  } = {}) {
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
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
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

  async function flushStreamMessage(api, streamKey, chatId, threadId, sessionId) {
    const entry = streamingState.get(streamKey);
    if (!entry) return;
    entry.timer = null;
    const text = entry.pendingText;
    if (!text || text === entry.lastText) return;
    const session = sessionId ? controller.getSessionInfo(sessionId) : null;
    const projectDir = session?.project || controller.getProject?.();
    const indicator = session ? `\n${formatSessionIndicator(session, controller.drivers)}` : '';
    const previewHtml = formatStreamingPreviewHtml(text, projectDir ? { projectDir } : undefined);
    const formatted = `⏳ <b>Em andamento...</b>${indicator}\n\n${previewHtml}`;
    const previewOptions = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
    try {
      if (!entry.messageId) {
        const sent = await api.sendMessage(chatId, formatted, threadOptions(threadId, previewOptions));
        entry.messageId = sent.message_id;
      } else {
        await api.editMessageText(chatId, entry.messageId, formatted, previewOptions);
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

  function clearAutoApprovalFor(key, sessionId) {
    autoApprovalNotices.delete(`${key}|${sessionId}`);
  }

  function clearAutoApprovalForSession(sessionId) {
    const suffix = `|${sessionId}`;
    for (const mapKey of autoApprovalNotices.keys()) {
      if (mapKey.endsWith(suffix)) autoApprovalNotices.delete(mapKey);
    }
  }

  async function clearPendingInteractionsForSession(api, sessionId) {
    for (const [mapKey, posted] of postedApprovals.entries()) {
      const [, sessId] = mapKey.split('|');
      if (sessId !== sessionId) continue;
      postedApprovals.delete(mapKey);
      try {
        await api?.editMessageReplyMarkup(posted.chatId, posted.messageId, { reply_markup: undefined });
      } catch {}
    }
    for (const [mapKey, posted] of postedQuestions.entries()) {
      const [, sessId] = mapKey.split('|');
      if (sessId !== sessionId) continue;
      postedQuestions.delete(mapKey);
      try {
        await api?.editMessageReplyMarkup(posted.chatId, posted.messageId, { reply_markup: undefined });
      } catch {}
    }
    for (const [bKey, pending] of awaitingQuestionText.entries()) {
      if (pending?.sessionId === sessionId) awaitingQuestionText.delete(bKey);
    }
  }

  function recordAutoApproval(key, sessionId, parsed) {
    const mapKey = `${key}|${sessionId}`;
    let group = autoApprovalNotices.get(mapKey);
    if (!group) {
      group = { messageId: null, autonomousCount: 0, historyCount: 0, lastHtml: '' };
      autoApprovalNotices.set(mapKey, group);
    }
    if (parsed.source === 'history') group.historyCount += 1;
    else group.autonomousCount += 1;
    return group;
  }

  async function flushAutoApprovalMessage(api, key, sessionId, chatId, threadId) {
    const mapKey = `${key}|${sessionId}`;
    const group = autoApprovalNotices.get(mapKey);
    if (!group) return;
    const html = formatAutoApprovalSummary(group);
    if (!html || html === group.lastHtml) return;
    if (group.messageId) {
      try {
        await safeEditHtml(api, chatId, group.messageId, html);
        group.lastHtml = html;
        return;
      } catch {
        // Fall back to sending a new message if the previous one was deleted or cannot be edited
      }
    }
    const sent = await safeSendHtml(api, chatId, threadId, html);
    if (sent?.message_id) group.messageId = sent.message_id;
    group.lastHtml = html;
  }

  function buildQuestionKeyboard({ mapKey, bindingKey, session, requestId, prompts, stepIndex, selected }) {
    const prompt = prompts[stepIndex] || { options: [], multiple: false, custom: true };
    const kb = new InlineKeyboard();
    prompt.options.forEach((opt, idx) => {
      const prefix = `${prompt.multiple && selected.has(opt.label) ? '✅ ' : ''}${idx + 1}. `;
      const maxLabel = Math.max(12, 54 - prefix.length);
      const shortLabel = opt.label.length > maxLabel ? `${opt.label.slice(0, maxLabel - 1)}…` : opt.label;
      kb.text(`${prefix}${shortLabel}`, registerCallback({
        action: 'question-opt',
        mapKey,
        sessionId: session.id,
        project: session.project,
        contextId: session.contextId,
        requestId,
        stepIndex,
        index: idx,
      })).row();
    });
    if (prompt.multiple && prompt.options.length) {
      kb.text(stepIndex + 1 < prompts.length ? '➡️ Próxima pergunta' : '📨 Enviar seleção', registerCallback({
        action: 'question-submit',
        mapKey,
        sessionId: session.id,
        project: session.project,
        contextId: session.contextId,
        requestId,
        stepIndex,
      })).row();
    }
    if (prompt.custom || !prompt.options.length) {
      kb.text('✍️ Responder por texto', registerCallback({
        action: 'question-text',
        mapKey,
        bindingKey,
        sessionId: session.id,
        project: session.project,
        contextId: session.contextId,
        requestId,
        stepIndex,
      }));
    }
    kb.text('🚫 Cancelar', registerCallback({
      action: 'question-cancel',
      mapKey,
      bindingKey,
      sessionId: session.id,
      project: session.project,
      contextId: session.contextId,
      requestId,
    }));
    return kb;
  }

  async function advanceOrFinishQuestion(api, mapKey, state, stepAnswer) {
    const { prompts, stepIndex, session, question, chatId, messageId, bindingKey } = state;
    state.answers[stepIndex] = stepAnswer;
    state.selected.clear();
    if (stepIndex + 1 < prompts.length) {
      state.stepIndex = stepIndex + 1;
      const kb = buildQuestionKeyboard({
        mapKey,
        bindingKey,
        session,
        requestId: question.id,
        prompts,
        stepIndex: state.stepIndex,
        selected: state.selected,
      });
      await safeEditHtml(api, chatId, messageId, formatQuestionMessage(question, state.stepIndex), { reply_markup: kb }).catch(() => {});
      return false;
    }
    controller.answerQuestion(session.project, session.contextId, session.id, question.id, state.answers);
    postedQuestions.delete(mapKey);
    await api.editMessageReplyMarkup(chatId, messageId, { reply_markup: undefined }).catch(() => {});
    return true;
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
        if (posted.bindingKey) {
          const pendingText = awaitingQuestionText.get(posted.bindingKey);
          if (pendingText && pendingText.sessionId === session.id && pendingText.requestId === reqId) {
            awaitingQuestionText.delete(posted.bindingKey);
          }
        }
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
        const prompts = normalizeQuestionPrompts(question);
        if (!prompts.length) continue;
        const selected = new Set();
        const kb = buildQuestionKeyboard({
          mapKey,
          bindingKey: binding.key,
          session,
          requestId: question.id,
          prompts,
          stepIndex: 0,
          selected,
        });
        const sent = await safeSendHtml(api, chatId, threadId, formatQuestionMessage(question, 0), { reply_markup: kb });
        postedQuestions.set(mapKey, {
          chatId,
          threadId,
          messageId: sent.message_id,
          bindingKey: binding.key,
          session,
          prompts,
          stepIndex: 0,
          selected,
          answers: prompts.map(() => []),
          question,
        });
      }
    }
  }

  async function processSessionControllerEvent(event) {
    if (!bot) return;
    const api = bot.api;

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
        let dirtyAutoApproval = false;
        const flushAutoApprovals = async () => {
          if (!dirtyAutoApproval) return;
          dirtyAutoApproval = false;
          for (const binding of bindings) {
            const { chatId, threadId } = parseBindingKey(binding.key);
            await flushAutoApprovalMessage(api, binding.key, event.id, chatId, threadId);
          }
        };

        for (const entry of newEntries) {
          if (entry.kind === 'user') {
            await flushAutoApprovals();
            for (const binding of bindings) {
              clearAutoApprovalFor(binding.key, event.id);
            }
          } else if (entry.kind === 'assistant' && entry.text) {
            await flushAutoApprovals();
            const indicator = formatSessionIndicator(session, controller.drivers);
            for (const binding of bindings) {
              const { chatId, threadId } = parseBindingKey(binding.key);
              clearAutoApprovalFor(binding.key, event.id);
              const stream = clearStreamFor(binding.key, event.id);
              if (stream?.messageId) {
                try { await api.deleteMessage(chatId, stream.messageId); } catch {}
              }
              const projectDir = session?.project || binding.project || controller.getProject?.();
              await sendFormattedMarkdown(api, chatId, threadId, entry.text, { footerHtml: indicator, projectDir });
              await deliverReferencedImages(api, { chatId, threadId, sessionId: event.id, text: entry.text, projectDir });
            }
          } else if (entry.kind === 'error' && entry.text) {
            await flushAutoApprovals();
            for (const binding of bindings) {
              const { chatId, threadId } = parseBindingKey(binding.key);
              clearAutoApprovalFor(binding.key, event.id);
              clearStreamFor(binding.key, event.id);
              await safeSendHtml(api, chatId, threadId, `⚠️ <b>Erro:</b> ${escapeHtml(entry.text)}`);
            }
          } else if (entry.kind === 'notice' && entry.text) {
            const autoApproval = parseAutoApprovalNotice(entry.text);
            if (autoApproval) {
              for (const binding of bindings) {
                recordAutoApproval(binding.key, event.id, autoApproval);
              }
              dirtyAutoApproval = true;
            } else {
              await flushAutoApprovals();
              for (const binding of bindings) {
                const { chatId, threadId } = parseBindingKey(binding.key);
                await safeSendHtml(api, chatId, threadId, `ℹ️ ${escapeHtml(entry.text)}`);
              }
            }
          }
        }
        await flushAutoApprovals();
      }
      activity.handleState({ sessionId: event.id, running: Boolean(session.state?.running), history });
      await syncTopicName(api, session, bindings);
      return;
    }

    if (event.type === 'session-provider' && event.id && event.provider) {
      const bindings = await configStore.findBindingsBySession(event.id);
      const session = controller.getSessionInfo(event.id);
      const updatedSession = session
        ? { ...session, driver: event.provider.driver, name: event.provider.name || event.provider.driver }
        : { driver: event.provider.driver, name: event.provider.name || event.provider.driver };
      const indicator = formatSessionIndicator(updatedSession, controller.drivers);
      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        await safeSendHtml(
          api,
          chatId,
          threadId,
          `🔄 Provedor alterado para <b>${escapeHtml(event.provider.name || event.provider.driver)}</b>.\n${indicator}`,
        );
      }
      if (session) {
        await syncTopicName(api, updatedSession, bindings);
      }
      return;
    }

    if (event.type === 'session-error' && event.id && event.text) {
      await activity.finishSession(event.id, 'error');
      const bindings = await configStore.findBindingsBySession(event.id);
      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        await safeSendHtml(api, chatId, threadId, `⚠️ ${escapeHtml(event.text)}`);
      }
      return;
    }

    if (event.type === 'exit' && event.id) {
      await activity.finishSession(event.id, 'cancelled');
      const bindings = await configStore.findBindingsBySession(event.id);
      const stopInitiatorKey = telegramStoppingSessions.get(event.id);
      const deletingFromTelegram = telegramDeletingSessions.has(event.id);
      clearAutoApprovalForSession(event.id);
      await clearPendingInteractionsForSession(api, event.id);
      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        clearStreamFor(binding.key, event.id);
        if (deletingFromTelegram || stopInitiatorKey === binding.key) continue;
        await safeSendHtml(api, chatId, threadId, `⏹️ Sessão encerrada (código ${escapeHtml(event.exitCode ?? 0)}).`);
      }
      return;
    }

    if (event.type === 'session-deleted' && event.id) {
      await activity.finishSession(event.id, 'cancelled');
      clearAutoApprovalForSession(event.id);
      await clearPendingInteractionsForSession(api, event.id);
      if (telegramDeletingSessions.has(event.id)) return;
      const bindings = await configStore.findBindingsBySession(event.id);
      for (const binding of bindings) {
        const { chatId, threadId } = parseBindingKey(binding.key);
        clearStreamFor(binding.key, event.id);
        await safeSendHtml(api, chatId, threadId, `🗑️ Sessão <code>${escapeHtml(event.id.slice(0, 8))}</code> excluída no desktop.`);
      }
      await configStore.deleteBindingsBySession(event.id);
      deliveredCounts.delete(event.id);
    }
  }

  function buildPlanReviewKeyboard({ project, contextId, sessionId, review, bindingKey: key, mapKey }) {
    const kb = new InlineKeyboard();
    const reviewId = review.id;
    const changes = review.openspecChanges ?? [];
    if (changes.length > 1) {
      for (const change of changes) {
        const label = changes.some(other => other !== change && other.changeName === change.changeName) ? change.relativePath : change.changeName;
        kb.text(`✅ Aprovar e começar por ${label}`, registerCallback({
          action: 'plan-review-approve', project, contextId, sessionId, reviewId, bindingKey: key, mapKey, firstOpenSpec: change.relativePath,
        })).row();
      }
    } else {
      kb.text('✅ Aprovar e executar', registerCallback({
        action: 'plan-review-approve', project, contextId, sessionId, reviewId, bindingKey: key, mapKey,
      }));
    }
    kb.text('✏️ Solicitar ajustes', registerCallback({
        action: 'plan-review-revise', project, contextId, sessionId, reviewId, bindingKey: key, mapKey,
      }))
      .row()
      .text('❌ Cancelar revisão', registerCallback({
        action: 'plan-review-cancel', project, contextId, sessionId, reviewId, bindingKey: key, mapKey,
      }));
    return kb;
  }

  async function syncPlanReviewToBinding(api, binding, { project, contextId, sessionId, review }) {
    if (!review) return;
    const { chatId, threadId } = parseBindingKey(binding.key);
    const mapKey = `${binding.key}|${sessionId}|${review.id}`;
    const existing = postedPlanReviews.get(mapKey);
    const html = formatPlanReviewMessage(review);

    if (review.status === 'pending') {
      const kb = buildPlanReviewKeyboard({ project, contextId, sessionId, review, bindingKey: binding.key, mapKey });
      if (existing) {
        await safeEditHtml(api, existing.chatId, existing.messageId, html, { reply_markup: kb }).catch(() => {});
        existing.status = review.status;
      } else {
        const sent = await safeSendHtml(api, chatId, threadId, html, { reply_markup: kb });
        if (sent?.message_id) {
          postedPlanReviews.set(mapKey, { chatId, threadId, messageId: sent.message_id, bindingKey: binding.key, status: review.status });
        }
      }
      return;
    }

    const pendingFeedback = awaitingReviewFeedback.get(binding.key);
    if (pendingFeedback && pendingFeedback.reviewId === review.id) {
      awaitingReviewFeedback.delete(binding.key);
    }
    if (existing) {
      await safeEditHtml(api, existing.chatId, existing.messageId, html, { reply_markup: undefined }).catch(() => {});
      postedPlanReviews.delete(mapKey);
    }
  }

  async function handleControllerEvent(event) {
    if (!bot) return;
    const api = bot.api;

    if (event.type === 'cron-event' && event.parentId && event.cronEvent) {
      await enqueueSessionEvent(event.parentId, async () => {
        const bindings = await configStore.findBindingsBySession(event.parentId);
        if (!bindings.length) return;
        const { type, job, run, reason } = event.cronEvent;
        let notice = '';
        if (type === 'started') {
          notice = `⏰ <b>Cron iniciada:</b> ${escapeHtml(job.name)} (<code>${escapeHtml(job.scheduleLabel)}</code>)`;
        } else if (type === 'failed') {
          const detail = (run?.error || run?.summary || 'erro na execução').slice(0, 300);
          notice = `❌ <b>Cron falhou:</b> ${escapeHtml(job.name)} — ${escapeHtml(detail)}`;
        } else if (type === 'canceled' && reason !== 'Chat encerrado.' && reason !== 'Chat excluído.') {
          notice = `🛑 <b>Cron cancelada:</b> ${escapeHtml(job.name)}`;
        }
        if (!notice) return;
        for (const binding of bindings) {
          const { chatId, threadId } = parseBindingKey(binding.key);
          await safeSendHtml(api, chatId, threadId, notice);
        }
      });
      return;
    }

    if (event.type === 'plan-review-updated' && event.id) {
      await enqueueSessionEvent(event.id, async () => {
        const bindings = await configStore.findBindingsBySession(event.id);
        if (!bindings.length) return;
        for (const binding of bindings) {
          await syncPlanReviewToBinding(api, binding, {
            project: event.project || binding.project,
            contextId: event.contextId || binding.contextId || 'geral',
            sessionId: event.id,
            review: event.planReview,
          });
        }
      });
      return;
    }

    if (event.type === 'session-opened' && event.session) {
      if (telegramLaunchDepth > 0) return;
      await syncDesktopSessionToForum(api, event.session, { resumed: Boolean(event.resumed) });
      return;
    }

    if (event.type === 'conversation-preview' && event.id) {
      activity.handlePreview({ sessionId: event.id, tools: event.preview?.tools });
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
            await flushStreamMessage(api, streamKey, chatId, threadId, event.id);
          } else {
            entry.timer = setTimeout(() => {
              void flushStreamMessage(api, streamKey, chatId, threadId, event.id);
            }, streamThrottleMs);
          }
        }
      }
      return;
    }

    if (event.id && ['conversation-changed', 'session-provider', 'session-error', 'exit', 'session-deleted'].includes(event.type)) {
      return enqueueSessionEvent(event.id, () => processSessionControllerEvent(event));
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
        '/new [provedor] [tarefa] — abrir novo chat (escolhendo provedor, modelo e esforço)',
        '/resume [fresh] — retomar sessão vinculada',
        '/interrupt — interromper turno em execução',
        '/force &lt;mensagem&gt; — interromper execução atual e enviar mensagem imediatamente',
        '/stop — encerrar sessão',
        '/delete — excluir sessão',
        '',
        '<b>Configuração do Chat</b>',
        '/provider — trocar provedor (Claude, Codex, Antigravity)',
        '/model [modelo] [esforço] — trocar modelo e esforço',
        '/effort [nível] — trocar nível de esforço do modelo atual',
        '/autonomous [on|off] — alternar modo autônomo',
        '/caveman [off|lite|full|ultra] — alterar compressão de saída (padrão: ultra)',
        '/skills — selecionar skills para a próxima mensagem',
        '/workflow — executar ou controlar workflow',
        '/crons — listar e gerenciar crons da sessão atual',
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
        drivers: controller.drivers,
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
          console.warn('Telegram /newcontext createForumTopic:', safeErrorMessage(err));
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

    function buildNewSessionProviderView({ key, project, contextId, initialPrompt = '', harnesses = [], sourceForumChatId = undefined }) {
      const hasAnyAvailable = harnesses.some(h => h.path);
      if (!hasAnyAvailable) {
        throw new Error('Nenhum provedor (Claude, Codex ou Antigravity) está disponível nesta máquina.');
      }
      const kb = new InlineKeyboard();
      for (const h of harnesses) {
        const statusLabel = h.path ? '' : ' (indisponível)';
        kb.text(`${h.name}${statusLabel}`.slice(0, 56), registerCallback({
          action: 'new-pick-provider',
          key,
          project,
          contextId,
          driver: h.id,
          available: Boolean(h.path),
          initialPrompt,
          sourceForumChatId,
        })).row();
      }
      kb.text('Cancelar', registerCallback({ action: 'noop' }));
      const lines = ['✨ <b>Nova sessão — 1/3 Provedor</b>'];
      if (initialPrompt) {
        lines.push(`Tarefa: <i>${escapeHtml(initialPrompt.slice(0, 120))}</i>`);
      }
      lines.push('', 'Escolha qual provedor deseja rodar:');
      return { html: lines.join('\n'), reply_markup: kb };
    }

    function buildNewSessionEffortView({
      key,
      project,
      contextId,
      driver,
      modelId,
      modelLabel,
      efforts,
      defaultEffort,
      initialPrompt = '',
      backTarget = 'model',
      catalogUnavailable = false,
      sourceForumChatId = undefined,
    }) {
      const providerName = controller.drivers?.[driver]?.displayName || driver;
      const targetModel = modelId === 'default' ? undefined : modelId;
      const kb = new InlineKeyboard();
      const defaultSuffix = defaultEffort ? ` (${formatEffortLabel(defaultEffort)})` : '';
      kb.text(`Padrão${defaultSuffix}`.slice(0, 56), registerCallback({
        action: 'new-pick-effort',
        key,
        project,
        contextId,
        driver,
        model: targetModel,
        effort: undefined,
        initialPrompt,
        sourceForumChatId,
      })).row();

      for (let i = 0; i < efforts.length; i += 2) {
        for (const level of efforts.slice(i, i + 2)) {
          kb.text(formatEffortLabel(level).slice(0, 28), registerCallback({
            action: 'new-pick-effort',
            key,
            project,
            contextId,
            driver,
            model: targetModel,
            effort: level,
            initialPrompt,
            sourceForumChatId,
          }));
        }
        kb.row();
      }

      if (backTarget === 'model') {
        kb.text('⬅️ Voltar aos modelos', registerCallback({
          action: 'new-pick-provider',
          key,
          project,
          contextId,
          driver,
          available: true,
          initialPrompt,
          sourceForumChatId,
        }));
      } else if (backTarget === 'provider') {
        kb.text('⬅️ Voltar aos provedores', registerCallback({
          action: 'new-back-provider',
          key,
          project,
          contextId,
          initialPrompt,
          sourceForumChatId,
        }));
      }
      kb.text('Cancelar', registerCallback({ action: 'noop' }));

      const lines = [
        '✨ <b>Nova sessão — 3/3 Esforço</b>',
        `🤖 Provedor: <b>${escapeHtml(providerName)}</b>`,
        `🧠 Modelo: <code>${escapeHtml(modelLabel || modelId || 'padrão')}</code>`,
      ];
      if (initialPrompt) {
        lines.push(`Tarefa: <i>${escapeHtml(initialPrompt.slice(0, 120))}</i>`);
      }
      if (catalogUnavailable) {
        lines.push('', '<i>Catálogo de modelos indisponível no momento. Escolha o nível de esforço:</i>');
      } else {
        lines.push('', 'Escolha o nível de esforço desejado:');
      }
      return { html: lines.join('\n'), reply_markup: kb };
    }

    function buildNewSessionModelView({
      key,
      project,
      contextId,
      driver,
      initialPrompt = '',
      models = [],
      showBackToProvider = true,
      sourceForumChatId = undefined,
    }) {
      const providerName = controller.drivers?.[driver]?.displayName || driver;
      if (!models.length) {
        const fallbackEfforts = resolveModelEfforts(undefined, driver);
        if (!fallbackEfforts.length) {
          return { launchImmediately: true, model: undefined, effort: undefined };
        }
        return buildNewSessionEffortView({
          key,
          project,
          contextId,
          driver,
          modelId: undefined,
          modelLabel: 'padrão',
          efforts: fallbackEfforts,
          defaultEffort: undefined,
          initialPrompt,
          backTarget: showBackToProvider ? 'provider' : null,
          catalogUnavailable: true,
          sourceForumChatId,
        });
      }

      const kb = new InlineKeyboard();
      for (const item of models.slice(0, 15)) {
        kb.text(`${item.label || item.id}`.slice(0, 56), registerCallback({
          action: 'new-pick-model',
          key,
          project,
          contextId,
          driver,
          model: item.id,
          modelLabel: item.label || item.id,
          efforts: Array.isArray(item.efforts) ? item.efforts : undefined,
          defaultEffort: item.defaultEffort,
          initialPrompt,
          sourceForumChatId,
        })).row();
      }
      if (showBackToProvider) {
        kb.text('⬅️ Voltar aos provedores', registerCallback({
          action: 'new-back-provider',
          key,
          project,
          contextId,
          initialPrompt,
          sourceForumChatId,
        }));
      }
      kb.text('Cancelar', registerCallback({ action: 'noop' }));

      const lines = [
        '✨ <b>Nova sessão — 2/3 Modelo</b>',
        `🤖 Provedor: <b>${escapeHtml(providerName)}</b>`,
      ];
      if (initialPrompt) {
        lines.push(`Tarefa: <i>${escapeHtml(initialPrompt.slice(0, 120))}</i>`);
      }
      lines.push('', 'Escolha qual modelo deseja rodar:');
      return { html: lines.join('\n'), reply_markup: kb };
    }

    async function createAndStartNewSession({
      api,
      chat,
      chatId,
      threadId,
      key,
      project,
      contextId,
      driver,
      model = undefined,
      effort = undefined,
      initialPrompt = '',
      sourceForumChatId = undefined,
      editCtx = null,
    }) {
      const snap = await controller.snapshot();
      const availableDriver = snap.harnesses.find(h => h.id === driver && h.path)?.id;
      if (!availableDriver) {
        throw new Error('O provedor selecionado não está disponível nesta máquina.');
      }

      const resolvedForumChatId = await resolveForumChatId(chat);
      const cfg = await configStore.getPublicConfig();
      const forumChatId = resolvedForumChatId ?? (cfg.autoTopics !== false && Number.isInteger(sourceForumChatId) ? sourceForumChatId : null);
      let topicError = '';
      if (forumChatId) {
        const contextName = await resolveContextName(project, contextId);
        const driverName = controller.drivers?.[availableDriver]?.displayName || availableDriver;
        const topicName = formatTopicName({
          driverName,
          title: initialPrompt,
          contextName,
          project,
        });
        let topic = null;
        try {
          topic = await createTopicBinding(api, forumChatId, {
            project,
            contextId,
            sessionId: null,
            topicName,
          });
          lastForumSyncError = '';
        } catch (topicErr) {
          topicError = formatTopicCreationError(topicErr);
          console.warn('Telegram /new createForumTopic:', safeErrorMessage(topicErr));
        }
        if (topic) {
          const created = await ensureActiveSession(topic.key, {
            autoCreate: true,
            driverOverride: availableDriver,
            model,
            effort,
            initialPrompt,
          });
          const indicator = formatSessionIndicator(created.session, controller.drivers);
          await safeSendHtml(
            api,
            topic.chatId,
            topic.threadId,
            `✨ Nova sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code> iniciada com <b>${escapeHtml(created.session.name)}</b>.\n${indicator}`,
          );
          const summaryHtml = `✨ Tópico <b>${escapeHtml(topic.topicName)}</b> criado com a sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code>.\n${indicator}`;
          if (editCtx) {
            await editCtx.editMessageText(summaryHtml, { parse_mode: 'HTML' }).catch(() => {});
          } else if (chatId !== topic.chatId || threadId !== topic.threadId) {
            await safeSendHtml(api, chatId, threadId, summaryHtml);
          }
          return created;
        }
      }

      // Clear current session binding so ensureActiveSession creates a fresh one
      await configStore.setBinding(key, { project, contextId, sessionId: null });
      const created = await ensureActiveSession(key, {
        autoCreate: true,
        driverOverride: availableDriver,
        model,
        effort,
        initialPrompt,
      });
      const indicator = formatSessionIndicator(created.session, controller.drivers);
      const fallbackWarning = topicError
        ? `\n\n⚠️ Não foi possível criar o tópico automaticamente: ${escapeHtml(topicError)}`
        : '';
      const messageHtml = `✨ Nova sessão <code>${escapeHtml(created.sessionId.slice(0, 8))}</code> iniciada com <b>${escapeHtml(created.session.name)}</b>.\n${indicator}${fallbackWarning}`;
      if (editCtx) {
        await editCtx.editMessageText(messageHtml, { parse_mode: 'HTML' }).catch(() => {});
      } else {
        await safeSendHtml(api, chatId, threadId, messageHtml);
      }
      return created;
    }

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
        const snap = await controller.snapshot();
        const sourceForumChatId = ctx.chat?.type === 'supergroup' && ctx.chat?.is_forum ? ctx.chat.id : undefined;

        if (driverOverride) {
          const harness = snap.harnesses.find(h => h.id === driverOverride && h.path);
          if (!harness) {
            throw new Error('O provedor selecionado não está disponível nesta máquina.');
          }
          const models = await controller.harnessModels(resolved.project, driverOverride).catch(() => []);
          const view = buildNewSessionModelView({
            key,
            project: resolved.project,
            contextId: resolved.contextId,
            driver: driverOverride,
            initialPrompt,
            models,
            showBackToProvider: true,
            sourceForumChatId,
          });
          if (view.launchImmediately) {
            await createAndStartNewSession({
              api: ctx.api,
              chat: ctx.chat,
              chatId: ctx.chat.id,
              threadId,
              key,
              project: resolved.project,
              contextId: resolved.contextId,
              driver: driverOverride,
              model: view.model,
              effort: view.effort,
              initialPrompt,
              sourceForumChatId,
            });
            return;
          }
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, view.html, { reply_markup: view.reply_markup });
          return;
        }

        const view = buildNewSessionProviderView({
          key,
          project: resolved.project,
          contextId: resolved.contextId,
          initialPrompt,
          harnesses: snap.harnesses,
          sourceForumChatId,
        });
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, view.html, { reply_markup: view.reply_markup });
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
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
        const indicator = info ? `\n${formatSessionIndicator(info, controller.drivers)}` : '';
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `▶️ Sessão <code>${escapeHtml(resumed.id.slice(0, 8))}</code> retomada (${fresh ? 'nova conversa com memória' : 'continuação'}).${indicator}`);
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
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
        await activity.finishSession(resolved.sessionId, 'cancelled');
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, '⏸️ Interrupção solicitada.');
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
      }
    });

    instance.command('force', async ctx => {
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      const key = bindingKey(ctx.chat.id, threadId);
      const text = (
        ctx.match
        || ctx.message?.reply_to_message?.text
        || ctx.message?.reply_to_message?.caption
        || ''
      ).trim();
      if (!text) {
        await safeSendHtml(
          ctx.api,
          ctx.chat.id,
          threadId,
          '⚠️ Informe a mensagem após <code>/force</code> (ou responda a uma mensagem com <code>/force</code>).',
        );
        return;
      }
      const refs = messageRefs(ctx);
      const acknowledged = acknowledgeMessage(ctx, refs);
      try {
        const { sessionId, session } = await ensureActiveSession(key, { autoCreate: true });
        const wasRunning = Boolean(controller.getSessionInfo(sessionId)?.state?.running);
        const skills = pendingSkills.get(key) || [];
        const workflow = pendingWorkflows.get(key);
        await controller.sendPrompt(sessionId, text, [], workflow?.id, skills, { force: true });
        pendingSkills.delete(key);
        pendingWorkflows.delete(key);
        trackTurn(ctx, refs, sessionId);
        if (wasRunning) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, '⚡ Execução interrompida — enviando mensagem agora.');
        }
        if (threadId && session && !session.title) {
          const bindings = await configStore.findBindingsBySession(sessionId);
          await syncTopicName(ctx.api, session, bindings, text);
        }
      } catch (error) {
        await activity.settleMessage({ api: ctx.api, chatId: refs.chatId, messageId: refs.messageId });
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
      } finally {
        await acknowledged;
      }
    });

    instance.command('stop', async ctx => {
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.sessionId) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão vinculada.');
        return;
      }
      const sessionId = resolved.sessionId;
      telegramStoppingSessions.set(sessionId, key);
      try {
        if (typeof controller.closeSession === 'function') {
          await controller.closeSession(sessionId, {
            project: resolved.project,
            contextId: resolved.contextId,
            source: 'telegram',
          });
        } else {
          await controller.stop(sessionId);
        }
        clearAutoApprovalForSession(sessionId);
        clearStreamFor(key, sessionId);
        await clearPendingInteractionsForSession(ctx.api, sessionId);
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, '⏹️ Sessão encerrada.');
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
      } finally {
        await (sessionEventQueues.get(sessionId) || Promise.resolve()).catch(() => {});
        if (telegramStoppingSessions.get(sessionId) === key) {
          telegramStoppingSessions.delete(sessionId);
        }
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
          ? `🔄 <b>Trocar provedor da sessão</b>\n${formatSessionIndicator(session, controller.drivers)}`
          : '🔄 <b>Definir provedor padrão para novas sessões:</b>',
        { reply_markup: kb },
      );
    });

    function isSameActiveModel(session, candidateModelId, isDefault = false) {
      const configured = session?.state?.configuration?.model;
      const effective = session?.state?.effective?.model;
      if (configured) return candidateModelId === configured;
      if (effective && candidateModelId === effective) return true;
      if (candidateModelId === 'default' || isDefault) return true;
      return false;
    }

    function buildEffortSelectionView({
      project,
      contextId,
      sessionId,
      session,
      modelId,
      modelLabel,
      efforts,
      defaultEffort,
      isDefault = false,
      onlyEffort = false,
      showBack = true,
    }) {
      const indicator = formatSessionIndicator(session, controller.drivers);
      const sameModel = onlyEffort || isSameActiveModel(session, modelId, isDefault);
      const currentConfiguredModel = session?.state?.configuration?.model;
      const currentConfiguredEffort = sameModel ? session?.state?.configuration?.effort : undefined;
      const keepCurrentModel = onlyEffort || sameModel;
      const targetModel = modelId === 'default' ? undefined : modelId;
      const providerName = session?.name || controller.drivers?.[session?.driver]?.displayName || session?.driver || 'Sessão';

      const kb = new InlineKeyboard();
      const defaultMark = sameModel && !currentConfiguredEffort ? '✅ ' : '';
      const defaultSuffix = defaultEffort ? ` (${formatEffortLabel(defaultEffort)})` : '';
      kb.text(`${defaultMark}Padrão${defaultSuffix}`.slice(0, 56), registerCallback({
        action: 'change-model',
        project,
        contextId,
        sessionId,
        model: targetModel,
        keepCurrentModel,
        currentConfiguredModel,
        effort: undefined,
        providerName,
      })).row();

      for (let i = 0; i < efforts.length; i += 2) {
        for (const level of efforts.slice(i, i + 2)) {
          const mark = sameModel && currentConfiguredEffort === level ? '✅ ' : '';
          kb.text(`${mark}${formatEffortLabel(level)}`.slice(0, 28), registerCallback({
            action: 'change-model',
            project,
            contextId,
            sessionId,
            model: targetModel,
            keepCurrentModel,
            currentConfiguredModel,
            effort: level,
            providerName,
          }));
        }
        kb.row();
      }

      if (showBack) {
        kb.text('⬅️ Voltar aos modelos', registerCallback({
          action: 'back-to-models',
          project,
          contextId,
          sessionId,
        }));
      }
      kb.text('Cancelar', registerCallback({ action: 'noop' }));

      const heading = onlyEffort
        ? '⚡ <b>Alterar esforço do modelo atual</b>'
        : `⚡ <b>Esforço para ${escapeHtml(modelLabel || modelId)}</b>`;
      const html = `${heading}\n${indicator}\n\nEscolha o nível de esforço desejado:`;
      return { html, reply_markup: kb };
    }

    function buildModelListView({ project, contextId, sessionId, session, models }) {
      const indicator = formatSessionIndicator(session, controller.drivers);
      const info = getSessionModelInfo(session, controller.drivers);
      const currentModelItem = models.find(m => m.id === info.configuredModel)
        || models.find(m => m.id === info.rawModel)
        || models.find(m => m.isDefault);
      const currentEfforts = resolveModelEfforts(currentModelItem, session.driver, info.effort);

      if (!models.length) {
        if (!currentEfforts.length) {
          return {
            html: `Nenhum catálogo de modelos retornado para <b>${escapeHtml(info.provider)}</b>.\n${indicator}`,
            reply_markup: undefined,
          };
        }
        const effortView = buildEffortSelectionView({
          project,
          contextId,
          sessionId,
          session,
          modelId: info.configuredModel,
          modelLabel: info.model,
          efforts: currentEfforts,
          defaultEffort: currentModelItem?.defaultEffort,
          onlyEffort: true,
          showBack: false,
        });
        return {
          html: `🧠 <b>Modelo e esforço</b>\n${indicator}\n\n<i>Catálogo de modelos indisponível no momento. Você ainda pode ajustar o esforço:</i>`,
          reply_markup: effortView.reply_markup,
        };
      }

      const kb = new InlineKeyboard();
      for (const item of models.slice(0, 15)) {
        const mark = isSameActiveModel(session, item.id, item.isDefault) ? '✅ ' : '';
        kb.text(`${mark}${item.label || item.id}`.slice(0, 56), registerCallback({
          action: 'select-model',
          project,
          contextId,
          sessionId,
          model: item.id,
          modelLabel: item.label || item.id,
          efforts: Array.isArray(item.efforts) ? item.efforts : undefined,
          defaultEffort: item.defaultEffort,
          isDefault: Boolean(item.isDefault),
        })).row();
      }
      if (currentEfforts.length) {
        kb.text(`⚡ Alterar esforço (${info.effortLabel})`.slice(0, 56), registerCallback({
          action: 'select-effort-only',
          project,
          contextId,
          sessionId,
        })).row();
      }
      kb.text('Cancelar', registerCallback({ action: 'noop' }));

      const html = [
        '🧠 <b>Modelo e esforço</b>',
        indicator,
        '',
        'Selecione um modelo (em seguida escolha o esforço) ou altere apenas o esforço atual:',
      ].join('\n');
      return { html, reply_markup: kb };
    }

    async function applySessionModelAndReply(api, chatId, threadId, { project, contextId, sessionId, options }) {
      await controller.changeSessionModel(project, contextId, sessionId, options);
      const updated = controller.getSessionInfo(sessionId);
      const indicator = updated
        ? formatSessionIndicator(updated, controller.drivers)
        : `🤖 <code>${escapeHtml(options.model || 'padrão')}</code> · Esforço: <b>${escapeHtml(formatEffortLabel(options.effort))}</b>`;
      await safeSendHtml(api, chatId, threadId, `✅ Configuração atualizada!\n${indicator}`);
    }

    instance.command('model', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const rawArgs = (ctx.match || '').trim();
      try {
        const { project, contextId, sessionId, session } = await ensureActiveSession(key, { autoCreate: false });
        if (!session) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão ativa. Use /new ou /sessions primeiro.');
          return;
        }
        const models = await controller.harnessModels(project, session.driver).catch(() => []);
        if (rawArgs) {
          const parts = rawArgs.split(/\s+/);
          const currentConfiguredModel = session.state?.configuration?.model;
          const singleEffort = parseEffortInput(rawArgs);
          if (singleEffort.matched && !models.some(m => m.id === rawArgs)) {
            await applySessionModelAndReply(ctx.api, ctx.chat.id, threadId, {
              project,
              contextId,
              sessionId,
              options: { model: currentConfiguredModel, effort: singleEffort.effort },
            });
            return;
          }
          const modelArg = parts[0];
          const effortArg = parts.slice(1).join(' ');
          const parsedEffort = effortArg ? parseEffortInput(effortArg) : { matched: false };
          if (effortArg && !parsedEffort.matched) {
            await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ Nível de esforço inválido: <code>${escapeHtml(effortArg)}</code>.`);
            return;
          }
          const matchedModel = models.find(m => m.id === modelArg);
          const sameModel = isSameActiveModel(session, modelArg, matchedModel?.isDefault);
          const targetModel = sameModel
            ? currentConfiguredModel
            : (modelArg === 'default' ? undefined : modelArg);
          const targetEffort = effortArg ? parsedEffort.effort : session.state?.configuration?.effort;
          await applySessionModelAndReply(ctx.api, ctx.chat.id, threadId, {
            project,
            contextId,
            sessionId,
            options: { model: targetModel, effort: targetEffort },
          });
          return;
        }
        const view = buildModelListView({ project, contextId, sessionId, session, models });
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, view.html, view.reply_markup ? { reply_markup: view.reply_markup } : {});
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
      }
    });

    instance.command('effort', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const rawArg = (ctx.match || '').trim();
      try {
        const { project, contextId, sessionId, session } = await ensureActiveSession(key, { autoCreate: false });
        if (!session) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão ativa. Use /new ou /sessions primeiro.');
          return;
        }
        const currentConfiguredModel = session.state?.configuration?.model;
        if (rawArg) {
          const parsed = parseEffortInput(rawArg);
          if (!parsed.matched) {
            await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ Nível de esforço inválido: <code>${escapeHtml(rawArg)}</code>. Use /effort sem argumentos para escolher pelas opções.`);
            return;
          }
          await applySessionModelAndReply(ctx.api, ctx.chat.id, threadId, {
            project,
            contextId,
            sessionId,
            options: { model: currentConfiguredModel, effort: parsed.effort },
          });
          return;
        }
        const models = await controller.harnessModels(project, session.driver).catch(() => []);
        const info = getSessionModelInfo(session, controller.drivers);
        const currentModelItem = models.find(m => m.id === info.configuredModel)
          || models.find(m => m.id === info.rawModel)
          || models.find(m => m.isDefault);
        const efforts = resolveModelEfforts(currentModelItem, session.driver, info.effort);
        if (!efforts.length) {
          await safeSendHtml(
            ctx.api,
            ctx.chat.id,
            threadId,
            `ℹ️ O modelo atual (<code>${escapeHtml(info.model)}</code>) não possui níveis de esforço configuráveis.\n${formatSessionIndicator(session, controller.drivers)}`,
          );
          return;
        }
        const view = buildEffortSelectionView({
          project,
          contextId,
          sessionId,
          session,
          modelId: currentConfiguredModel,
          modelLabel: currentModelItem?.label || info.model,
          efforts,
          defaultEffort: currentModelItem?.defaultEffort,
          onlyEffort: true,
          showBack: models.length > 0,
        });
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, view.html, { reply_markup: view.reply_markup });
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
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
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
      }
    });

    instance.command('caveman', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const arg = (ctx.match || '').trim().toLowerCase();
      try {
        const { project, contextId, sessionId, session } = await ensureActiveSession(key, { autoCreate: false });
        if (!session) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão ativa. Use /new ou /sessions primeiro.');
          return;
        }
        const current = session.state?.cavemanMode ?? DEFAULT_CAVEMAN_MODE;
        const next = arg ? parseCavemanMode(arg) : (current === 'off' ? DEFAULT_CAVEMAN_MODE : 'off');
        controller.setCavemanMode(project, contextId, sessionId, next);
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `🦴 Modo Caveman: <b>${escapeHtml(cavemanLabel(next))}</b> (<code>${escapeHtml(next)}</code>).`);
      } catch (error) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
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

    instance.command('review', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      if (!resolved.sessionId || !resolved.project) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão vinculada. Use /sessions ou /new.');
        return;
      }
      const review = await controller.getPlanReview?.(resolved.project, resolved.contextId, resolved.sessionId);
      if (!review) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, '📋 Nenhuma revisão de plano ou OpenSpec ativa nesta sessão.');
        return;
      }
      const html = formatPlanReviewMessage(review);
      if (review.status === 'pending') {
        const mapKey = `${key}|${resolved.sessionId}|${review.id}`;
        const kb = buildPlanReviewKeyboard({
          project: resolved.project,
          contextId: resolved.contextId,
          sessionId: resolved.sessionId,
          review,
          bindingKey: key,
          mapKey,
        });
        const sent = await safeSendHtml(ctx.api, ctx.chat.id, threadId, html, { reply_markup: kb });
        if (sent?.message_id) {
          postedPlanReviews.set(mapKey, { chatId: ctx.chat.id, threadId, messageId: sent.message_id, bindingKey: key, status: review.status });
        }
      } else {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, html);
      }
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
        kb
          .text(`⚡ Forçar #${idx + 1}`, registerCallback({ action: 'force-queued', sessionId: session.id, messageId: item.id }))
          .text(`❌ Remover #${idx + 1}`, registerCallback({ action: 'remove-queued', sessionId: session.id, messageId: item.id }))
          .row();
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

    function buildCronsView(sessionId) {
      const items = typeof controller.listCrons === 'function' ? controller.listCrons(sessionId) : [];
      const activeItems = items.filter(item => item.running || item.status === 'active' || item.status === 'paused');
      const finishedItems = items.filter(item => !item.running && (item.status === 'completed' || item.status === 'canceled'));
      const kb = new InlineKeyboard();
      if (!items.length) {
        kb.text('🔄 Atualizar', registerCallback({ action: 'cron-refresh', sessionId }));
        return {
          html: '⏰ <b>Crons da sessão atual</b>\n\nNenhuma cron vinculada a este chat.\n<i>Peça ao orquestrador no chat para agendar uma cron recorrente ou única.</i>',
          kb,
        };
      }
      const lines = ['⏰ <b>Crons da sessão atual</b>'];
      if (activeItems.length) {
        lines.push('', `<b>Ativas &amp; Rodando (${activeItems.length})</b>`);
        activeItems.forEach((item, idx) => {
          const badge = item.running ? '⏳ Rodando' : item.status === 'paused' ? '⏸️ Pausada' : '🟢 Agendada';
          const nextInfo = item.nextRunAt ? ` · próx: <code>${escapeHtml(item.nextRunAt.slice(11, 19))}Z</code>` : '';
          lines.push(`${idx + 1}. <b>${escapeHtml(item.name)}</b> — ${badge} (<code>${escapeHtml(item.scheduleLabel)}</code> · ${item.runCount}x${nextInfo})`);
          if (item.running) {
            kb.text(`🛑 Cancelar #${idx + 1}`, registerCallback({ action: 'cron-cancel', sessionId, cronId: item.id })).row();
          } else {
            const paused = item.status === 'paused';
            kb
              .text(paused ? `▶️ Retomar #${idx + 1}` : `⏸️ Pausar #${idx + 1}`, registerCallback({ action: 'cron-pause', sessionId, cronId: item.id, paused: !paused }))
              .text(`⚡ Agora #${idx + 1}`, registerCallback({ action: 'cron-run-now', sessionId, cronId: item.id }))
              .text(`🛑 Cancelar #${idx + 1}`, registerCallback({ action: 'cron-cancel', sessionId, cronId: item.id }))
              .row();
          }
        });
      }
      if (finishedItems.length) {
        lines.push('', `<b>Finalizadas (${finishedItems.length})</b>`);
        finishedItems.slice(0, 10).forEach(item => {
          const badge = item.status === 'canceled' ? '🛑 Cancelada' : item.lastStatus === 'failed' ? '❌ Falhou' : '✅ Concluída';
          lines.push(`• <b>${escapeHtml(item.name)}</b> — ${badge} (<code>${escapeHtml(item.scheduleLabel)}</code> · ${item.runCount}x)`);
        });
      }
      kb.text('🔄 Atualizar', registerCallback({ action: 'cron-refresh', sessionId }));
      return { html: lines.join('\n'), kb };
    }

    instance.command('crons', async ctx => {
      const threadId = ctx.message?.message_thread_id;
      const key = bindingKey(ctx.chat.id, threadId);
      const resolved = await resolveBinding(key);
      const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
      if (!session) {
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Nenhuma sessão ativa vinculada.');
        return;
      }
      const { html, kb } = buildCronsView(session.id);
      await safeSendHtml(ctx.api, ctx.chat.id, threadId, html, { reply_markup: kb });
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

          case 'cron-refresh': {
            const { html, kb } = buildCronsView(payload.sessionId);
            await ctx.answerCallbackQuery({ text: 'Lista atualizada.' });
            await ctx.editMessageText(html, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
            break;
          }

          case 'cron-pause': {
            await controller.pauseCron(payload.sessionId, payload.cronId, Boolean(payload.paused));
            const { html, kb } = buildCronsView(payload.sessionId);
            await ctx.answerCallbackQuery({ text: payload.paused ? 'Cron pausada.' : 'Cron retomada.' });
            await ctx.editMessageText(html, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
            break;
          }

          case 'cron-run-now': {
            await controller.runCronNow(payload.sessionId, payload.cronId);
            const { html, kb } = buildCronsView(payload.sessionId);
            await ctx.answerCallbackQuery({ text: 'Execução iniciada.' });
            await ctx.editMessageText(html, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
            break;
          }

          case 'cron-cancel': {
            await controller.cancelCron(payload.sessionId, payload.cronId);
            const { html, kb } = buildCronsView(payload.sessionId);
            await ctx.answerCallbackQuery({ text: 'Cron cancelada.' });
            await ctx.editMessageText(html, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {});
            break;
          }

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
            const indicator = info ? `\n${formatSessionIndicator(info, controller.drivers)}` : '';
            await ctx.answerCallbackQuery({ text: 'Sessão vinculada!' });
            await ctx.editMessageText(`✅ Sessão <code>${escapeHtml(payload.sessionId.slice(0, 8))}</code> vinculada a este chat.${indicator}`, { parse_mode: 'HTML' }).catch(() => {});
            break;
          }

          case 'new-session': {
            const snap = await controller.snapshot();
            const msgChat = ctx.callbackQuery?.message?.chat;
            const sourceForumChatId = msgChat?.type === 'supergroup' && msgChat?.is_forum ? msgChat.id : undefined;
            const view = buildNewSessionProviderView({
              key: payload.key,
              project: payload.project,
              contextId: payload.contextId,
              initialPrompt: '',
              harnesses: snap.harnesses,
              sourceForumChatId,
            });
            await ctx.answerCallbackQuery({ text: 'Escolha o provedor.' });
            await ctx.editMessageText(view.html, { parse_mode: 'HTML', reply_markup: view.reply_markup }).catch(() => {});
            break;
          }

          case 'new-back-provider': {
            const snap = await controller.snapshot();
            const view = buildNewSessionProviderView({
              key: payload.key,
              project: payload.project,
              contextId: payload.contextId,
              initialPrompt: payload.initialPrompt || '',
              harnesses: snap.harnesses,
              sourceForumChatId: payload.sourceForumChatId,
            });
            await ctx.answerCallbackQuery({ text: 'Escolha o provedor.' });
            await ctx.editMessageText(view.html, { parse_mode: 'HTML', reply_markup: view.reply_markup }).catch(() => {});
            break;
          }

          case 'new-pick-provider': {
            if (!payload.available) {
              await ctx.answerCallbackQuery({ text: 'Este provedor não está disponível nesta máquina.', show_alert: true });
              break;
            }
            await ctx.answerCallbackQuery({ text: 'Carregando modelos...' }).catch(() => {});
            const models = await controller.harnessModels(payload.project, payload.driver).catch(() => []);
            const view = buildNewSessionModelView({
              key: payload.key,
              project: payload.project,
              contextId: payload.contextId,
              driver: payload.driver,
              initialPrompt: payload.initialPrompt || '',
              models,
              showBackToProvider: true,
              sourceForumChatId: payload.sourceForumChatId,
            });
            if (view.launchImmediately) {
              const msg = ctx.callbackQuery?.message;
              await createAndStartNewSession({
                api: ctx.api,
                chat: msg?.chat,
                chatId: msg?.chat?.id,
                threadId: normalizeThreadId(msg?.message_thread_id),
                key: payload.key,
                project: payload.project,
                contextId: payload.contextId,
                driver: payload.driver,
                model: view.model,
                effort: view.effort,
                initialPrompt: payload.initialPrompt || '',
                sourceForumChatId: payload.sourceForumChatId,
                editCtx: ctx,
              });
              break;
            }
            await ctx.editMessageText(view.html, { parse_mode: 'HTML', reply_markup: view.reply_markup }).catch(() => {});
            break;
          }

          case 'new-pick-model': {
            const efforts = resolveModelEfforts({ efforts: payload.efforts }, payload.driver);
            const targetModel = payload.model === 'default' ? undefined : payload.model;
            if (!efforts.length) {
              await ctx.answerCallbackQuery({ text: 'Iniciando sessão...' }).catch(() => {});
              const msg = ctx.callbackQuery?.message;
              await createAndStartNewSession({
                api: ctx.api,
                chat: msg?.chat,
                chatId: msg?.chat?.id,
                threadId: normalizeThreadId(msg?.message_thread_id),
                key: payload.key,
                project: payload.project,
                contextId: payload.contextId,
                driver: payload.driver,
                model: targetModel,
                effort: undefined,
                initialPrompt: payload.initialPrompt || '',
                sourceForumChatId: payload.sourceForumChatId,
                editCtx: ctx,
              });
              break;
            }
            const view = buildNewSessionEffortView({
              key: payload.key,
              project: payload.project,
              contextId: payload.contextId,
              driver: payload.driver,
              modelId: payload.model,
              modelLabel: payload.modelLabel,
              efforts,
              defaultEffort: payload.defaultEffort,
              initialPrompt: payload.initialPrompt || '',
              backTarget: 'model',
              sourceForumChatId: payload.sourceForumChatId,
            });
            await ctx.answerCallbackQuery({ text: 'Escolha o nível de esforço.' });
            await ctx.editMessageText(view.html, { parse_mode: 'HTML', reply_markup: view.reply_markup }).catch(() => {});
            break;
          }

          case 'new-pick-effort': {
            await ctx.answerCallbackQuery({ text: 'Iniciando sessão...' }).catch(() => {});
            const msg = ctx.callbackQuery?.message;
            await createAndStartNewSession({
              api: ctx.api,
              chat: msg?.chat,
              chatId: msg?.chat?.id,
              threadId: normalizeThreadId(msg?.message_thread_id),
              key: payload.key,
              project: payload.project,
              contextId: payload.contextId,
              driver: payload.driver,
              model: payload.model,
              effort: payload.effort,
              initialPrompt: payload.initialPrompt || '',
              sourceForumChatId: payload.sourceForumChatId,
              editCtx: ctx,
            });
            break;
          }

          case 'delete-confirm':
            telegramDeletingSessions.add(payload.sessionId);
            try {
              await controller.deleteAgent(payload.project, payload.contextId, payload.sessionId);
              await configStore.deleteBindingsBySession(payload.sessionId);
              deliveredCounts.delete(payload.sessionId);
              clearAutoApprovalForSession(payload.sessionId);
              clearStreamFor(payload.key, payload.sessionId);
              await clearPendingInteractionsForSession(ctx.api, payload.sessionId);
              await ctx.answerCallbackQuery({ text: 'Sessão excluída.' });
              await ctx.editMessageText(`🗑️ Sessão <code>${escapeHtml(payload.sessionId.slice(0, 8))}</code> excluída.`, { parse_mode: 'HTML' }).catch(() => {});
            } finally {
              await (sessionEventQueues.get(payload.sessionId) || Promise.resolve()).catch(() => {});
              telegramDeletingSessions.delete(payload.sessionId);
            }
            break;

          case 'change-provider': {
            const resolved = await resolveBinding(payload.key);
            const session = resolved.sessionId ? controller.getSessionInfo(resolved.sessionId) : null;
            const providerDisplay = controller.drivers?.[payload.provider]?.displayName || payload.provider;
            if (session && session.integrated && !session.exited) {
              await ctx.answerCallbackQuery({ text: 'Transferindo sessão...' }).catch(() => {});
              try {
                await controller.changeSessionProvider(resolved.project, resolved.contextId, resolved.sessionId, payload.provider);
                const updated = controller.getSessionInfo(resolved.sessionId);
                const indicator = updated ? `\n${formatSessionIndicator(updated, controller.drivers)}` : '';
                await ctx.editMessageText(`✅ Provedor alterado para <b>${escapeHtml(providerDisplay)}</b>.${indicator}`, { parse_mode: 'HTML' }).catch(() => {});
              } catch (err) {
                await ctx.editMessageText(`⚠️ ${escapeHtml(err?.message || 'Erro ao alterar provedor.')}`, { parse_mode: 'HTML' }).catch(() => {});
              }
            } else {
              await configStore.updateConfig({ defaultDriver: payload.provider });
              await ctx.answerCallbackQuery({ text: 'Provedor padrão atualizado!' });
              await ctx.editMessageText(`✅ Provedor padrão definido para <b>${escapeHtml(providerDisplay)}</b>.`, { parse_mode: 'HTML' }).catch(() => {});
            }
            break;
          }

          case 'select-model': {
            const session = controller.getSessionInfo(payload.sessionId);
            if (!session || session.exited) {
              await ctx.answerCallbackQuery({ text: 'Sessão não está mais ativa.', show_alert: true });
              break;
            }
            const efforts = resolveModelEfforts(
              { efforts: payload.efforts },
              session.driver,
              session.state?.configuration?.effort,
            );
            if (!efforts.length) {
              await ctx.answerCallbackQuery({ text: 'Atualizando modelo...' }).catch(() => {});
              const sameModel = isSameActiveModel(session, payload.model, payload.isDefault);
              const targetModel = sameModel
                ? session.state?.configuration?.model
                : (payload.model === 'default' ? undefined : payload.model);
              try {
                await controller.changeSessionModel(payload.project, payload.contextId, payload.sessionId, {
                  model: targetModel,
                  effort: undefined,
                });
                const updated = controller.getSessionInfo(payload.sessionId);
                const indicator = formatSessionIndicator(updated || session, controller.drivers);
                await ctx.editMessageText(`✅ Configuração atualizada!\n${indicator}`, { parse_mode: 'HTML' }).catch(() => {});
              } catch (err) {
                await ctx.editMessageText(`⚠️ ${escapeHtml(err?.message || 'Erro ao atualizar modelo.')}`, { parse_mode: 'HTML' }).catch(() => {});
              }
              break;
            }
            const view = buildEffortSelectionView({
              project: payload.project,
              contextId: payload.contextId,
              sessionId: payload.sessionId,
              session,
              modelId: payload.model,
              modelLabel: payload.modelLabel,
              efforts,
              defaultEffort: payload.defaultEffort,
              isDefault: Boolean(payload.isDefault),
              onlyEffort: false,
              showBack: true,
            });
            await ctx.answerCallbackQuery({ text: 'Escolha o nível de esforço.' });
            await ctx.editMessageText(view.html, { parse_mode: 'HTML', reply_markup: view.reply_markup }).catch(() => {});
            break;
          }

          case 'select-effort-only': {
            const session = controller.getSessionInfo(payload.sessionId);
            if (!session || session.exited) {
              await ctx.answerCallbackQuery({ text: 'Sessão não está mais ativa.', show_alert: true });
              break;
            }
            const models = await controller.harnessModels(payload.project, session.driver).catch(() => []);
            const info = getSessionModelInfo(session, controller.drivers);
            const currentModelItem = models.find(m => m.id === info.configuredModel)
              || models.find(m => m.id === info.rawModel)
              || models.find(m => m.isDefault);
            const efforts = resolveModelEfforts(currentModelItem, session.driver, info.effort);
            if (!efforts.length) {
              await ctx.answerCallbackQuery({ text: 'Este modelo não possui níveis de esforço configuráveis.', show_alert: true });
              break;
            }
            const view = buildEffortSelectionView({
              project: payload.project,
              contextId: payload.contextId,
              sessionId: payload.sessionId,
              session,
              modelId: session.state?.configuration?.model,
              modelLabel: currentModelItem?.label || info.model,
              efforts,
              defaultEffort: currentModelItem?.defaultEffort,
              onlyEffort: true,
              showBack: models.length > 0,
            });
            await ctx.answerCallbackQuery({ text: 'Escolha o nível de esforço.' });
            await ctx.editMessageText(view.html, { parse_mode: 'HTML', reply_markup: view.reply_markup }).catch(() => {});
            break;
          }

          case 'back-to-models': {
            const session = controller.getSessionInfo(payload.sessionId);
            if (!session || session.exited) {
              await ctx.answerCallbackQuery({ text: 'Sessão não está mais ativa.', show_alert: true });
              break;
            }
            const models = await controller.harnessModels(payload.project, session.driver).catch(() => []);
            const view = buildModelListView({
              project: payload.project,
              contextId: payload.contextId,
              sessionId: payload.sessionId,
              session,
              models,
            });
            await ctx.answerCallbackQuery({ text: 'Lista de modelos.' });
            await ctx.editMessageText(view.html, { parse_mode: 'HTML', ...(view.reply_markup ? { reply_markup: view.reply_markup } : {}) }).catch(() => {});
            break;
          }

          case 'change-model': {
            await ctx.answerCallbackQuery({ text: 'Atualizando modelo e esforço...' }).catch(() => {});
            const targetOptions = {
              model: payload.keepCurrentModel ? payload.currentConfiguredModel : payload.model,
              effort: payload.effort,
            };
            try {
              await controller.changeSessionModel(payload.project, payload.contextId, payload.sessionId, targetOptions);
              const updated = controller.getSessionInfo(payload.sessionId);
              const indicator = updated
                ? formatSessionIndicator(updated, controller.drivers)
                : `🤖 <b>${escapeHtml(payload.providerName || 'Sessão')}</b> · <code>${escapeHtml(targetOptions.model || 'padrão')}</code> · Esforço: <b>${escapeHtml(formatEffortLabel(targetOptions.effort))}</b>`;
              await ctx.editMessageText(`✅ Configuração atualizada!\n${indicator}`, { parse_mode: 'HTML' }).catch(() => {});
            } catch (err) {
              await ctx.editMessageText(`⚠️ ${escapeHtml(err?.message || 'Erro ao atualizar modelo e esforço.')}`, { parse_mode: 'HTML' }).catch(() => {});
            }
            break;
          }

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

          case 'force-queued':
            controller.forceMessage(payload.sessionId, payload.messageId);
            await ctx.answerCallbackQuery({ text: 'Execução interrompida. Enviando mensagem agora!' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;

          case 'approval':
            controller.decideApproval(payload.project, payload.contextId, payload.sessionId, payload.requestId, payload.allowed, payload.remember);
            await ctx.answerCallbackQuery({ text: payload.allowed ? (payload.remember ? 'Sempre permitido!' : 'Permitido!') : 'Negado.' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;

          case 'question-opt': {
            const state = postedQuestions.get(payload.mapKey);
            if (!state) {
              await ctx.answerCallbackQuery({ text: 'Esta pergunta já foi encerrada.' });
              await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
              break;
            }
            const stepIndex = typeof payload.stepIndex === 'number' ? payload.stepIndex : state.stepIndex;
            const prompt = state.prompts[stepIndex];
            const option = prompt?.options?.[payload.index];
            if (!prompt || !option || stepIndex !== state.stepIndex) {
              await ctx.answerCallbackQuery({ text: 'Opção desatualizada.' });
              break;
            }
            if (prompt.multiple) {
              if (state.selected.has(option.label)) state.selected.delete(option.label);
              else state.selected.add(option.label);
              const kb = buildQuestionKeyboard({
                mapKey: payload.mapKey,
                bindingKey: state.bindingKey,
                session: state.session,
                requestId: state.question.id,
                prompts: state.prompts,
                stepIndex: state.stepIndex,
                selected: state.selected,
              });
              await ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => {});
              await ctx.answerCallbackQuery({ text: `Selecionadas: ${state.selected.size}` });
            } else {
              const finished = await advanceOrFinishQuestion(ctx.api, payload.mapKey, state, [option.label]);
              await ctx.answerCallbackQuery({ text: finished ? 'Resposta enviada!' : `Respondido (${stepIndex + 1}/${state.prompts.length}). Próxima pergunta...` });
            }
            break;
          }

          case 'question-submit': {
            const state = postedQuestions.get(payload.mapKey);
            if (!state) {
              await ctx.answerCallbackQuery({ text: 'Esta pergunta já foi encerrada.' });
              await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
              break;
            }
            const selected = [...state.selected];
            if (!selected.length) {
              await ctx.answerCallbackQuery({ text: 'Selecione ao menos uma opção.', show_alert: true });
              break;
            }
            const finished = await advanceOrFinishQuestion(ctx.api, payload.mapKey, state, selected);
            await ctx.answerCallbackQuery({ text: finished ? 'Resposta enviada!' : 'Seleção salva. Próxima pergunta...' });
            break;
          }

          case 'question-text': {
            const state = postedQuestions.get(payload.mapKey);
            awaitingQuestionText.set(payload.bindingKey, {
              mapKey: payload.mapKey,
              sessionId: payload.sessionId,
              project: payload.project,
              contextId: payload.contextId,
              requestId: payload.requestId,
              stepIndex: state ? state.stepIndex : (payload.stepIndex ?? 0),
            });
            await ctx.answerCallbackQuery({ text: 'Envie sua resposta como mensagem de texto.' });
            break;
          }

          case 'question-cancel': {
            if (payload.bindingKey) {
              const pendingText = awaitingQuestionText.get(payload.bindingKey);
              if (pendingText && pendingText.requestId === payload.requestId) awaitingQuestionText.delete(payload.bindingKey);
            }
            if (payload.mapKey) postedQuestions.delete(payload.mapKey);
            controller.answerQuestion(payload.project, payload.contextId, payload.sessionId, payload.requestId, null);
            await ctx.answerCallbackQuery({ text: 'Pergunta cancelada.' });
            await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
            break;
          }

          case 'plan-review-approve': {
            if (payload.bindingKey) awaitingReviewFeedback.delete(payload.bindingKey);
            await controller.decidePlanReview(payload.project, payload.contextId, payload.sessionId, {
              decision: 'approve',
              decidedBy: 'telegram',
              reviewId: payload.reviewId,
              firstOpenSpec: payload.firstOpenSpec,
            });
            await ctx.answerCallbackQuery({ text: 'Plano aprovado!' });
            break;
          }

          case 'plan-review-revise': {
            if (payload.bindingKey) {
              awaitingReviewFeedback.set(payload.bindingKey, {
                sessionId: payload.sessionId,
                project: payload.project,
                contextId: payload.contextId,
                reviewId: payload.reviewId,
                mapKey: payload.mapKey,
              });
            }
            await ctx.answerCallbackQuery({ text: 'Envie os ajustes desejados em uma mensagem.' });
            await safeSendHtml(
              ctx.api,
              ctx.chat.id,
              ctx.callbackQuery?.message?.message_thread_id,
              '✏️ Envie na próxima mensagem os ajustes que deseja solicitar neste plano/especificação (ou /cancel para desistir).',
            );
            break;
          }

          case 'plan-review-cancel': {
            if (payload.bindingKey) awaitingReviewFeedback.delete(payload.bindingKey);
            await controller.decidePlanReview(payload.project, payload.contextId, payload.sessionId, {
              decision: 'cancel',
              decidedBy: 'telegram',
            });
            await ctx.answerCallbackQuery({ text: 'Revisão cancelada.' });
            break;
          }

          default:
            await ctx.answerCallbackQuery().catch(() => {});
        }
      } catch (error) {
        await ctx.answerCallbackQuery({ text: redactToken(error?.message || 'Erro ao executar ação.').slice(0, 180), show_alert: true }).catch(() => {});
      }
    });

    // Baixa um arquivo do Telegram respeitando o limite de tamanho (a Bot API limita getFile a 20 MB).
    async function downloadTelegramFile(api, fileId, { maxBytes = Infinity, tooLargeMessage = 'Arquivo grande demais para baixar do Telegram.' } = {}) {
      let file;
      try {
        file = await api.getFile(fileId);
      } catch (error) {
        if (isFileTooBigError(error)) throw new Error(tooLargeMessage);
        throw error;
      }
      const token = await configStore.getToken();
      const response = await fetchImpl(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
      if (!response.ok) throw new Error('Falha ao baixar o arquivo do Telegram.');
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) throw new Error(tooLargeMessage);
      const buffer = await readBodyWithLimit(response, maxBytes, () => new Error(tooLargeMessage));
      return { buffer, filePath: file.file_path };
    }

    // Helper to download Telegram file as data URL
    async function downloadTelegramImage(api, fileId, fallbackMime) {
      const { buffer, filePath } = await downloadTelegramFile(api, fileId);
      return `data:${guessImageMime(filePath, fallbackMime)};base64,${buffer.toString('base64')}`;
    }

    function messageRefs(ctx) {
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      return { chatId: ctx.chat.id, threadId, key: bindingKey(ctx.chat.id, threadId), messageId: ctx.message?.message_id };
    }

    // Reação 👀 + "digitando…" imediatos; a promessa nunca rejeita e é aguardada ao fim do handler.
    function acknowledgeMessage(ctx, refs) {
      return activity.acknowledge({ api: ctx.api, chatId: refs.chatId, threadId: refs.threadId, messageId: refs.messageId });
    }

    function trackTurn(ctx, refs, sessionId) {
      const info = controller.getSessionInfo(sessionId);
      activity.begin({
        api: ctx.api,
        key: refs.key,
        chatId: refs.chatId,
        threadId: refs.threadId,
        sessionId,
        messageId: refs.messageId,
        running: Boolean(info?.state?.running),
        historyLength: info?.history?.length ?? 0,
      });
    }

    function parseForceCaption(rawCaption) {
      const raw = String(rawCaption || '').trim();
      const match = raw.match(/^\/force(?:@\S+)?(?:\s+([\s\S]*))?$/i);
      return match ? { force: true, caption: (match[1] || '').trim() } : { force: false, caption: raw };
    }

    // Envia o prompt (com imagens/quadros) ao agente com o mesmo fluxo de fila/force para qualquer mídia.
    async function dispatchMediaPrompt(ctx, refs, { sessionId, session, text, images, force, mediaName, caption }) {
      const { chatId, threadId, key } = refs;
      const wasRunning = Boolean(controller.getSessionInfo(sessionId)?.state?.running);
      const skills = pendingSkills.get(key) || [];
      const workflow = pendingWorkflows.get(key);
      const messageId = await controller.sendPrompt(sessionId, text, images, workflow?.id, skills, force ? { force: true } : undefined);
      pendingSkills.delete(key);
      pendingWorkflows.delete(key);
      trackTurn(ctx, refs, sessionId);
      if (force && wasRunning) {
        await safeSendHtml(ctx.api, chatId, threadId, `⚡ Execução interrompida — enviando ${mediaName} agora.`);
      } else if (!force && wasRunning && !workflow) {
        const latestPending = controller.getSessionInfo(sessionId)?.state?.pendingMessages?.at(-1);
        const queuedId = typeof messageId === 'string' ? messageId : latestPending?.id;
        if (queuedId) {
          const kb = new InlineKeyboard()
            .text('⚡ Forçar envio agora', registerCallback({ action: 'force-queued', sessionId, messageId: queuedId }))
            .text('❌ Remover da fila', registerCallback({ action: 'remove-queued', sessionId, messageId: queuedId }));
          await safeSendHtml(ctx.api, chatId, threadId, '⏳ Mensagem adicionada à fila. Há uma execução em andamento.', { reply_markup: kb });
        }
      }
      if (threadId && caption && session && !session.title) {
        const bindings = await configStore.findBindingsBySession(sessionId);
        await syncTopicName(ctx.api, session, bindings, caption);
      }
    }

    async function handleImageMessage(ctx, refs, { fileId, fallbackMime }) {
      const dataUrl = await downloadTelegramImage(ctx.api, fileId, fallbackMime);
      const { sessionId, session } = await ensureActiveSession(refs.key, { autoCreate: true });
      const { force, caption } = parseForceCaption(ctx.message.caption);
      await dispatchMediaPrompt(ctx, refs, { sessionId, session, text: caption, images: [dataUrl], force, mediaName: 'imagem', caption });
    }

    // Vídeos: baixa (até 20 MB), salva em <projeto>/.arsenal/tmp/telegram e repassa caminho + quadros (ffmpeg).
    // Nenhum provedor aceita vídeo nativamente, então o fluxo é idêntico para Claude, Codex e Antigravity.
    async function handleVideoMessage(ctx, refs, attachment) {
      const tooLargeMessage = formatVideoTooLargeMessage(attachment.fileSize);
      if (attachment.fileSize > VIDEO_DOWNLOAD_LIMIT_BYTES) throw new Error(tooLargeMessage);
      const { buffer } = await downloadTelegramFile(ctx.api, attachment.fileId, { maxBytes: VIDEO_DOWNLOAD_LIMIT_BYTES, tooLargeMessage });
      const { sessionId, session, project } = await ensureActiveSession(refs.key, { autoCreate: true });
      const projectDir = session?.workingDirectory || session?.project || project;
      const saved = await saveVideoToProject({ projectDir, buffer, attachment });
      let frames = { status: 'failed', frames: [] };
      try {
        frames = await frameExtractor.extract({ videoPath: saved.absolutePath, durationSeconds: attachment.duration });
      } catch (error) {
        console.warn('Telegram video frames:', safeErrorMessage(error));
      }
      if (frames.status === 'unavailable') {
        await safeSendHtml(ctx.api, refs.chatId, refs.threadId, 'ℹ️ <b>ffmpeg</b> não encontrado: o agente receberá apenas o caminho do vídeo, sem quadros. Instale o ffmpeg (ou defina <code>ARSENAL_FFMPEG_PATH</code>) para enviar quadros como imagens.');
      } else if (frames.status === 'failed') {
        await safeSendHtml(ctx.api, refs.chatId, refs.threadId, 'ℹ️ Não foi possível extrair quadros do vídeo: o agente receberá apenas o caminho do arquivo.');
      }
      const { force, caption } = parseForceCaption(ctx.message.caption);
      const text = buildVideoPrompt({
        caption,
        relativePath: saved.relativePath,
        attachment,
        fileSize: buffer.length,
        frameStatus: frames.status,
        frameCount: frames.frames.length,
      });
      await dispatchMediaPrompt(ctx, refs, { sessionId, session, text, images: frames.frames, force, mediaName: 'vídeo', caption });
    }

    // Handle photo / image document / video messages
    instance.on(['message:photo', 'message:document', 'message:video', 'message:video_note', 'message:animation'], async ctx => {
      const refs = messageRefs(ctx);
      const video = extractVideoAttachment(ctx.message);
      let image = null;
      if (!video && ctx.message.photo?.length) {
        image = { fileId: ctx.message.photo[ctx.message.photo.length - 1].file_id, fallbackMime: 'image/jpeg' };
      } else if (!video && ctx.message.document?.mime_type?.startsWith('image/')) {
        image = { fileId: ctx.message.document.file_id, fallbackMime: ctx.message.document.mime_type };
      }
      if (!video && !image) {
        await safeSendHtml(ctx.api, refs.chatId, refs.threadId, 'ℹ️ Apenas imagens (PNG, JPEG, WebP, GIF) e vídeos podem ser anexados ao chat.');
        return;
      }

      const acknowledged = acknowledgeMessage(ctx, refs);
      try {
        if (video) await handleVideoMessage(ctx, refs, video);
        else await handleImageMessage(ctx, refs, image);
      } catch (error) {
        await activity.settleMessage({ api: ctx.api, chatId: refs.chatId, messageId: refs.messageId });
        await safeSendHtml(ctx.api, refs.chatId, refs.threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
      } finally {
        await acknowledged;
      }
    });

    // Handle regular text messages
    instance.on('message:text', async ctx => {
      const text = ctx.message.text;
      if (!text || text.startsWith('/')) return;
      const threadId = normalizeThreadId(ctx.message?.message_thread_id);
      const key = bindingKey(ctx.chat.id, threadId);

      // Check if replying with feedback to an open plan review
      const pendingReview = awaitingReviewFeedback.get(key);
      if (pendingReview) {
        awaitingReviewFeedback.delete(key);
        if (/^\/cancel\b/i.test(text)) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, 'Solicitação de ajustes cancelada.');
          return;
        }
        try {
          await controller.decidePlanReview(pendingReview.project, pendingReview.contextId, pendingReview.sessionId, {
            decision: 'revise',
            note: text,
            decidedBy: 'telegram',
          });
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, '✏️ Ajustes enviados ao agente para revisar o plano.');
        } catch (error) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(error?.message || String(error))}`);
        }
        return;
      }

      // Check if replying to an open custom-text question
      const pendingQ = awaitingQuestionText.get(key);
      if (pendingQ) {
        awaitingQuestionText.delete(key);
        try {
          const state = pendingQ.mapKey ? postedQuestions.get(pendingQ.mapKey) : null;
          if (state) {
            const prompt = state.prompts[state.stepIndex];
            const combined = prompt?.multiple && state.selected.size
              ? [...new Set([...state.selected, text])]
              : [text];
            const finished = await advanceOrFinishQuestion(ctx.api, pendingQ.mapKey, state, combined);
            await safeSendHtml(ctx.api, ctx.chat.id, threadId, finished
              ? '✅ Resposta enviada ao agente.'
              : `✅ Resposta registrada (${state.stepIndex}/${state.prompts.length}). Responda à próxima pergunta acima.`);
          } else {
            controller.answerQuestion(pendingQ.project, pendingQ.contextId, pendingQ.sessionId, pendingQ.requestId, [[text]]);
            await safeSendHtml(ctx.api, ctx.chat.id, threadId, '✅ Resposta enviada ao agente.');
          }
        } catch (error) {
          await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
        }
        return;
      }

      const refs = messageRefs(ctx);
      const acknowledged = acknowledgeMessage(ctx, refs);
      try {
        const { sessionId, session } = await ensureActiveSession(key, { autoCreate: true });
        const wasRunning = Boolean(controller.getSessionInfo(sessionId)?.state?.running);
        const skills = pendingSkills.get(key) || [];
        const workflow = pendingWorkflows.get(key);
        const messageId = await controller.sendPrompt(sessionId, text, [], workflow?.id, skills);
        pendingSkills.delete(key);
        pendingWorkflows.delete(key);
        trackTurn(ctx, refs, sessionId);
        if (wasRunning && !workflow) {
          const latestPending = controller.getSessionInfo(sessionId)?.state?.pendingMessages?.at(-1);
          const queuedId = typeof messageId === 'string' ? messageId : latestPending?.id;
          if (queuedId) {
            const kb = new InlineKeyboard()
              .text('⚡ Forçar envio agora', registerCallback({ action: 'force-queued', sessionId, messageId: queuedId }))
              .text('❌ Remover da fila', registerCallback({ action: 'remove-queued', sessionId, messageId: queuedId }));
            await safeSendHtml(ctx.api, ctx.chat.id, threadId, '⏳ Mensagem adicionada à fila. Há uma execução em andamento.', { reply_markup: kb });
          }
        }
        if (threadId && session && !session.title) {
          const bindings = await configStore.findBindingsBySession(sessionId);
          await syncTopicName(ctx.api, session, bindings, text);
        }
      } catch (error) {
        await activity.settleMessage({ api: ctx.api, chatId: refs.chatId, messageId: refs.messageId });
        await safeSendHtml(ctx.api, ctx.chat.id, threadId, `⚠️ ${escapeHtml(redactToken(error.message))}`);
      } finally {
        await acknowledged;
      }
    });

    instance.catch(err => {
      console.warn('Telegram bot error:', safeErrorMessage(err));
    });
  }

  // Remove vídeos antigos de todos os projetos conhecidos; nunca lança.
  async function pruneAllProjectMedia() {
    try {
      const snap = await controller.snapshot();
      await Promise.all((snap?.projects || []).map(item => pruneProjectMedia(item.directory).catch(() => {})));
    } catch (error) {
      console.warn('Telegram media prune:', safeErrorMessage(error));
    }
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
    void pruneAllProjectMedia();
    pruneTimer = setInterval(() => { void pruneAllProjectMedia(); }, PRUNE_INTERVAL_MS);
    pruneTimer.unref?.();
    unsubscribeEvents = controller.onEvent(event => {
      void handleControllerEvent(event).catch(error => console.warn('Telegram event sync:', safeErrorMessage(error)));
    });

    try {
      await instance.init();
      await instance.api.setMyCommands(BOT_COMMANDS).catch(error => {
        console.warn('Telegram setMyCommands:', safeErrorMessage(error));
      });
      const username = instance.botInfo?.username || '';
      if (polling) {
        runningPromise = instance.start({
          drop_pending_updates: false,
          onStart: () => setStatus({ state: 'connected', botUsername: username, error: '' }),
        }).catch(error => {
          if (bot === instance) {
            setStatus({ state: 'error', error: safeErrorMessage(error) });
          }
        });
      } else {
        setStatus({ state: 'connected', botUsername: username, error: '' });
      }
      return instance;
    } catch (error) {
      await stop();
      setStatus({ state: 'error', botUsername: '', error: safeErrorMessage(error) });
      return null;
    }
  }

  async function stop() {
    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = null;
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    for (const entry of streamingState.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    streamingState.clear();
    activity.stopAll();
    sentImages.clear();
    autoApprovalNotices.clear();
    postedPlanReviews.clear();
    awaitingReviewFeedback.clear();
    sessionEventQueues.clear();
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
