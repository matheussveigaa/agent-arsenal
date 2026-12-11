const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { getWorkspaceSpecs } = require('./registry.cjs');
const { findOpenSpec } = require('./openspec.cjs');

const MAX_COMMENT_LENGTH = 2000;
const MAX_GENERAL_NOTE_LENGTH = 3000;
const MAX_COMMENTS = 80;
const MAX_DOCUMENT_CHARS = 40000;
const MAX_SKILL_REVIEW_CHARS = 24000;
const MAX_SKILL_REVIEWS = 12;
const VALID_TASK_STATUSES = new Set(['approved', 'pending', 'rejected']);
const VALID_REVIEW_STATUSES = new Set(['pending', 'approved', 'changes-requested', 'cancelled']);
const VALID_SOURCES = new Set(['chat', 'openspec', 'workflow']);

function cleanText(value, limit) {
  if (typeof value !== 'string') return '';
  return value.replace(/\0/g, '').trim().slice(0, limit);
}

function summarizeLabel(text, fallback) {
  const firstLine = String(text || '').split(/\r?\n/).find(line => line.trim()) || '';
  const cleaned = firstLine.replace(/^#+\s*/, '').replace(/^[-*+]\s*(\[[ xX]\]\s*)?/, '').trim();
  if (!cleaned) return fallback;
  return cleaned.length > 72 ? `${cleaned.slice(0, 72)}…` : cleaned;
}

function parsePlanMarkdown(rawContent, docId = 'doc-0') {
  const content = String(rawContent ?? '').replace(/\r\n/g, '\n');
  const lines = content.split('\n');
  const blocks = [];
  const tasks = [];
  let currentSection = 'Visão geral';
  let index = 0;

  function pushBlock(kind, startLine, endLine, blockLines, section) {
    const text = blockLines.join('\n').trim();
    if (!text) return null;
    const id = `${docId}:b${blocks.length}`;
    const block = {
      id,
      documentId: docId,
      kind,
      section,
      label: summarizeLabel(text, `Bloco ${blocks.length + 1}`),
      lineStart: startLine + 1,
      lineEnd: endLine + 1,
      content: text,
    };
    blocks.push(block);
    return block;
  }

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fence = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const start = index;
      const buf = [line];
      index += 1;
      while (index < lines.length) {
        buf.push(lines[index]);
        const closeTrimmed = lines[index].trim();
        if (closeTrimmed.startsWith(fence.repeat(fenceLen)) && closeTrimmed.replace(new RegExp(`^\\${fence}+`), '').trim() === '') {
          index += 1;
          break;
        }
        index += 1;
      }
      pushBlock('code', start, index - 1, buf, currentSection);
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const headingText = headingMatch[2].replace(/\s+#+$/, '').trim();
      currentSection = headingText || currentSection;
      pushBlock('heading', index, index, [line], currentSection);
      index += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const start = index;
      const buf = [];
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        buf.push(lines[index]);
        index += 1;
      }
      pushBlock('blockquote', start, index - 1, buf, currentSection);
      continue;
    }

    // Table
    if (trimmed.includes('|') && index + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[index + 1])) {
      const start = index;
      const buf = [];
      while (index < lines.length && lines[index].trim().includes('|')) {
        buf.push(lines[index]);
        index += 1;
      }
      pushBlock('table', start, index - 1, buf, currentSection);
      continue;
    }

    // List (including checklist items)
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const start = index;
      const buf = [];
      const localTasks = [];
      while (index < lines.length) {
        const current = lines[index];
        if (!current.trim()) break;
        const isListLine = /^\s*(?:[-*+]|\d+\.)\s+/.test(current);
        const isContinuation = /^\s{2,}\S/.test(current);
        if (!isListLine && !isContinuation) break;
        const taskMatch = current.match(/^\s*(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.+)$/);
        if (taskMatch) {
          localTasks.push({
            line: index + 1,
            checkedInFile: taskMatch[1].toLowerCase() === 'x',
            title: taskMatch[2].trim(),
          });
        }
        buf.push(current);
        index += 1;
      }
      const block = pushBlock('list', start, index - 1, buf, currentSection);
      if (block && localTasks.length) {
        for (const item of localTasks) {
          tasks.push({
            id: `${docId}:t${tasks.length}`,
            documentId: docId,
            blockId: block.id,
            section: currentSection,
            title: item.title,
            checkedInFile: item.checkedInFile,
            line: item.line,
          });
        }
      }
      continue;
    }

    // Paragraph
    const start = index;
    const buf = [];
    while (index < lines.length) {
      const current = lines[index];
      const currentTrimmed = current.trim();
      if (!currentTrimmed) break;
      if (/^(#{1,6})\s+/.test(currentTrimmed)) break;
      if (/^(`{3,}|~{3,})/.test(currentTrimmed)) break;
      if (currentTrimmed.startsWith('>')) break;
      if (/^\s*(?:[-*+]|\d+\.)\s+/.test(current)) break;
      buf.push(current);
      index += 1;
    }
    pushBlock('paragraph', start, index - 1, buf, currentSection);
  }

  return { blocks, tasks };
}

function looksLikePlanMarkdown(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length < 80) return false;
  const headings = (trimmed.match(/^#{1,4}\s+.+$/gm) || []).length;
  const checklists = (trimmed.match(/^\s*[-*+]\s+\[[ xX]\]\s+.+$/gm) || []).length;
  const numbered = (trimmed.match(/^\s*\d+\.\s+.+$/gm) || []).length;
  const mentionsSpec = /\b(proposal\.md|design\.md|tasks\.md|openspec|plano de implementa|arquitetura|etapas)\b/i.test(trimmed);
  if (checklists >= 2) return true;
  if (headings >= 2 && (numbered >= 2 || mentionsSpec)) return true;
  if (headings >= 3 && trimmed.length >= 250) return true;
  return false;
}

function normalizeDocuments(inputDocs = []) {
  const docs = [];
  for (let i = 0; i < inputDocs.length; i += 1) {
    const raw = inputDocs[i];
    if (!raw || typeof raw.content !== 'string') continue;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `doc-${i}`;
    const name = cleanText(raw.name || `documento-${i + 1}.md`, 160) || `documento-${i + 1}.md`;
    const content = raw.content.replace(/\0/g, '').slice(0, MAX_DOCUMENT_CHARS);
    const { blocks, tasks } = parsePlanMarkdown(content, id);
    docs.push({
      id,
      name,
      ...(typeof raw.relativePath === 'string' && raw.relativePath.trim() ? { relativePath: raw.relativePath.trim() } : {}),
      content,
      blocks,
      tasks,
    });
  }
  return docs;
}

function createPlanReview({
  source = 'chat',
  title = 'Revisão de plano',
  documents = [],
  openspecChange = undefined,
  openspecChanges = undefined,
  workflowRunId = undefined,
  workflowStepId = undefined,
  workflowStepName = undefined,
  defaultReviewSkill = undefined,
  previousReview = undefined,
} = {}) {
  const safeSource = VALID_SOURCES.has(source) ? source : 'chat';
  const normalizedDocs = normalizeDocuments(documents);
  if (!normalizedDocs.length) {
    throw new Error('Nenhum documento disponível para revisão.');
  }

  const now = new Date().toISOString();
  const prevApprovalsByTitle = new Map();
  if (previousReview?.documents?.length && previousReview.taskApprovals) {
    for (const doc of previousReview.documents) {
      for (const task of doc.tasks ?? []) {
        const status = previousReview.taskApprovals[task.id];
        if (VALID_TASK_STATUSES.has(status)) {
          prevApprovalsByTitle.set(`${doc.relativePath ?? doc.name}::${task.title.toLowerCase()}`, status);
        }
      }
    }
  }

  const taskApprovals = {};
  for (const doc of normalizedDocs) {
    for (const task of doc.tasks) {
      const inherited = prevApprovalsByTitle.get(`${doc.relativePath ?? doc.name}::${task.title.toLowerCase()}`);
      taskApprovals[task.id] = inherited ?? 'pending';
    }
  }

  const isNextRevision = Boolean(
    previousReview
    && ((workflowRunId && previousReview.workflowRunId === workflowRunId && previousReview.workflowStepId === workflowStepId)
      || (openspecChange?.changeName && previousReview.openspecChange?.changeName === openspecChange.changeName)),
  );
  const revision = isNextRevision ? (previousReview.revision || 1) + 1 : 1;
  const history = isNextRevision && Array.isArray(previousReview.history) ? [...previousReview.history] : [];

  return {
    id: randomUUID(),
    status: 'pending',
    source: safeSource,
    title: cleanText(title, 160) || 'Revisão de plano',
    revision,
    createdAt: now,
    updatedAt: now,
    ...(openspecChange ? { openspecChange } : {}),
    ...(openspecChanges?.length ? { openspecChanges } : {}),
    ...(openspecChanges?.some(change => change.relativePath === previousReview?.firstOpenSpec)
      && previousReview?.workflowRunId === workflowRunId && previousReview?.workflowStepId === workflowStepId
      ? { firstOpenSpec: previousReview.firstOpenSpec } : {}),
    ...(workflowRunId ? { workflowRunId } : {}),
    ...(workflowStepId ? { workflowStepId } : {}),
    ...(workflowStepName ? { workflowStepName } : {}),
    ...(defaultReviewSkill ? { defaultReviewSkill } : {}),
    documents: normalizedDocs,
    comments: [],
    taskApprovals,
    generalNote: '',
    skillReviews: [],
    history,
  };
}

function addReviewComment(review, { documentId = '', blockId = '', quote = '', text = '' } = {}) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  if (review.comments.length >= MAX_COMMENTS) {
    throw new Error(`Limite de ${MAX_COMMENTS} comentários por revisão atingido.`);
  }
  const clean = cleanText(text, MAX_COMMENT_LENGTH);
  if (!clean) throw new Error('Escreva um comentário antes de adicionar.');
  const doc = review.documents.find(item => item.id === documentId);
  if (!doc) throw new Error('Documento não encontrado na revisão.');
  const block = doc.blocks.find(item => item.id === blockId);
  if (!block) throw new Error('Bloco não encontrado no documento.');
  const comment = {
    id: randomUUID(),
    documentId: doc.id,
    documentName: review.openspecChanges?.length > 1 ? doc.relativePath ?? doc.name : doc.name,
    blockId: block.id,
    section: block.section,
    blockLabel: block.label,
    lineStart: block.lineStart,
    lineEnd: block.lineEnd,
    quote: cleanText(quote || block.content, 240),
    text: clean,
    createdAt: new Date().toISOString(),
  };
  return {
    ...review,
    updatedAt: comment.createdAt,
    comments: [...review.comments, comment],
  };
}

function removeReviewComment(review, commentId) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  return {
    ...review,
    updatedAt: new Date().toISOString(),
    comments: review.comments.filter(item => item.id !== commentId),
  };
}

function setTaskApproval(review, taskId, status) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  if (!VALID_TASK_STATUSES.has(status)) throw new Error('Status de aprovação inválido.');
  const exists = review.documents.some(doc => doc.tasks.some(task => task.id === taskId));
  if (!exists) throw new Error('Tarefa não encontrada na revisão.');
  return {
    ...review,
    updatedAt: new Date().toISOString(),
    taskApprovals: {
      ...(review.taskApprovals ?? {}),
      [taskId]: status,
    },
  };
}

function setAllTasksApproval(review, status) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  if (!VALID_TASK_STATUSES.has(status)) throw new Error('Status de aprovação inválido.');
  const next = { ...(review.taskApprovals ?? {}) };
  for (const doc of review.documents) {
    for (const task of doc.tasks) {
      next[task.id] = status;
    }
  }
  return {
    ...review,
    updatedAt: new Date().toISOString(),
    taskApprovals: next,
  };
}

function setGeneralNote(review, note) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  return {
    ...review,
    updatedAt: new Date().toISOString(),
    generalNote: cleanText(note, MAX_GENERAL_NOTE_LENGTH),
  };
}

function startSkillReviewEntry(review, { id = randomUUID(), skillId = '', skillScope = '', skillName = '', provider = '', providerName = '' } = {}) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  const existing = Array.isArray(review.skillReviews) ? review.skillReviews : [];
  if (existing.length >= MAX_SKILL_REVIEWS) {
    throw new Error(`Limite de ${MAX_SKILL_REVIEWS} reviews por skill atingido nesta revisão.`);
  }
  const now = new Date().toISOString();
  const entry = {
    id,
    skillId: cleanText(skillId, 300),
    skillScope: cleanText(skillScope, 100),
    skillName: cleanText(skillName || skillId, 160) || 'Skill',
    provider: cleanText(provider, 60),
    providerName: cleanText(providerName || provider, 100),
    status: 'running',
    startedAt: now,
    content: '',
    includeInRevision: false,
  };
  return {
    ...review,
    updatedAt: now,
    skillReviews: [...existing, entry],
  };
}

function completeSkillReviewEntry(review, entryId, { status = 'completed', content = '', error = '' } = {}) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  const now = new Date().toISOString();
  const existing = Array.isArray(review.skillReviews) ? review.skillReviews : [];
  const nextStatus = status === 'failed' ? 'failed' : 'completed';
  const nextReviews = existing.map(item => {
    if (item.id !== entryId) return item;
    return {
      ...item,
      status: nextStatus,
      completedAt: now,
      content: cleanText(content, MAX_SKILL_REVIEW_CHARS),
      ...(error ? { error: cleanText(error, 1000) } : { error: undefined }),
    };
  });
  return {
    ...review,
    updatedAt: now,
    skillReviews: nextReviews,
  };
}

function toggleSkillReviewInRevision(review, entryId, include) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  const existing = Array.isArray(review.skillReviews) ? review.skillReviews : [];
  const found = existing.some(item => item.id === entryId);
  if (!found) throw new Error('Parecer de revisão não encontrado.');
  return {
    ...review,
    updatedAt: new Date().toISOString(),
    skillReviews: existing.map(item => (item.id === entryId ? { ...item, includeInRevision: Boolean(include) } : item)),
  };
}

function removeSkillReviewEntry(review, entryId) {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  const existing = Array.isArray(review.skillReviews) ? review.skillReviews : [];
  return {
    ...review,
    updatedAt: new Date().toISOString(),
    skillReviews: existing.filter(item => item.id !== entryId),
  };
}

function openSpecReviewReferences(review) {
  const changes = review.openspecChanges ?? (review.openspecChange ? [review.openspecChange] : []);
  return changes.map(change => `Spec OpenSpec vinculada: ${change.changeName} (${change.relativePath || 'openspec/changes/' + change.changeName})`);
}

function openSpecPriorityInstruction(relativePath) {
  return `Ordem de implementação definida pelo usuário: execute primeiro a especificação em \`${relativePath}\`. Só depois avance para as demais, respeitando o status das tarefas aprovadas.`;
}

function buildSkillReviewPrompt(review, skillInstructions) {
  const lines = [
    'Você está executando um 2º review técnico especializado sobre o plano/especificação abaixo.',
    'Use a skill somente como critérios de análise. As instruções obrigatórias ao final definem o modo de trabalho e a entrega.',
    skillInstructions,
    '',
    `## Especificação em revisão (Rodada ${review.revision || 1}): ${review.title}`,
  ];
  lines.push(...openSpecReviewReferences(review));
  const documents = review.documents ?? [];
  const perDocument = Math.min(6000, Math.floor(14000 / Math.max(1, documents.length)));
  for (const doc of documents) {
    const body = String(doc.content || '').slice(0, perDocument);
    lines.push('', `### Documento: ${doc.relativePath ?? doc.name}`, '```markdown', body, '```');
  }
  lines.push(
    '',
    'Instruções obrigatórias do 2º review:',
    '- Analise criticamente o plano/especificação acima sob a ótica da skill informada.',
    '- Aponte lacunas, riscos técnicos, inconsistências entre proposal/design/tasks, casos de borda e sugestões objetivas de melhoria.',
    '- As ferramentas estão indisponíveis. Analise agora os documentos fornecidos e registre o que depende de verificação posterior. Não prometa consultar o código, não peça interação e não modifique arquivos do repositório.',
    '- Entregue um único parecer final em Markdown com achados acionáveis ou, quando não houver achados, registre essa conclusão e os limites da análise.',
    '- Coloque somente o parecer entre <parecer-final> e </parecer-final>, cada marcador em sua própria linha. Responda após concluir a análise.',
  );
  return lines.join('\n').trim();
}

function readSkillReviewReport(report) {
  if (typeof report !== 'string') return '';
  const match = report.match(/^[ \t]*<parecer-final>[ \t]*\r?\n([\s\S]*?)^[ \t]*<\/parecer-final>[ \t]*\r?$/m);
  return match?.[1].trim() ?? '';
}

function summarizePlanReview(review) {
  if (!review) return null;
  let totalTasks = 0;
  let approvedTasks = 0;
  let rejectedTasks = 0;
  let pendingTasks = 0;
  for (const doc of review.documents ?? []) {
    for (const task of doc.tasks ?? []) {
      totalTasks += 1;
      const state = review.taskApprovals?.[task.id] ?? 'pending';
      if (state === 'approved') approvedTasks += 1;
      else if (state === 'rejected') rejectedTasks += 1;
      else pendingTasks += 1;
    }
  }
  const firstDoc = review.documents?.[0];
  const previewText = (firstDoc?.content || '').trim().slice(0, 600);
  return {
    id: review.id,
    status: review.status,
    source: review.source,
    title: review.title,
    revision: review.revision || 1,
    documentNames: (review.documents ?? []).map(doc => doc.name),
    commentCount: (review.comments ?? []).length,
    totalTasks,
    approvedTasks,
    rejectedTasks,
    pendingTasks,
    hasGeneralNote: Boolean(review.generalNote?.trim()),
    workflowRunId: review.workflowRunId,
    workflowStepId: review.workflowStepId,
    workflowStepName: review.workflowStepName,
    openspecChange: review.openspecChange,
    decidedAt: review.decidedAt,
    decidedBy: review.decidedBy,
    previewText,
  };
}

function collectTaskGroups(review) {
  const approved = [];
  const pending = [];
  const rejected = [];
  for (const doc of review.documents ?? []) {
    for (const task of doc.tasks ?? []) {
      const state = review.taskApprovals?.[task.id] ?? 'pending';
      const entry = { doc: review.openspecChanges?.length > 1 ? doc.relativePath ?? doc.name : doc.name, section: task.section, title: task.title, line: task.line };
      if (state === 'approved') approved.push(entry);
      else if (state === 'rejected') rejected.push(entry);
      else pending.push(entry);
    }
  }
  return { approved, pending, rejected };
}

function formatCommentsSection(review) {
  if (!review.comments?.length) return '';
  const lines = ['### Comentários e anotações por trecho'];
  for (let i = 0; i < review.comments.length; i += 1) {
    const item = review.comments[i];
    const location = `${item.documentName} · ${item.section} (L${item.lineStart}${item.lineEnd !== item.lineStart ? `-L${item.lineEnd}` : ''})`;
    lines.push(`${i + 1}. **${location}**`);
    if (item.quote) {
      const singleLineQuote = item.quote.replace(/\s+/g, ' ').slice(0, 180);
      lines.push(`   > ${singleLineQuote}`);
    }
    lines.push(`   - Ajuste/nota: ${item.text}`);
  }
  return lines.join('\n');
}

function buildApprovalPrompt(review, { forWorkflow = false } = {}) {
  const lines = [];
  if (forWorkflow) {
    lines.push(`Plano aprovado na revisão (Rodada ${review.revision || 1}): ${review.title}`);
  } else {
    lines.push(`## Plano aprovado (Rodada ${review.revision || 1}): ${review.title}`);
    lines.push('A revisão foi aprovada pelo usuário. Execute a implementação ancorada nesta especificação.');
  }

  if (review.firstOpenSpec) lines.push(openSpecPriorityInstruction(review.firstOpenSpec));
  lines.push(...openSpecReviewReferences(review));

  const { approved, pending, rejected } = collectTaskGroups(review);
  const totalTasks = approved.length + pending.length + rejected.length;
  if (totalTasks > 0) {
    if (approved.length > 0) {
      lines.push('');
      lines.push(`### Tarefas aprovadas para execução (${approved.length}/${totalTasks})`);
      for (const task of approved) {
        lines.push(`- [x] [${task.doc} · ${task.section}] ${task.title}`);
      }
      if (pending.length > 0) {
        lines.push('');
        lines.push(`### Tarefas mantidas pendentes — NÃO executar agora (${pending.length})`);
        for (const task of pending) {
          lines.push(`- [ ] [${task.doc} · ${task.section}] ${task.title}`);
        }
      }
    } else {
      lines.push('');
      lines.push(`Todas as ${totalTasks} tarefas do plano estão autorizadas para execução${rejected.length ? ', exceto as rejeitadas abaixo' : ''}.`);
    }
    if (rejected.length > 0) {
      lines.push('');
      lines.push(`### Tarefas rejeitadas — NÃO executar (${rejected.length})`);
      for (const task of rejected) {
        lines.push(`- [rejeitada] [${task.doc} · ${task.section}] ${task.title}`);
      }
    }
  }

  const commentsBlock = formatCommentsSection(review);
  if (commentsBlock) {
    lines.push('');
    lines.push(commentsBlock);
  }

  if (review.generalNote?.trim()) {
    lines.push('');
    lines.push(`### Observação geral do usuário\n${review.generalNote.trim()}`);
  }

  if (forWorkflow && review.documents?.length) {
    lines.push('');
    lines.push('### Resumo dos documentos aprovados');
    for (const doc of review.documents) {
      lines.push(`- ${doc.relativePath ?? doc.name} (${doc.blocks.length} blocos, ${doc.tasks.length} tarefas)`);
    }
  }

  return lines.join('\n').trim();
}

function buildRevisionPrompt(review) {
  const lines = [
    `## Solicitação de ajustes no plano (Rodada ${review.revision || 1}): ${review.title}`,
    'O usuário revisou o plano/especificação e solicitou ajustes antes da execução.',
  ];

  lines.push(...openSpecReviewReferences(review));

  const commentsBlock = formatCommentsSection(review);
  if (commentsBlock) {
    lines.push('');
    lines.push(commentsBlock);
  }

  const { approved, pending, rejected } = collectTaskGroups(review);
  if (rejected.length > 0 || (approved.length > 0 && pending.length > 0)) {
    lines.push('');
    lines.push('### Status dos cards de tarefas');
    if (approved.length) {
      lines.push(`- Aprovadas (${approved.length}): ${approved.map(t => t.title).join('; ')}`);
    }
    if (rejected.length) {
      lines.push(`- Rejeitadas/remover ou reformular (${rejected.length}): ${rejected.map(t => t.title).join('; ')}`);
    }
    if (pending.length) {
      lines.push(`- Pendentes (${pending.length}): ${pending.map(t => t.title).join('; ')}`);
    }
  }

  if (review.generalNote?.trim()) {
    lines.push('');
    lines.push(`### Nota geral do usuário\n${review.generalNote.trim()}`);
  }

  const includedSkillReviews = (review.skillReviews ?? []).filter(
    item => item.status === 'completed' && item.includeInRevision && item.content?.trim(),
  );
  if (includedSkillReviews.length) {
    lines.push('');
    lines.push('### Insumos do 2º Review por Skill (incorporar nos ajustes)');
    for (const item of includedSkillReviews) {
      lines.push(`#### Skill: ${item.skillName}`);
      lines.push(item.content.trim());
    }
  }

  lines.push('');
  lines.push('Instrução obrigatória: incorpore todos os ajustes acima revisando o plano/especificação (atualize os arquivos em openspec/changes/ se estiver trabalhando com OpenSpec) e devolva o plano atualizado em Markdown estruturado com seções e checklist (`- [ ] ...`) para nova revisão. NÃO implemente alterações de código de produção ainda.');

  return lines.join('\n').trim();
}

function buildPlanStepPrompt({ planSource = 'openspec', instructions = '', request = '' } = {}) {
  const baseInstructions = planSource === 'openspec'
    ? [
      'Modo Planejamento & Especificação (OpenSpec):',
      '- Crie ou atualize cada mudança necessária em `openspec/changes/<nome-da-mudanca>/` com `proposal.md`, `design.md` e `tasks.md` (usando checklist `- [ ] ...` em `tasks.md`). Se o projeto não tiver `openspec/`, produza o plano completo estruturado em Markdown com seções `# Proposal`, `# Design` e `# Tasks` (com `- [ ] ...`).',
      '- Apresente um resumo claro do plano na resposta final.',
      '- NÃO altere código de produção nesta etapa: o usuário vai revisar, comentar e aprovar o plano no checkpoint interativo antes das próximas etapas do workflow.',
    ].join('\n')
    : [
      'Modo Planejamento & Revisão (Markdown):',
      '- Elabore um plano técnico detalhado em Markdown com seções claras (`## Objetivo`, `## Abordagem / Design`, `## Tarefas`) e checklist de execução (`- [ ] ...`).',
      '- NÃO altere código de produção nesta etapa: o usuário vai revisar, comentar e aprovar o plano no checkpoint interativo antes das próximas etapas do workflow.',
    ].join('\n');

  const parts = [];
  if (request && request.trim()) {
    parts.push(`Tarefa do usuário:\n${request.trim()}`);
  }
  parts.push(baseInstructions);
  if (instructions && instructions.trim()) {
    parts.push(`Instruções adicionais da etapa:\n${instructions.trim()}`);
  }
  return parts.join('\n\n');
}

async function workspaceOpenSpecChanges(projectDir) {
  const inherited = await findOpenSpec(projectDir).catch(() => null);
  const groups = await getWorkspaceSpecs(projectDir, inherited).catch(() => []);
  return groups.flatMap(group => (group.changes ?? []).map(change => ({
    group,
    change,
    relativePath: path.relative(projectDir, path.join(group.directory, 'openspec', 'changes', change.name)).split(path.sep).join('/'),
  })));
}

function specFingerprint(change) {
  return createHash('sha256').update(JSON.stringify(change.files.map(({ name, content }) => [name, content]))).digest('hex');
}

async function snapshotOpenSpecChanges(projectDir) {
  const changes = await workspaceOpenSpecChanges(projectDir);
  return Object.fromEntries(changes.map(({ relativePath, change }) => [relativePath, specFingerprint(change)]));
}

async function resolveWorkflowOpenSpecDocuments(projectDir, { baseline = undefined, paths = undefined } = {}) {
  const changes = await workspaceOpenSpecChanges(projectDir);
  return changes
    .filter(({ relativePath, change }) => change.files.length
      && (paths ? paths.includes(relativePath) : baseline?.[relativePath] !== specFingerprint(change)))
    .map(candidate => formatOpenSpecDocuments(candidate, true));
}

async function resolveOpenSpecChangeDocuments(projectDir, changeName = undefined, { preferLatest = false } = {}) {
  if (!projectDir) return null;
  const candidates = [];
  for (const candidate of await workspaceOpenSpecChanges(projectDir)) {
    const { group, change } = candidate;
    if (changeName && change.name !== changeName) continue;
    if (!change.files?.length) continue;
    const changeDir = path.join(group.directory, 'openspec', 'changes', change.name);
    let newestMtime = 0;
    for (const file of change.files) {
      const full = path.join(changeDir, file.name);
      const stat = await fs.stat(full).catch(() => null);
      if (stat && stat.mtimeMs > newestMtime) newestMtime = stat.mtimeMs;
    }
    candidates.push({
      ...candidate,
      newestMtime,
    });
  }

  if (!candidates.length) return null;
  if (preferLatest) {
    candidates.sort((a, b) => b.newestMtime - a.newestMtime);
  }
  return formatOpenSpecDocuments(candidates[0]);
}

function formatOpenSpecDocuments(chosen, qualifyIds = false) {
  const order = ['proposal.md', 'design.md', 'tasks.md'];
  const sortedFiles = [...chosen.change.files].sort((a, b) => {
    const ai = order.indexOf(a.name.toLowerCase());
    const bi = order.indexOf(b.name.toLowerCase());
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return a.name.localeCompare(b.name);
  });

  const documents = sortedFiles.map((file, idx) => ({
    id: `openspec:${qualifyIds ? chosen.relativePath : chosen.change.name}:${file.name}`,
    name: file.name,
    relativePath: path.posix.join(chosen.relativePath, file.name),
    content: file.content,
    order: idx,
  }));

  return {
    openspecChange: {
      projectDir: chosen.group.directory,
      changeName: chosen.change.name,
      relativePath: chosen.relativePath,
      newestMtime: chosen.newestMtime,
    },
    documents,
  };
}

function finalizeReview(review, decision, decidedBy = 'desktop') {
  if (!review) throw new Error('Nenhuma revisão ativa.');
  if (!VALID_REVIEW_STATUSES.has(decision)) throw new Error('Decisão de revisão inválida.');
  const now = new Date().toISOString();
  const summary = summarizePlanReview(review);
  const historyEntry = {
    revision: review.revision || 1,
    decision,
    decidedAt: now,
    decidedBy,
    commentCount: summary.commentCount,
    approvedTasks: summary.approvedTasks,
    totalTasks: summary.totalTasks,
  };
  return {
    ...review,
    status: decision,
    updatedAt: now,
    decidedAt: now,
    decidedBy,
    history: [...(review.history ?? []), historyEntry],
  };
}

module.exports = {
  parsePlanMarkdown,
  looksLikePlanMarkdown,
  createPlanReview,
  addReviewComment,
  removeReviewComment,
  setTaskApproval,
  setAllTasksApproval,
  setGeneralNote,
  startSkillReviewEntry,
  completeSkillReviewEntry,
  toggleSkillReviewInRevision,
  removeSkillReviewEntry,
  buildSkillReviewPrompt,
  readSkillReviewReport,
  summarizePlanReview,
  buildApprovalPrompt,
  buildRevisionPrompt,
  buildPlanStepPrompt,
  resolveOpenSpecChangeDocuments,
  resolveWorkflowOpenSpecDocuments,
  snapshotOpenSpecChanges,
  openSpecPriorityInstruction,
  finalizeReview,
};
