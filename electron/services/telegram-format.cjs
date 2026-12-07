const MAX_TELEGRAM_LENGTH = 3900;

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

function formatUsageMessage(usage, limits) {
  const lines = ['📊 <b>Uso e limites da sessão</b>'];
  if (usage) {
    if (usage.total !== undefined) lines.push(`• Total de tokens: <code>${escapeHtml(usage.total)}</code>`);
    if (usage.current !== undefined) lines.push(`• Contexto atual: <code>${escapeHtml(usage.current)}</code>`);
    if (usage.input !== undefined) lines.push(`• Entrada: <code>${escapeHtml(usage.input)}</code>`);
    if (usage.output !== undefined) lines.push(`• Saída: <code>${escapeHtml(usage.output)}</code>`);
  } else {
    lines.push('• Nenhum dado de tokens registrado ainda.');
  }
  if (Array.isArray(limits) && limits.length) {
    lines.push('\n<b>Janelas de limite:</b>');
    for (const win of limits) {
      const label = win.label || win.name || win.id || 'Janela';
      const used = win.usedPercent !== undefined ? `${Math.round(win.usedPercent)}% usado`
        : win.remainingPercent !== undefined ? `${Math.round(win.remainingPercent)}% restante`
          : '';
      const reset = win.resetsAt ? ` (reset: ${win.resetsAt})` : '';
      lines.push(`• ${escapeHtml(label)}: ${escapeHtml(used)}${escapeHtml(reset)}`);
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
  formatStatusMessage,
};
