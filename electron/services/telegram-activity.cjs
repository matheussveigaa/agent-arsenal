const { escapeHtml } = require('./telegram-format.cjs');
const { redactToken, safeErrorMessage } = require('./telegram-security.cjs');

// O Telegram só aceita um conjunto fixo de emojis como reação (✅ não faz parte dele).
const REACTIONS = { received: '👀', done: '👍', error: '😢', cancelled: '🤷' };
const TYPING_INTERVAL_MS = 4000;
const STATUS_THROTTLE_MS = 2500;
const START_GRACE_MS = 5000;
const MAX_TYPING_FAILURES = 5;
// Teto absoluto de um turno: evita "digitando…" eterno se a sessão nunca emitir fim.
const MAX_TURN_MS = 30 * 60 * 1000;
const MAX_TRACKED_MESSAGES = 20;
const REACTION_UNSUPPORTED = /REACTION_INVALID|REACTION_EMPTY|reactions? (?:are |is )?(?:not|disabled)|can't set reaction|message to react not found/i;
const STATUS_GONE = /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i;

function describe(error) {
  return safeErrorMessage(error);
}

function retryAfterMs(error) {
  if ((error?.error_code ?? error?.code) !== 429) return 0;
  const seconds = Number(error?.parameters?.retry_after);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 1) * 1000;
}

function pickToolLabel(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const label = tool => String(tool?.name || tool?.title || tool?.tool || '').trim();
  const running = [...tools].reverse().find(tool => label(tool) && tool.status !== 'completed' && !tool.done);
  return label(running) || label(tools.at(-1));
}

function threadParams(threadId, extra = {}) {
  return Number.isInteger(threadId) && threadId > 1 ? { ...extra, message_thread_id: threadId } : extra;
}

/**
 * Feedback de trabalho no Telegram: reação ao receber, "digitando…" periódico e
 * mensagem de status editável. Toda chamada de API é tolerante a falhas e a 429.
 */
function createActivityTracker({
  typingIntervalMs = TYPING_INTERVAL_MS,
  statusThrottleMs = STATUS_THROTTLE_MS,
  startGraceMs = START_GRACE_MS,
  maxTurnMs = MAX_TURN_MS,
  now = Date.now,
  timers = { setInterval, clearInterval, setTimeout, clearTimeout },
  log = (...args) => console.warn('Telegram activity:', ...args.map(redactToken)),
} = {}) {
  const entries = new Map(); // `${bindingKey}|${sessionId}` -> entry
  const chatBlockedUntil = new Map(); // chatId -> epoch ms
  const reactionUnsupportedChats = new Set();

  function unref(handle) {
    handle?.unref?.();
    return handle;
  }

  /** Executa uma chamada de API sem nunca lançar; respeita bloqueio por 429 por chat. */
  async function guarded(chatId, call) {
    const blockedUntil = chatBlockedUntil.get(chatId) ?? 0;
    if (now() < blockedUntil) return { ok: false, skipped: true, retryAt: blockedUntil };
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      const wait = retryAfterMs(error);
      if (wait) chatBlockedUntil.set(chatId, now() + wait);
      else if (!REACTION_UNSUPPORTED.test(describe(error))) log(describe(error));
      return { ok: false, error, retryAt: wait ? now() + wait : 0 };
    }
  }

  async function react(api, chatId, messageId, emoji) {
    if (!messageId || reactionUnsupportedChats.has(chatId)) return;
    const result = await guarded(chatId, () => api.setMessageReaction(chatId, messageId, [{ type: 'emoji', emoji }]));
    if (!result.ok && REACTION_UNSUPPORTED.test(describe(result.error))) reactionUnsupportedChats.add(chatId);
  }

  async function sendTyping(entry) {
    if (entry.finished || entry.typingBusy) return;
    entry.typingBusy = true;
    const result = await guarded(entry.chatId, () => entry.api.sendChatAction(entry.chatId, 'typing', threadParams(entry.threadId)));
    entry.typingBusy = false;
    if (result.ok) {
      entry.typingFailures = 0;
    } else if (!result.skipped && !result.retryAt) {
      entry.typingFailures += 1;
      if (entry.typingFailures >= MAX_TYPING_FAILURES) stopTyping(entry);
    }
  }

  function stopTyping(entry) {
    if (entry.typingTimer) timers.clearInterval(entry.typingTimer);
    entry.typingTimer = null;
  }

  function startTyping(entry) {
    if (entry.typingTimer) return;
    void sendTyping(entry);
    entry.typingTimer = unref(timers.setInterval(() => { void sendTyping(entry); }, typingIntervalMs));
  }

  function getOrCreate({ api, key, chatId, threadId, sessionId, historyStart }) {
    const mapKey = `${key}|${sessionId}`;
    let entry = entries.get(mapKey);
    if (!entry) {
      entry = {
        mapKey, api, chatId, threadId, sessionId, historyStart,
        messageIds: [], sawRunning: false, finished: false,
        typingTimer: null, typingBusy: false, typingFailures: 0, graceTimer: null, ttlTimer: null,
        statusMessageId: null, statusDisabled: false, statusText: '', lastSentText: '', lastStatusAt: 0,
        statusTimer: null, statusChain: Promise.resolve(), stepCount: 0, lastLabel: '',
      };
      entries.set(mapKey, entry);
    }
    entry.api = api;
    return entry;
  }

  /** Reação imediata (👀) + um "digitando" inicial, antes mesmo de existir sessão. Nunca rejeita. */
  async function acknowledge({ api, chatId, threadId, messageId }) {
    await Promise.all([
      react(api, chatId, messageId, REACTIONS.received),
      guarded(chatId, () => api.sendChatAction(chatId, 'typing', threadParams(threadId))),
    ]);
  }

  /** Registra o turno em andamento e mantém o "digitando" até concluir, falhar ou cancelar. */
  function begin({ api, key, chatId, threadId, sessionId, messageId, running, historyLength = 0 }) {
    const entry = getOrCreate({ api, key, chatId, threadId, sessionId, historyStart: historyLength });
    if (messageId && !entry.messageIds.includes(messageId)) {
      entry.messageIds = [...entry.messageIds, messageId].slice(-MAX_TRACKED_MESSAGES);
    }
    if (running) entry.sawRunning = true;
    startTyping(entry);
    if (!entry.ttlTimer) {
      entry.ttlTimer = unref(timers.setTimeout(() => {
        entry.ttlTimer = null;
        void finishEntry(entry, 'cancelled');
      }, maxTurnMs));
    }
    if (!entry.sawRunning && !entry.graceTimer) {
      entry.graceTimer = unref(timers.setTimeout(() => {
        entry.graceTimer = null;
        if (!entry.sawRunning) void finishEntry(entry, 'done');
      }, startGraceMs));
    }
    return entry;
  }

  function scheduleStatus(entry, delayMs) {
    if (entry.statusTimer || entry.finished) return;
    entry.statusTimer = unref(timers.setTimeout(() => {
      entry.statusTimer = null;
      void flushStatus(entry);
    }, Math.max(0, delayMs)));
  }

  function flushStatus(entry) {
    entry.statusChain = entry.statusChain.then(() => runStatusFlush(entry)).catch(error => log(describe(error)));
    return entry.statusChain;
  }

  async function runStatusFlush(entry) {
    if (entry.finished || entry.statusDisabled || !entry.statusText || entry.statusText === entry.lastSentText) return;
    const wait = entry.lastStatusAt + statusThrottleMs - now();
    if (entry.lastStatusAt && wait > 0) {
      scheduleStatus(entry, wait);
      return;
    }
    const text = entry.statusText;
    const options = { parse_mode: 'HTML' };
    const result = await guarded(entry.chatId, () => (entry.statusMessageId
      ? entry.api.editMessageText(entry.chatId, entry.statusMessageId, text, options)
      : entry.api.sendMessage(entry.chatId, text, threadParams(entry.threadId, options))));
    if (result.ok) {
      entry.lastStatusAt = now();
      entry.lastSentText = text;
      if (!entry.statusMessageId && result.value?.message_id) entry.statusMessageId = result.value.message_id;
      if (entry.statusText !== text) scheduleStatus(entry, statusThrottleMs);
      return;
    }
    const reason = describe(result.error);
    if (/message is not modified/i.test(reason)) {
      entry.lastSentText = text;
    } else if (result.retryAt) {
      scheduleStatus(entry, result.retryAt - now());
    } else if (STATUS_GONE.test(reason)) {
      entry.statusMessageId = null;
      entry.statusDisabled = true;
    } else {
      entry.statusDisabled = true;
    }
  }

  /** Atualiza a mensagem de status com a ferramenta em uso (com throttling e coalescência). */
  function handlePreview({ sessionId, tools }) {
    const label = pickToolLabel(tools);
    if (!label) return;
    for (const entry of entries.values()) {
      if (entry.sessionId !== sessionId || entry.finished) continue;
      if (label !== entry.lastLabel) {
        entry.lastLabel = label;
        entry.stepCount += 1;
      }
      entry.statusText = `⏳ <b>Trabalhando…</b> ferramenta <code>${escapeHtml(label)}</code> · etapa ${entry.stepCount}`;
      void flushStatus(entry);
    }
  }

  async function finishEntry(entry, outcome) {
    if (entry.finished) return;
    entry.finished = true;
    entries.delete(entry.mapKey);
    stopTyping(entry);
    for (const name of ['statusTimer', 'graceTimer', 'ttlTimer']) {
      if (entry[name]) timers.clearTimeout(entry[name]);
      entry[name] = null;
    }
    await entry.statusChain.catch(() => {});
    if (entry.statusMessageId) {
      await guarded(entry.chatId, () => entry.api.deleteMessage(entry.chatId, entry.statusMessageId));
      entry.statusMessageId = null;
    }
    const emoji = REACTIONS[outcome] || REACTIONS.done;
    for (const messageId of entry.messageIds) await react(entry.api, entry.chatId, messageId, emoji);
  }

  /** Chamado a cada mudança de estado da sessão; conclui o turno quando ela deixa de executar. */
  function handleState({ sessionId, running, history = [] }) {
    for (const entry of [...entries.values()]) {
      if (entry.sessionId !== sessionId) continue;
      if (running) {
        entry.sawRunning = true;
        if (entry.graceTimer) timers.clearTimeout(entry.graceTimer);
        entry.graceTimer = null;
      } else if (entry.sawRunning) {
        const failed = history.slice(entry.historyStart).some(item => item?.kind === 'error');
        void finishEntry(entry, failed ? 'error' : 'done');
      }
    }
  }

  function finishSession(sessionId, outcome) {
    return Promise.all([...entries.values()]
      .filter(entry => entry.sessionId === sessionId)
      .map(entry => finishEntry(entry, outcome)));
  }

  /** Marca uma mensagem que falhou antes de iniciar um turno (ex.: erro ao baixar o vídeo). */
  function settleMessage({ api, chatId, messageId, outcome = 'error' }) {
    return react(api, chatId, messageId, REACTIONS[outcome] || REACTIONS.error);
  }

  function stopAll() {
    for (const entry of entries.values()) {
      entry.finished = true;
      stopTyping(entry);
      if (entry.statusTimer) timers.clearTimeout(entry.statusTimer);
      if (entry.graceTimer) timers.clearTimeout(entry.graceTimer);
      if (entry.ttlTimer) timers.clearTimeout(entry.ttlTimer);
    }
    entries.clear();
  }

  return {
    acknowledge, begin, handlePreview, handleState, finishSession, settleMessage, stopAll,
    isTracking: sessionId => [...entries.values()].some(entry => entry.sessionId === sessionId),
  };
}

module.exports = { createActivityTracker, REACTIONS, pickToolLabel };
