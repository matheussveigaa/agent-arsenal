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

function stripHtmlToPlainText(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function normalizeSlashes(value) {
  return String(value ?? '').replace(/\\/g, '/');
}

function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeProjectPrefix(projectDir) {
  if (!projectDir || typeof projectDir !== 'string') return '';
  const cleaned = normalizeSlashes(projectDir.trim()).replace(/\/+$/, '');
  return cleaned;
}

function shortenProjectPath(rawPath, projectDir) {
  const normalized = normalizeSlashes(rawPath);
  const prefix = normalizeProjectPrefix(projectDir);
  if (!prefix) return normalized;

  const isWinDrive = /^[A-Za-z]:\//.test(prefix);
  const targetCmp = isWinDrive ? normalized.toLowerCase() : normalized;
  const prefixCmp = isWinDrive ? prefix.toLowerCase() : prefix;
  if (targetCmp.startsWith(`${prefixCmp}/`)) {
    return normalized.slice(prefix.length + 1);
  }
  return normalized;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceProjectRootInText(text, projectDir) {
  const prefix = normalizeProjectPrefix(projectDir);
  if (!prefix || !text) return text;
  const escaped = escapeRegExp(prefix).replace(/\//g, '[\\\\/]');
  const flags = /^[A-Za-z]:\//.test(prefix) ? 'gi' : 'g';
  const regex = new RegExp(`${escaped}[\\\\/]([^\\s"'` + '`' + `<>()\\[\\]]+)`, flags);
  return text.replace(regex, (_, rel) => normalizeSlashes(rel));
}

function extractLineSuffix(rawTarget) {
  let target = String(rawTarget ?? '');
  let lineSuffix = '';

  const hashMatch = target.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    lineSuffix = hashMatch[2] ? `:${hashMatch[1]}-${hashMatch[2]}` : `:${hashMatch[1]}`;
    target = target.slice(0, hashMatch.index);
    return { pathPart: target, lineSuffix };
  }

  const colonMatch = target.match(/:(\d+(?:-\d+)?)(?::\d+)?$/);
  if (colonMatch && !/^[a-z][a-z0-9+.-]*:\/\//i.test(target.slice(0, colonMatch.index + 1))) {
    lineSuffix = `:${colonMatch[1]}`;
    target = target.slice(0, colonMatch.index);
  }
  return { pathPart: target, lineSuffix };
}

function parseFileTarget(rawTarget, projectDir) {
  const trimmed = String(rawTarget ?? '').trim();
  if (!trimmed) return null;

  let isLocalFile = false;
  let withoutScheme = trimmed;

  if (/^file:\/\//i.test(trimmed)) {
    isLocalFile = true;
    withoutScheme = trimmed.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:[\\/]/.test(withoutScheme)) {
      withoutScheme = withoutScheme.slice(1);
    }
  } else if (/^(?:vscode|vscode-insiders|cursor):\/\/file\//i.test(trimmed)) {
    isLocalFile = true;
    withoutScheme = trimmed.replace(/^(?:vscode|vscode-insiders|cursor):\/\/file\//i, '');
    if (/^\/[A-Za-z]:[\\/]/.test(withoutScheme)) {
      withoutScheme = withoutScheme.slice(1);
    }
  } else if (/^(?:\.\.?[\\/]|\/|[A-Za-z]:[\\/])/.test(trimmed)) {
    isLocalFile = true;
  } else if (
    !/^[a-z][a-z0-9+.-]*:/i.test(trimmed)
    && (
      /[\\/]/.test(trimmed)
      || /#L\d+/i.test(trimmed)
      || /\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?$/.test(trimmed)
    )
  ) {
    isLocalFile = true;
  }

  if (!isLocalFile) return null;

  const { pathPart, lineSuffix } = extractLineSuffix(withoutScheme);
  const decoded = safeDecodeUri(pathPart).replace(/#.*$/, '');
  const normalized = normalizeSlashes(decoded);
  if (!normalized) return null;

  const shortened = shortenProjectPath(normalized, projectDir);
  const segments = normalized.split('/').filter(Boolean);
  const basename = segments.length ? segments[segments.length - 1] : normalized;
  const isRelative = shortened !== normalized || !/^(?:\/|[A-Za-z]:\/)/.test(shortened);
  const displayPath = isRelative ? shortened : basename;

  return {
    normalized,
    shortened,
    basename,
    displayPath,
    lineSuffix,
  };
}

function looksLikeFileLabel(label, parsed) {
  const clean = String(label ?? '').trim();
  if (!clean) return false;
  const cleanNorm = normalizeSlashes(clean);
  if (
    cleanNorm === parsed.basename
    || cleanNorm === parsed.shortened
    || cleanNorm === parsed.displayPath
    || cleanNorm === parsed.normalized
  ) {
    return true;
  }
  if (cleanNorm.startsWith(`${parsed.basename}:`) || cleanNorm.startsWith(`${parsed.basename}#`)) {
    return true;
  }
  if (!/\s/.test(cleanNorm) && (/[\\/]/.test(cleanNorm) || /\.[A-Za-z0-9]{1,8}(?:(?::|#L?)\d+(?:-\d+)?)?$/i.test(cleanNorm))) {
    return true;
  }
  return false;
}

function appendLineSuffixIfMissing(label, lineSuffix) {
  if (!lineSuffix) return label;
  if (/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/i.test(label)) return label;
  return `${label}${lineSuffix}`;
}

function formatFileReference(rawLabel, parsed, projectDir) {
  const cleanLabel = replaceProjectRootInText(String(rawLabel ?? '').trim(), projectDir);
  const normalizedLabel = cleanLabel ? normalizeSlashes(cleanLabel) : '';
  if (!normalizedLabel || looksLikeFileLabel(cleanLabel, parsed)) {
    const base = normalizedLabel || parsed.displayPath;
    const display = appendLineSuffixIfMissing(base, parsed.lineSuffix);
    return `<code>${escapeHtml(display)}</code>`;
  }
  const ref = `${parsed.displayPath}${parsed.lineSuffix}`;
  return `${escapeHtml(cleanLabel)} (<code>${escapeHtml(ref)}</code>)`;
}

function formatInlineMarkdown(text, options = undefined) {
  const projectDir = options?.projectDir;
  const atoms = [];
  const pushAtom = (html, raw = '') => {
    const token = `\x00ATOM${atoms.length}\x00`;
    atoms.push({ html, raw });
    return token;
  };

  let out = String(text ?? '');

  // 1. Extract inline code spans first so special chars inside code are protected
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    const cleaned = replaceProjectRootInText(code, projectDir);
    return pushAtom(`<code>${escapeHtml(cleaned)}</code>`, cleaned);
  });

  const unwrapAtomsToRaw = value => String(value ?? '').replace(/\x00ATOM(\d+)\x00/g, (_, idx) => {
    const atom = atoms[Number(idx)];
    return atom ? (atom.raw || stripHtmlToPlainText(atom.html)) : '';
  });

  // 2. Markdown links [label](target) — supports balanced parens in target
  out = out.replace(/\[([^\]]+)\]\(((?:\([^()\s]*\)|[^()\s])+)\)/g, (full, label, target) => {
    if (/^(?:https?|tg):\/\//i.test(target) || /^mailto:/i.test(target)) {
      const hasAtom = /\x00ATOM\d+\x00/.test(label);
      const renderedLabel = hasAtom
        ? escapeHtml(label).replace(/\x00ATOM(\d+)\x00/g, (_, idx) => atoms[Number(idx)]?.html ?? '')
        : escapeHtml(label);
      return pushAtom(`<a href="${escapeAttr(target)}">${renderedLabel}</a>`, unwrapAtomsToRaw(label));
    }

    const parsedFile = parseFileTarget(target, projectDir);
    if (parsedFile) {
      const rawLabel = unwrapAtomsToRaw(label);
      return pushAtom(formatFileReference(rawLabel, parsedFile, projectDir), rawLabel);
    }

    if (/^(?:conversation|sidecar):\/\//i.test(target)) {
      const rawLabel = unwrapAtomsToRaw(label);
      return pushAtom(`<b>${escapeHtml(rawLabel)}</b>`, rawLabel);
    }

    return full;
  });

  // 3. Bare file:// URLs outside markdown links
  out = out.replace(/file:\/\/\/[^\s<>)"'`]+/gi, match => {
    const trailing = match.match(/[.,;!?]+$/)?.[0] || '';
    const cleanUrl = trailing ? match.slice(0, -trailing.length) : match;
    const parsedFile = parseFileTarget(cleanUrl, projectDir);
    if (!parsedFile) return match;
    const ref = `${parsedFile.displayPath}${parsedFile.lineSuffix}`;
    return `${pushAtom(`<code>${escapeHtml(ref)}</code>`, ref)}${trailing}`;
  });

  // 4. Shorten bare absolute paths inside the current project
  if (projectDir) {
    out = replaceProjectRootInText(out, projectDir);
  }

  // 5. Escape HTML in remaining prose
  out = escapeHtml(out);

  // 6. Bold **text** and __text__
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  out = out.replace(/(^|[\s(])__([^_\n]+)__(?=$|[\s).,!?:;])/g, '$1<b>$2</b>');

  // 7. Strikethrough ~~text~~
  out = out.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');

  // 8. Italic *text* and _text_ (avoid matching inside words, snake_case, or list markers)
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<i>$2</i>');
  out = out.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/g, '$1<i>$2</i>');

  // 9. Restore protected inline atoms
  out = out.replace(/\x00ATOM(\d+)\x00/g, (_, idx) => atoms[Number(idx)]?.html ?? '');

  return out;
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(trimmed);
}

function splitTableCells(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function formatTableBlock(headerLine, bodyLines, options) {
  const headers = splitTableCells(headerLine);
  const rows = bodyLines.map(splitTableCells);
  const out = [];

  for (const cells of rows) {
    if (!cells.some(Boolean)) continue;
    const first = formatInlineMarkdown(cells[0] || '', options);
    if (headers.length <= 2) {
      const second = formatInlineMarkdown(cells[1] || '', options);
      out.push(second ? `• <b>${first}</b>: ${second}` : `• <b>${first}</b>`);
      continue;
    }
    out.push(`• <b>${first}</b>`);
    for (let col = 1; col < Math.max(headers.length, cells.length); col += 1) {
      const rawVal = cells[col] || '';
      if (!rawVal) continue;
      const val = formatInlineMarkdown(rawVal, options);
      const label = headers[col] ? `${escapeHtml(headers[col])}: ` : '';
      out.push(`  ◦ ${label}${val}`);
    }
  }

  return out.join('\n');
}

function formatMarkdownBlocks(text, options = undefined) {
  const lines = String(text ?? '').split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // GFM pipe tables
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const bodyLines = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
        bodyLines.push(lines[j]);
        j += 1;
      }
      if (bodyLines.length > 0) {
        out.push(formatTableBlock(line, bodyLines, options));
        i = j;
        continue;
      }
    }

    // Blockquotes (> ...)
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      let j = i;
      while (j < lines.length && /^\s*>\s?/.test(lines[j])) {
        quoteLines.push(formatInlineMarkdown(lines[j].replace(/^\s*>\s?/, ''), options));
        j += 1;
      }
      out.push(`<blockquote>${quoteLines.join('\n')}</blockquote>`);
      i = j;
      continue;
    }

    // Horizontal rules (---, ***, ___)
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      out.push('──────────');
      i += 1;
      continue;
    }

    // Headings (# ... )
    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      out.push(`<b>${formatInlineMarkdown(headingMatch[1], options)}</b>`);
      i += 1;
      continue;
    }

    // Task lists (- [x] / - [ ])
    const taskMatch = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (taskMatch) {
      const indent = taskMatch[1].length >= 2 ? '  ' : '';
      const mark = taskMatch[2].toLowerCase() === 'x' ? '☑' : '☐';
      out.push(`${indent}${mark} ${formatInlineMarkdown(taskMatch[3], options)}`);
      i += 1;
      continue;
    }

    // Unordered bullet lists (- / * / +)
    const bulletMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (bulletMatch) {
      const spaces = bulletMatch[1].length;
      const prefix = spaces >= 4 ? '    ▪ ' : spaces >= 2 ? '  ◦ ' : '• ';
      out.push(`${prefix}${formatInlineMarkdown(bulletMatch[2], options)}`);
      i += 1;
      continue;
    }

    out.push(formatInlineMarkdown(line, options));
    i += 1;
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

function markdownToTelegramHtml(markdown, options = undefined) {
  const source = String(markdown ?? '').replace(/\r\n/g, '\n');
  if (!source) return '';
  const parts = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;

  while ((match = fenceRegex.exec(source)) !== null) {
    if (match.index > lastIndex) {
      parts.push(formatMarkdownBlocks(source.slice(lastIndex, match.index), options));
    }
    const code = match[2].replace(/\n$/, '');
    parts.push(`<pre><code>${escapeHtml(code)}</code></pre>`);
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < source.length) {
    parts.push(formatMarkdownBlocks(source.slice(lastIndex), options));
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

function splitMarkdownForTelegram(markdown, maxLength = MAX_TELEGRAM_LENGTH, options = undefined) {
  const rawChunks = splitPlainText(markdown, Math.min(maxLength, 3200));
  return rawChunks.map(chunk => {
    const html = markdownToTelegramHtml(chunk, options);
    if (html.length <= 4096) return { text: html, parseMode: 'HTML' };
    return { text: stripHtmlToPlainText(html).slice(0, 4096), parseMode: undefined };
  });
}

function formatStreamingPreviewHtml(text, options = undefined) {
  let snippet = String(text ?? '').replace(/\r\n/g, '\n');
  if (snippet.length > 3400) {
    snippet = `...\n${snippet.slice(-3300)}`;
  }
  const fenceCount = (snippet.match(/```/g) || []).length;
  if (fenceCount % 2 === 1) {
    snippet = `${snippet}\n\`\`\``;
  }
  const html = markdownToTelegramHtml(snippet, options);
  if (html.length <= 3600) return html;
  return escapeHtml(stripHtmlToPlainText(html).slice(-3500));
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

function formatPlanReviewMessage(review) {
  if (!review) return '📋 <b>Revisão de plano</b>';
  const statusLabels = {
    pending: '⏳ Aguardando revisão',
    approved: '✅ Plano aprovado',
    'changes-requested': '✏️ Ajustes solicitados',
    cancelled: '❌ Revisão cancelada',
  };
  const sourceLabels = {
    workflow: 'Workflow',
    openspec: 'OpenSpec',
    chat: 'Chat',
  };
  const docs = Array.isArray(review.documents) ? review.documents : [];
  let totalTasks = 0;
  let approvedTasks = 0;
  let rejectedTasks = 0;
  for (const doc of docs) {
    for (const task of doc.tasks ?? []) {
      totalTasks += 1;
      const st = review.taskApprovals?.[task.id] ?? 'pending';
      if (st === 'approved') approvedTasks += 1;
      else if (st === 'rejected') rejectedTasks += 1;
    }
  }
  const lines = [
    `📋 <b>${escapeHtml(review.title || 'Revisão de plano')}</b> (Rodada ${review.revision || 1})`,
    `Status: <b>${statusLabels[review.status] || escapeHtml(review.status)}</b>${review.decidedBy ? ` (${review.decidedBy === 'telegram' ? 'Telegram' : 'Desktop'})` : ''}`,
    `Origem: ${sourceLabels[review.source] || escapeHtml(review.source || 'Chat')}${review.openspecChange?.changeName ? ` · <code>${escapeHtml(review.openspecChange.changeName)}</code>` : ''}`,
  ];
  if (review.openspecChanges?.length > 1) {
    lines.push(`Especificações: ${review.openspecChanges.map(change => `<code>${escapeHtml(change.relativePath)}</code>`).join(', ')}`);
    if (review.firstOpenSpec) lines.push(`Executar primeiro: <code>${escapeHtml(review.firstOpenSpec)}</code>`);
  } else if (docs.length) {
    lines.push(`Documentos: ${docs.map(doc => `<code>${escapeHtml(doc.name)}</code>`).join(', ')}`);
  }
  if (totalTasks > 0) {
    lines.push(`Tarefas: <b>${approvedTasks}/${totalTasks}</b> aprovadas${rejectedTasks ? ` · ${rejectedTasks} rejeitadas` : ''}`);
  }
  if (review.comments?.length) {
    lines.push(`Anotações: <b>${review.comments.length}</b> comentário(s)`);
  }
  const previewSource = docs[0]?.content ? String(docs[0].content).trim() : '';
  if (previewSource) {
    const snippet = previewSource.length > 900 ? `${previewSource.slice(0, 900)}…` : previewSource;
    lines.push(`<pre><code>${escapeHtml(snippet)}</code></pre>`);
  }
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
  stripHtmlToPlainText,
  markdownToTelegramHtml,
  splitPlainText,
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
