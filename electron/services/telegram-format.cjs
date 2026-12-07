const MAX_TELEGRAM_LENGTH = 3900;
const AUTONOMOUS_APPROVAL_PREFIX = 'Permissão aprovada automaticamente pelo modo autônomo';
const HISTORY_APPROVAL_PREFIX = 'Comando aprovado automaticamente pelo histórico do Agent Arsenal.';
const PT_BR_PERCENT = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
const PT_BR_DATE_TIME = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const CLAUDE_LIMIT_WINDOWS = {
  five_hour: '5 horas',
  seven_day: '7 dias',
  seven_day_opus: '7 dias · Opus',
  seven_day_sonnet: '7 dias · Sonnet',
  seven_day_fable: '7 dias · Fable',
  seven_day_oauth_apps: '7 dias · Apps OAuth',
  overage: 'Uso adicional',
};
const EFFORT_LABELS = {
  none: 'Nenhum',
  minimal: 'Mínimo',
  low: 'Baixo',
  medium: 'Médio',
  high: 'Alto',
  xhigh: 'Muito alto',
  max: 'Máximo',
  ultra: 'Ultra',
};
const EFFORT_ALIASES = {
  default: null,
  padrao: null,
  'padrão': null,
  auto: null,
  none: 'none',
  nenhum: 'none',
  minimal: 'minimal',
  minimo: 'minimal',
  'mínimo': 'minimal',
  low: 'low',
  baixo: 'low',
  medium: 'medium',
  medio: 'medium',
  'médio': 'medium',
  high: 'high',
  alto: 'high',
  xhigh: 'xhigh',
  'muito alto': 'xhigh',
  'muito-alto': 'xhigh',
  'muito_alto': 'xhigh',
  max: 'max',
  maximo: 'max',
  'máximo': 'max',
  ultra: 'ultra',
};
const NON_CODEX_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const CODEX_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(text) {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

function formatInlineMarkdown(text) {
  const codeSpans = [];
  let out = String(text ?? '').replace(/`([^`\n]+)`/g, (_, code) => {
    const token = `\x00CODE${codeSpans.length}\x00`;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return token;
  });

  out = escapeHtml(out);

  // Links [label](https://...)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => (
    `<a href="${escapeAttr(url)}">${label}</a>`
  ));

  // Bold **text**
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');

  // Italic *text* (avoid matching inside words or list markers)
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<i>$2</i>');

  // Headings at start of line
  out = out.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');

  // Restore inline code spans
  out = out.replace(/\x00CODE(\d+)\x00/g, (_, idx) => codeSpans[Number(idx)] ?? '');

  return out;
}

function markdownToTelegramHtml(markdown) {
  const source = String(markdown ?? '').replace(/\r\n/g, '\n');
  if (!source) return '';
  const parts = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;

  while ((match = fenceRegex.exec(source)) !== null) {
    if (match.index > lastIndex) {
      parts.push(formatInlineMarkdown(source.slice(lastIndex, match.index)));
    }
    const code = match[2].replace(/\n$/, '');
    parts.push(`<pre><code>${escapeHtml(code)}</code></pre>`);
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < source.length) {
    parts.push(formatInlineMarkdown(source.slice(lastIndex)));
  }

  return parts.join('');
}

function splitPlainText(text, maxLength = MAX_TELEGRAM_LENGTH) {
  const source = String(text ?? '').replace(/\r\n/g, '\n');
  if (!source) return [];
  if (source.length <= maxLength) return [source];

  const chunks = [];
  let remaining = source;
  let inFence = false;
  let fenceLang = '';

  while (remaining.length > 0) {
    const prefix = inFence ? `\`\`\`${fenceLang}\n` : '';
    const reserveSuffix = 8; // room for closing ```
    const budget = Math.max(200, maxLength - prefix.length - reserveSuffix);

    if (remaining.length <= budget) {
      chunks.push(prefix + remaining);
      break;
    }

    let splitAt = remaining.lastIndexOf('\n\n', budget);
    if (splitAt < budget * 0.4) splitAt = remaining.lastIndexOf('\n', budget);
    if (splitAt < budget * 0.4) splitAt = remaining.lastIndexOf(' ', budget);
    if (splitAt <= 0) splitAt = budget;

    let piece = remaining.slice(0, splitAt);
    remaining = remaining.slice(splitAt).replace(/^\n/, '');

    // Track code fence state in this piece
    const fenceMatches = piece.match(/```([a-zA-Z0-9_-]*)/g) || [];
    for (const marker of fenceMatches) {
      if (!inFence) {
        inFence = true;
        fenceLang = marker.slice(3);
      } else {
        inFence = false;
        fenceLang = '';
      }
    }

    if (inFence) {
      piece = `${piece}\n\`\`\``;
    }

    chunks.push(prefix + piece);
  }

  return chunks;
}

function splitMarkdownForTelegram(markdown, maxLength = MAX_TELEGRAM_LENGTH) {
  const rawChunks = splitPlainText(markdown, Math.min(maxLength, 3200));
  return rawChunks.map(chunk => {
    const html = markdownToTelegramHtml(chunk);
    if (html.length <= 4096) return { text: html, parseMode: 'HTML' };
    return { text: chunk.slice(0, 4096), parseMode: undefined };
  });
}

function formatPreviewText(preview) {
  if (!preview) return '';
  const lines = [];
  if (Array.isArray(preview.tools) && preview.tools.length) {
    const activeTools = preview.tools.slice(-4).map(tool => {
      const name = tool.name || tool.title || tool.tool || 'ferramenta';
      const status = tool.status === 'completed' || tool.done ? '✓' : '⏳';
      return `${status} ${name}`;
    });
    lines.push(activeTools.join('\n'));
  }
  if (Array.isArray(preview.drafts) && preview.drafts.length) {
    const draftText = preview.drafts
      .map(item => (typeof item === 'string' ? item : item?.text || ''))
      .filter(Boolean)
      .join('\n\n');
    if (draftText) lines.push(draftText);
  }
  return lines.join('\n\n').trim();
}

function formatApprovalMessage(approval) {
  const title = approval.title || approval.kind || 'Solicitação de permissão';
  const detail = approval.command || approval.description || approval.detail || approval.text || '';
  const lines = [`🔐 <b>${escapeHtml(title)}</b>`];
  if (approval.reason) lines.push(`<i>${escapeHtml(approval.reason)}</i>`);
  if (detail) lines.push(`<pre><code>${escapeHtml(String(detail).slice(0, 2000))}</code></pre>`);
  return lines.join('\n\n');
}

function parseAutoApprovalNotice(text) {
  const source = String(text ?? '').trim();
  if (!source) return null;
  if (source === AUTONOMOUS_APPROVAL_PREFIX || source.startsWith(`${AUTONOMOUS_APPROVAL_PREFIX} · `)) {
    const label = source.slice(AUTONOMOUS_APPROVAL_PREFIX.length).replace(/^\s*·\s*/, '').trim();
    return { source: 'autonomous', label };
  }
  if (source === HISTORY_APPROVAL_PREFIX || source.startsWith(`${HISTORY_APPROVAL_PREFIX}\n`)) {
    const label = source.slice(HISTORY_APPROVAL_PREFIX.length).trim();
    return { source: 'history', label };
  }
  return null;
}

function formatAutoApprovalSummary({ autonomousCount = 0, historyCount = 0 } = {}) {
  const auto = Math.max(0, Number(autonomousCount) || 0);
  const hist = Math.max(0, Number(historyCount) || 0);
  const total = auto + hist;
  if (total <= 0) return '';
  if (auto > 0 && hist === 0) {
    const noun = auto === 1 ? 'permissão aprovada' : 'permissões aprovadas';
    return `ℹ️ <b>${auto} ${noun} automaticamente</b> (modo autônomo)`;
  }
  if (hist > 0 && auto === 0) {
    const noun = hist === 1 ? 'comando aprovado' : 'comandos aprovados';
    return `ℹ️ <b>${hist} ${noun} automaticamente</b> (histórico)`;
  }
  return `ℹ️ <b>${total} permissões aprovadas automaticamente</b> (${auto} modo autônomo, ${hist} histórico)`;
}

function normalizeQuestionPrompts(question) {
  const raw = Array.isArray(question?.prompts)
    ? question.prompts
    : Array.isArray(question?.questions)
      ? question.questions
      : question ? [question] : [];
  return raw.map((item, idx) => {
    const options = (Array.isArray(item?.options) ? item.options : [])
      .map(opt => (typeof opt === 'string'
        ? { label: opt, description: '' }
        : { label: String(opt?.label ?? ''), description: opt?.description ? String(opt.description) : '' }))
      .filter(opt => opt.label.trim());
    return {
      key: item?.key || item?.id || String(idx),
      text: item?.text || item?.question || item?.prompt || 'Escolha uma opção:',
      header: item?.header ? String(item.header) : '',
      multiple: Boolean(item?.multiple ?? item?.multiSelect ?? item?.is_multi_select),
      custom: item?.custom !== undefined ? Boolean(item.custom) : options.length === 0,
      secret: Boolean(item?.secret),
      options,
    };
  });
}

function formatQuestionMessage(question, stepIndex = undefined) {
  const items = normalizeQuestionPrompts(question);
  const singleStep = typeof stepIndex === 'number' && stepIndex >= 0 && stepIndex < items.length;
  const headerTitle = singleStep && items.length > 1
    ? `❓ <b>Pergunta do agente (${stepIndex + 1}/${items.length})</b>`
    : '❓ <b>Pergunta do agente</b>';
  const lines = [headerTitle];
  const visible = singleStep ? [{ item: items[stepIndex], index: stepIndex }] : items.map((item, index) => ({ item, index }));
  visible.forEach(({ item, index }) => {
    const header = item.header ? `[${escapeHtml(item.header)}] ` : '';
    const prompt = escapeHtml(item.text);
    const prefix = !singleStep && items.length > 1 ? `${index + 1}. ` : '';
    lines.push(`${prefix}${header}<b>${prompt}</b>`);
    if (item.multiple && item.options.length) {
      lines.push('<i>Selecione uma ou mais opções e toque em Enviar seleção.</i>');
    }
    if (item.options.length) {
      item.options.forEach((opt, optIdx) => {
        const desc = opt.description ? ` — ${opt.description}` : '';
        lines.push(`  ${optIdx + 1}. ${escapeHtml(opt.label)}${escapeHtml(desc)}`);
      });
    }
  });
  return lines.join('\n');
}

function parseResetDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return null;
      const ms = numeric < 1e11 ? numeric * 1000 : numeric;
      const date = new Date(ms);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      const date = new Date(parsed);
      return Number.isNaN(date.getTime()) ? null : date;
    }
  }
  return null;
}

function formatResetDate(value, options = undefined) {
  if (value === null || value === undefined || value === '') return '';
  const date = parseResetDate(value);
  if (!date) {
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  }
  const timeZone = options?.timeZone;
  const formatter = timeZone
    ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone })
    : PT_BR_DATE_TIME;
  return formatter.format(date);
}

function formatLimitLabel(win) {
  if (win.label) return String(win.label);
  const id = typeof win.id === 'string' ? win.id : '';
  const name = typeof win.name === 'string' && win.name.trim() ? win.name.trim() : '';
  const minutes = Number.isFinite(win.minutes) && win.minutes > 0 ? win.minutes : undefined;
  if (!id && !minutes && !win.monthly) return name || 'Janela';
  let period = CLAUDE_LIMIT_WINDOWS[id] ?? (id.endsWith(':secondary') ? 'Janela secundária' : 'Janela principal');
  if (win.monthly) period = 'Limite mensal';
  else if (minutes) {
    if (minutes % 1440 === 0) period = `${minutes / 1440} dias`;
    else if (minutes % 60 === 0) period = `${minutes / 60} horas`;
    else period = `${minutes} min`;
  } else if (id && !id.includes(':') && !(id in CLAUDE_LIMIT_WINDOWS)) {
    period = 'Limite do plano';
  }
  return name ? `${period} · ${name}` : period;
}

function formatUsageMessage(usage, limits, options = undefined) {
  const lines = ['📊 <b>Uso e limites da sessão</b>'];
  const tokenLines = [];
  if (usage) {
    if (usage.total !== undefined) tokenLines.push(`• Total de tokens: <code>${escapeHtml(usage.total)}</code>`);
    if (usage.current !== undefined) tokenLines.push(`• Contexto atual: <code>${escapeHtml(usage.current)}</code>`);
    if (usage.input !== undefined) tokenLines.push(`• Entrada: <code>${escapeHtml(usage.input)}</code>`);
    if (usage.output !== undefined) tokenLines.push(`• Saída: <code>${escapeHtml(usage.output)}</code>`);
  }
  if (tokenLines.length) {
    lines.push(...tokenLines);
  } else {
    lines.push('• Nenhum dado de tokens registrado ainda.');
  }
  if (Array.isArray(limits) && limits.length) {
    lines.push('\n<b>Janelas de limite:</b>');
    for (const win of limits) {
      if (!win || typeof win !== 'object') continue;
      const label = formatLimitLabel(win);
      const used = Number.isFinite(win.usedPercent)
        ? `${Math.round(win.usedPercent)}% usado`
        : Number.isFinite(win.remaining)
          ? `${PT_BR_PERCENT.format(win.remaining / 100)} restante`
          : Number.isFinite(win.remainingPercent)
            ? `${PT_BR_PERCENT.format(win.remainingPercent / 100)} restante`
            : '';
      const resetDate = formatResetDate(win.resetsAt, options);
      const details = [];
      if (used) details.push(used);
      if (resetDate) details.push(used ? `(renova em ${resetDate})` : `renova em ${resetDate}`);
      lines.push(`• ${escapeHtml(label)}${details.length ? `: ${escapeHtml(details.join(' '))}` : ''}`);
    }
  }
  return lines.join('\n');
}

function formatEffortLabel(effort) {
  if (!effort || typeof effort !== 'string') return 'Padrão';
  const normalized = effort.trim().toLowerCase();
  if (!normalized || normalized === 'default' || normalized === 'padrao' || normalized === 'padrão') {
    return 'Padrão';
  }
  return EFFORT_LABELS[normalized] || effort;
}

function parseEffortInput(value) {
  if (typeof value !== 'string') return { matched: false };
  const normalized = value.trim().toLowerCase();
  if (!normalized) return { matched: false };
  if (Object.hasOwn(EFFORT_ALIASES, normalized)) {
    return { matched: true, effort: EFFORT_ALIASES[normalized] ?? undefined };
  }
  return { matched: false };
}

function fallbackEffortLevels(driverId) {
  return driverId === 'codex' ? [...CODEX_EFFORTS] : [...NON_CODEX_EFFORTS];
}

function resolveModelEfforts(modelItem, driverId, currentEffort = undefined) {
  const allowed = driverId === 'codex' ? CODEX_EFFORTS : NON_CODEX_EFFORTS;
  const base = Array.isArray(modelItem?.efforts)
    ? modelItem.efforts
    : fallbackEffortLevels(driverId);
  const levels = base.filter(level => allowed.has(level));
  if (currentEffort && allowed.has(currentEffort) && levels.length > 0 && !levels.includes(currentEffort)) {
    levels.push(currentEffort);
  }
  return [...new Set(levels)];
}

function getSessionModelInfo(session, drivers = undefined) {
  const driverId = session?.driver || '';
  const provider = session?.name
    || (driverId && drivers?.[driverId]?.displayName)
    || driverId
    || 'Padrão';
  const configuredModel = session?.state?.configuration?.model;
  const effectiveModel = session?.state?.effective?.model;
  const rawModel = effectiveModel || (configuredModel && configuredModel !== 'default' ? configuredModel : '');
  const model = rawModel || 'padrão';

  const configuredEffort = session?.state?.configuration?.effort;
  const effectiveEffort = session?.state?.effective?.effort;
  const effort = configuredEffort || effectiveEffort || undefined;
  const effortLabel = formatEffortLabel(effort);

  return {
    driverId,
    provider,
    model,
    rawModel: rawModel || undefined,
    configuredModel: configuredModel || undefined,
    effort,
    configuredEffort: configuredEffort || undefined,
    effortLabel,
  };
}

function formatSessionIndicator(session, drivers = undefined) {
  const { provider, model, effortLabel } = getSessionModelInfo(session, drivers);
  return `🤖 <b>${escapeHtml(provider)}</b> · <code>${escapeHtml(model)}</code> · Esforço: <b>${escapeHtml(effortLabel)}</b>`;
}

function formatStatusMessage({ project, contextName, session, git, pendingSkills, drivers }) {
  const lines = ['🧭 <b>Status do Agent Arsenal</b>'];
  lines.push(`• <b>Projeto:</b> <code>${escapeHtml(project || '(nenhum)')}</code>`);
  lines.push(`• <b>Contexto:</b> ${escapeHtml(contextName || '(nenhum)')}`);
  if (session) {
    const runState = session.exited ? 'encerrada' : session.state?.running ? 'executando' : 'aguardando';
    const info = getSessionModelInfo(session, drivers);
    lines.push(`• <b>Sessão:</b> <code>${escapeHtml(session.id.slice(0, 8))}</code>`);
    lines.push(`• <b>Provedor:</b> ${escapeHtml(info.provider)}`);
    lines.push(`• <b>Modelo:</b> <code>${escapeHtml(info.model)}</code>`);
    lines.push(`• <b>Esforço:</b> ${escapeHtml(info.effortLabel)}`);
    const caveman = session.state?.cavemanMode || 'ultra';
    lines.push(`• <b>Estado:</b> ${escapeHtml(runState)} | Autônomo: ${session.state?.autonomous ? 'ON' : 'OFF'} | Caveman: ${escapeHtml(caveman.toUpperCase())} | Fila: ${session.state?.queued ?? 0}`);
    if (session.state?.workflow) {
      lines.push(`• <b>Workflow:</b> ${escapeHtml(session.state.workflow.name)} (${escapeHtml(session.state.workflow.status)})`);
    }
  } else {
    lines.push('• <b>Sessão:</b> nenhuma vinculada (use /new ou /sessions)');
  }
  if (Array.isArray(pendingSkills) && pendingSkills.length) {
    lines.push(`• <b>Skills pendentes:</b> ${escapeHtml(pendingSkills.map(s => s.name).join(', '))}`);
  }
  if (git) {
    lines.push('');
    if (git.available) {
      lines.push(`🌿 <b>Git:</b> <code>${escapeHtml(git.branch)}</code>`);
      if (git.files.length) {
        const preview = git.files.slice(0, 25).join('\n');
        const more = git.files.length > 25 ? `\n... (+${git.files.length - 25} arquivos)` : '';
        lines.push(`<pre><code>${escapeHtml(preview + more)}</code></pre>`);
      } else {
        lines.push('<i>Árvore limpa (sem alterações).</i>');
      }
    } else {
      lines.push(`🌿 <b>Git:</b> <i>${escapeHtml(git.error || 'indisponível')}</i>`);
    }
  }
  return lines.join('\n');
}

module.exports = {
  MAX_TELEGRAM_LENGTH,
  EFFORT_LABELS,
  escapeHtml,
  markdownToTelegramHtml,
  splitPlainText,
  splitMarkdownForTelegram,
  formatPreviewText,
  formatApprovalMessage,
  parseAutoApprovalNotice,
  formatAutoApprovalSummary,
  normalizeQuestionPrompts,
  formatQuestionMessage,
  formatUsageMessage,
  formatResetDate,
  formatLimitLabel,
  formatEffortLabel,
  parseEffortInput,
  fallbackEffortLevels,
  resolveModelEfforts,
  getSessionModelInfo,
  formatSessionIndicator,
  formatStatusMessage,
};
