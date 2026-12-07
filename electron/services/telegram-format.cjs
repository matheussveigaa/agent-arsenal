const MAX_TELEGRAM_LENGTH = 3900;
const PT_BR_PERCENT = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
const PT_BR_DATE_TIME = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const CLAUDE_LIMIT_WINDOWS = {
  five_hour: '5 horas',
  seven_day: '7 dias',
  seven_day_opus: '7 dias · Opus',
  seven_day_sonnet: '7 dias · Sonnet',
  seven_day_fable: '7 dias · Fable',
  overage: 'Uso adicional',
};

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

function formatQuestionMessage(question) {
  const lines = ['❓ <b>Pergunta do agente</b>'];
  const items = Array.isArray(question.questions) ? question.questions : [question];
  items.forEach((item, index) => {
    const header = item.header ? `[${escapeHtml(item.header)}] ` : '';
    const prompt = escapeHtml(item.question || item.prompt || item.text || 'Escolha uma opção:');
    lines.push(`${items.length > 1 ? `${index + 1}. ` : ''}${header}<b>${prompt}</b>`);
    if (Array.isArray(item.options) && item.options.length) {
      item.options.forEach((opt, optIdx) => {
        const label = typeof opt === 'string' ? opt : opt.label;
        const desc = typeof opt === 'object' && opt.description ? ` — ${opt.description}` : '';
        lines.push(`  ${optIdx + 1}. ${escapeHtml(label)}${escapeHtml(desc)}`);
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

function formatStatusMessage({ project, contextName, session, git, pendingSkills }) {
  const lines = ['🧭 <b>Status do Agent Arsenal</b>'];
  lines.push(`• <b>Projeto:</b> <code>${escapeHtml(project || '(nenhum)')}</code>`);
  lines.push(`• <b>Contexto:</b> ${escapeHtml(contextName || '(nenhum)')}`);
  if (session) {
    const runState = session.exited ? 'encerrada' : session.state?.running ? 'executando' : 'aguardando';
    const model = session.state?.configuration?.model || session.state?.effective?.model || 'padrão';
    const effort = session.state?.configuration?.effort ? ` (${session.state.configuration.effort})` : '';
    lines.push(`• <b>Sessão:</b> <code>${escapeHtml(session.id.slice(0, 8))}</code> · ${escapeHtml(session.name || session.driver)}`);
    lines.push(`• <b>Estado:</b> ${escapeHtml(runState)} | Autônomo: ${session.state?.autonomous ? 'ON' : 'OFF'} | Fila: ${session.state?.queued ?? 0}`);
    lines.push(`• <b>Modelo:</b> <code>${escapeHtml(model)}${escapeHtml(effort)}</code>`);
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
  escapeHtml,
  markdownToTelegramHtml,
  splitPlainText,
  splitMarkdownForTelegram,
  formatPreviewText,
  formatApprovalMessage,
  formatQuestionMessage,
  formatUsageMessage,
  formatResetDate,
  formatLimitLabel,
  formatStatusMessage,
};
