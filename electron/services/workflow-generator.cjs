const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const providersMetadata = require('../../shared/providers.json');
const { launchOptions } = require('../providers/models.cjs');
const { resolveOpenSpecChangeDocuments } = require('./plan-review.cjs');
const { validateWorkflow } = require('./workflows.cjs');
const { startWorkflowGeneratorWorker } = require('./workflow-generator-worker.cjs');

const MAX_REQUEST_CHARS = 8000;
const MAX_INSTRUCTIONS_CHARS = 4000;
const MAX_ADJUSTMENT_CHARS = 4000;
const MAX_SOURCE_DOC_CHARS = 24000;
const IGNORED_TREE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'release',
  '.next',
  'coverage',
  'out',
]);

async function collectWorkspaceTree(projectDir, { maxEntries = 120 } = {}) {
  if (!projectDir) return [];
  const entries = [];
  let level1;
  try {
    level1 = await fs.readdir(projectDir, { withFileTypes: true });
  } catch {
    return [];
  }
  level1.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of level1) {
    if (entries.length >= maxEntries) break;
    if (IGNORED_TREE_DIRS.has(entry.name) || entry.name === '.DS_Store') continue;
    if (entry.isDirectory()) {
      entries.push(`${entry.name}/`);
      const subDir = path.join(projectDir, entry.name);
      const level2 = await fs.readdir(subDir, { withFileTypes: true }).catch(() => []);
      level2.sort((a, b) => a.name.localeCompare(b.name));
      let subCount = 0;
      for (const child of level2) {
        if (entries.length >= maxEntries || subCount >= 20) break;
        if (IGNORED_TREE_DIRS.has(child.name) || child.name === '.DS_Store') continue;
        entries.push(`${entry.name}/${child.name}${child.isDirectory() ? '/' : ''}`);
        subCount += 1;
      }
    } else {
      entries.push(entry.name);
    }
  }
  return entries;
}

function cleanInputText(value, limit, errorMessage) {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error(errorMessage);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > limit) throw new Error(errorMessage);
  return trimmed;
}

function cleanOptionalText(value, limit, errorMessage) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.includes('\0')) throw new Error(errorMessage);
  const trimmed = value.trim();
  if (trimmed.length > limit) throw new Error(errorMessage);
  return trimmed;
}

function formatOpenSpecContext(resolved, instructions = '') {
  const parts = [
    `Mudança OpenSpec: ${resolved.openspecChange.changeName} (${resolved.openspecChange.relativePath})`,
  ];
  let budget = MAX_SOURCE_DOC_CHARS;
  for (const doc of resolved.documents ?? []) {
    if (budget <= 0) break;
    const body = String(doc.content ?? '').slice(0, budget);
    budget -= body.length;
    parts.push(`### ${doc.relativePath ?? doc.name}\n\`\`\`markdown\n${body}\n\`\`\``);
  }
  if (instructions) {
    parts.push(`### Instruções adicionais do usuário\n${instructions}`);
  }
  return parts.join('\n\n');
}

function formatPlanContext(plan, instructions = '') {
  if (!plan || typeof plan !== 'object') {
    throw new Error('Dados do plano não informados para geração do workflow.');
  }
  const parts = [];
  if (typeof plan.title === 'string' && plan.title.trim()) {
    parts.push(`Plano: ${plan.title.trim()}`);
  }
  if (plan.openspecChange?.changeName) {
    parts.push(`Spec vinculada: ${plan.openspecChange.changeName}${plan.openspecChange.relativePath ? ` (${plan.openspecChange.relativePath})` : ''}`);
  }
  let budget = MAX_SOURCE_DOC_CHARS;
  const docs = Array.isArray(plan.documents) ? plan.documents : [];
  for (const doc of docs) {
    if (!doc || typeof doc.content !== 'string' || !doc.content.trim() || budget <= 0) continue;
    const body = doc.content.slice(0, budget);
    budget -= body.length;
    parts.push(`### Documento: ${doc.relativePath ?? doc.name ?? 'plano.md'}\n\`\`\`markdown\n${body}\n\`\`\``);
  }
  if (!docs.length && typeof plan.markdown === 'string' && plan.markdown.trim()) {
    parts.push(`### Conteúdo do plano\n\`\`\`markdown\n${plan.markdown.slice(0, MAX_SOURCE_DOC_CHARS)}\n\`\`\``);
  }
  const approved = Array.isArray(plan.approvedTasks) ? plan.approvedTasks.filter(t => typeof t === 'string' && t.trim()) : [];
  const pending = Array.isArray(plan.pendingTasks) ? plan.pendingTasks.filter(t => typeof t === 'string' && t.trim()) : [];
  const rejected = Array.isArray(plan.rejectedTasks) ? plan.rejectedTasks.filter(t => typeof t === 'string' && t.trim()) : [];
  if (approved.length) {
    parts.push(`### Tarefas aprovadas (${approved.length})\n${approved.map(t => `- [x] ${t}`).join('\n')}`);
  }
  if (pending.length) {
    parts.push(`### Tarefas pendentes (${pending.length})\n${pending.map(t => `- [ ] ${t}`).join('\n')}`);
  }
  if (rejected.length) {
    parts.push(`### Tarefas rejeitadas (NÃO incluir)\n${rejected.map(t => `- [rejeitada] ${t}`).join('\n')}`);
  }
  if (typeof plan.generalNote === 'string' && plan.generalNote.trim()) {
    parts.push(`### Observação geral da revisão\n${plan.generalNote.trim()}`);
  }
  if (instructions) {
    parts.push(`### Instruções adicionais do usuário\n${instructions}`);
  }
  const combined = parts.join('\n\n').trim();
  if (!combined || (docs.length === 0 && !String(plan.markdown ?? '').trim() && !approved.length && !pending.length)) {
    throw new Error('O plano informado não possui documentos ou tarefas suficientes para gerar o workflow.');
  }
  return combined;
}

function buildWorkflowGenerationPrompt({
  source,
  sourceContent,
  catalog = [],
  providers = providersMetadata,
  availableProviderIds = [],
  workspaceTree = [],
  previousDraft = undefined,
  adjustmentNote = '',
  previousError = '',
  previousOutput = '',
}) {
  const usableSkills = catalog.filter(skill => skill && skill.usable !== false && skill.instructions !== '');
  const skillSummary = usableSkills.length
    ? usableSkills.map(skill => ({
      id: skill.id,
      scope: skill.scope,
      name: skill.name,
      ...(skill.description ? { description: String(skill.description).slice(0, 160) } : {}),
    }))
    : [];
  const availableSet = new Set(availableProviderIds);
  const providerSummary = Object.values(providers).map(item => ({
    id: item.id,
    displayName: item.displayName,
    available: availableSet.has(item.id),
  }));

  const lines = [
    'Instruções obrigatórias de geração de workflow:',
    '- Você deve projetar um workflow editável para o Agent Arsenal com base na origem e no contexto do projeto abaixo.',
    '- As ferramentas estão desabilitadas. NÃO execute comandos, NÃO tente ler ou alterar arquivos do repositório.',
    '- Entregue um JSON estrito entre os marcadores <workflow-json> e </workflow-json>, cada marcador em sua própria linha.',
    '',
    '### Esquema obrigatório do JSON',
    'Formato raiz: { "summary": "Resumo curto do fluxo gerado", "workflow": { "name": "Nome do workflow", "start": "id-etapa-inicial", "steps": [...] } }',
    'Campos de cada etapa em "steps" (1 a 24 etapas):',
    '- "id": slug único ^[a-zA-Z0-9-]{1,64}$',
    '- "name": nome claro (1 a 100 caracteres)',
    '- "kind": "text" | "skill" | "plan-review"',
    '- "execution": "orchestrator" | "subagent"',
    '- "preferredProvider" (opcional): um dos IDs de provedores registrados (' + Object.keys(providers).join(', ') + ')',
    '- "completionCriteria" (OBRIGATÓRIO em toda etapa): lista com 1 a 10 critérios objetivos e verificáveis (<= 300 chars cada)',
    '- Para kind="text": "text" (instruções da etapa, <= 10000 chars)',
    '- Para kind="skill": "skill": { "id": "...", "scope": "..." } — use APENAS skills existentes no catálogo abaixo',
    '- Para kind="plan-review": "planSource": "openspec" | "markdown", "execution": "orchestrator", opcional "text", opcional "reviewSkill" existente no catálogo e "autoRunReviewSkill": boolean',
    '- Para execution="subagent": opcional "isolateWorktree": boolean e opcional "subagentScope": { "read": ["..."], "write": ["..."] }',
    '- NUNCA inclua "subagentScope" em etapas com execution="orchestrator".',
    '- "transitions": lista de até 10 saídas { "event": "completed" | "failed" | "approved" | "<slug>", "target": "<step-id>" | ":finish" | null, "parallel"?: ["<subagent-id>"], "waitForSubagents"?: boolean, "loop"?: { "maxIterations": 1..50, "onLimit": "<step-id>" | ":finish" | null, "delaySeconds"?: 0..3600 } }',
    '',
    '### Regras estruturais obrigatórias',
    '- Todas as etapas devem ser alcançáveis a partir de "start".',
    '- Todo ciclo no grafo DEVE conter ao menos uma transição com "loop" (maxIterations entre 1 e 50 e onLimit fora do ciclo).',
    '- Destinos em "parallel" devem ser etapas com execution="subagent".',
    '- Em "waitForSubagents": true, "target" NÃO pode ser ancestral de nenhum destino em "parallel" em arestas não-loop nem igual à própria etapa sem loop.',
    '- Use execution="subagent" para tarefas paralelizáveis ou especializadas com escopo claro; use execution="orchestrator" para coordenação, planejamento e consolidação.',
    '',
    '### Provedores suportados',
    JSON.stringify(providerSummary),
    '',
    '### Catálogo de skills utilizáveis',
    skillSummary.length ? JSON.stringify(skillSummary) : 'Nenhuma skill utilizável disponível — use kind="text" ou kind="plan-review".',
  ];

  if (workspaceTree.length) {
    lines.push('', '### Estrutura superficial do workspace', workspaceTree.join('\n'));
  }

  lines.push('', `### Origem (${source})`, sourceContent);

  if (previousDraft) {
    lines.push('', '### Rascunho atual para refinamento', JSON.stringify(previousDraft));
  }
  if (adjustmentNote) {
    lines.push('', '### Ajustes solicitados pelo usuário', adjustmentNote);
  }
  if (previousError) {
    lines.push(
      '',
      '### A tentativa anterior falhou na leitura ou validação',
      `Erro exato: ${previousError}`,
      ...(previousOutput ? [`Trecho devolvido anteriormente:\n${String(previousOutput).slice(0, 1200)}`] : []),
      'Corrija exatamente os problemas apontados acima e devolva o JSON válido entre <workflow-json> e </workflow-json>.',
    );
  }

  lines.push('', 'Responda agora apenas com <workflow-json>...</workflow-json>.');
  return lines.join('\n');
}

function extractWorkflowJsonBlock(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new Error('O provedor não retornou conteúdo para gerar o workflow.');
  }
  const lineTagged = rawText.match(/^[ \t]*<workflow-json>[ \t]*\r?\n([\s\S]*?)^[ \t]*<\/workflow-json>[ \t]*$/m);
  const inlineTagged = lineTagged ?? rawText.match(/<workflow-json>\s*([\s\S]*?)\s*<\/workflow-json>/i);
  if (!inlineTagged) {
    throw new Error('A resposta do provedor não trouxe o bloco <workflow-json>...</workflow-json>.');
  }
  let body = inlineTagged[1].trim();
  const fenced = body.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i);
  if (fenced) body = fenced[1].trim();
  return body;
}

function parseGeneratedWorkflow(rawText, { fallbackId = undefined } = {}) {
  const jsonText = extractWorkflowJsonBlock(rawText);
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw new Error(`JSON inválido retornado pelo provedor: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('O bloco <workflow-json> deve conter um objeto JSON.');
  }
  const rawWorkflow = parsed.workflow && typeof parsed.workflow === 'object' && !Array.isArray(parsed.workflow)
    ? parsed.workflow
    : parsed;
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 500) : '';
  const id = typeof rawWorkflow.id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(rawWorkflow.id)
    ? rawWorkflow.id
    : (fallbackId || randomUUID());
  return {
    rawWorkflow: { ...rawWorkflow, id },
    summary,
  };
}

function validateGeneratedWorkflow(parsed, { catalog = [], availableProviders = [], providers = providersMetadata } = {}) {
  const rawWorkflow = parsed?.rawWorkflow ?? parsed;
  if (!rawWorkflow || typeof rawWorkflow !== 'object' || Array.isArray(rawWorkflow)) {
    throw new Error('Workflow gerado inválido.');
  }
  if (!Array.isArray(rawWorkflow.steps) || !rawWorkflow.steps.length) {
    throw new Error('Inclua de 1 a 24 etapas no workflow.');
  }

  for (const rawStep of rawWorkflow.steps) {
    const stepLabel = typeof rawStep?.name === 'string' && rawStep.name.trim()
      ? rawStep.name.trim()
      : (rawStep?.id || 'Etapa');
    if (rawStep?.subagentScope !== undefined && rawStep?.execution !== 'subagent') {
      throw new Error(`A etapa "${stepLabel}" executa como orquestrador e não pode definir subagentScope.`);
    }
    if (rawStep?.preferredProvider !== undefined
      && (typeof rawStep.preferredProvider !== 'string' || !Object.hasOwn(providers, rawStep.preferredProvider))) {
      throw new Error(`A etapa "${stepLabel}" definiu um provedor preferido inválido: "${String(rawStep?.preferredProvider)}".`);
    }
    if (!Array.isArray(rawStep?.completionCriteria) || rawStep.completionCriteria.length === 0) {
      throw new Error(`A etapa "${stepLabel}" deve definir ao menos 1 critério de conclusão (completionCriteria).`);
    }
  }

  const workflow = validateWorkflow(rawWorkflow);
  const catalogByKey = new Map(catalog.map(item => [JSON.stringify([item.id, item.scope]), item]));
  const availableSet = new Set(availableProviders);
  const warnings = [];

  for (const step of workflow.steps) {
    if (step.kind === 'skill') {
      const match = catalogByKey.get(JSON.stringify([step.skill.id, step.skill.scope]));
      if (!match || !match.usable) {
        throw new Error(`A etapa "${step.name}" referencia a skill ausente ou indisponível "${step.skill.id}" (${step.skill.scope}).`);
      }
      if (step.skill.scope !== 'built-in') {
        warnings.push(`Etapa "${step.name}": utiliza skill externa "${match.name}" (${step.skill.scope}).`);
      }
    }
    if (step.kind === 'plan-review' && step.reviewSkill) {
      const match = catalogByKey.get(JSON.stringify([step.reviewSkill.id, step.reviewSkill.scope]));
      if (!match || !match.usable) {
        throw new Error(`A etapa "${step.name}" referencia a skill de revisão ausente ou indisponível "${step.reviewSkill.id}" (${step.reviewSkill.scope}).`);
      }
    }
    if (step.preferredProvider && !availableSet.has(step.preferredProvider)) {
      const displayName = providers[step.preferredProvider]?.displayName || step.preferredProvider;
      warnings.push(`Etapa "${step.name}": o provedor preferido "${displayName}" não está instalado neste ambiente (usará fallback).`);
    }
  }

  return {
    workflow,
    warnings,
    summary: typeof parsed?.summary === 'string' ? parsed.summary : '',
  };
}

async function generateWorkflow(input = {}, deps = {}) {
  const {
    registry,
    resolveProviderInvocation,
    runWorker = startWorkflowGeneratorWorker,
    providers = providersMetadata,
  } = deps;
  if (typeof resolveProviderInvocation !== 'function') {
    throw new Error('Resolução de provedores indisponível para gerar o workflow.');
  }

  const source = input.source;
  if (!['request', 'openspec', 'plan'].includes(source)) {
    throw new Error('Selecione uma origem válida para gerar o workflow (pedido, OpenSpec ou plano).');
  }
  const projectDir = typeof input.projectDir === 'string' && input.projectDir.trim() ? input.projectDir.trim() : null;
  const instructions = cleanOptionalText(
    input.instructions,
    MAX_INSTRUCTIONS_CHARS,
    `As instruções adicionais devem ter até ${MAX_INSTRUCTIONS_CHARS} caracteres.`,
  );
  const adjustmentNote = input.previousDraft
    ? cleanInputText(
      input.adjustmentNote,
      MAX_ADJUSTMENT_CHARS,
      `Informe os ajustes desejados (1 a ${MAX_ADJUSTMENT_CHARS} caracteres).`,
    )
    : '';

  let sourceContent = '';
  if (source === 'request') {
    const reqText = cleanInputText(
      input.request,
      MAX_REQUEST_CHARS,
      `Descreva o pedido para o workflow (1 a ${MAX_REQUEST_CHARS} caracteres).`,
    );
    sourceContent = instructions ? `${reqText}\n\n### Instruções adicionais\n${instructions}` : reqText;
  } else if (source === 'openspec') {
    if (!projectDir) throw new Error('Selecione um projeto com OpenSpec para gerar o workflow a partir da especificação.');
    const changeName = cleanOptionalText(input.changeName, 200, 'Nome da mudança OpenSpec inválido.');
    const resolved = await resolveOpenSpecChangeDocuments(projectDir, changeName || undefined, { preferLatest: !changeName });
    if (!resolved) throw new Error('Especificação OpenSpec não encontrada neste projeto.');
    sourceContent = formatOpenSpecContext(resolved, instructions);
  } else {
    sourceContent = formatPlanContext(input.plan, instructions);
  }

  const providerId = typeof input.providerId === 'string' && input.providerId.trim()
    ? input.providerId.trim()
    : Object.keys(providers)[0];
  if (!Object.hasOwn(providers, providerId)) {
    throw new Error('Provedor gerador não reconhecido.');
  }
  const invocation = await resolveProviderInvocation(providerId);
  if (!invocation?.driver || !invocation?.command) {
    const displayName = providers[providerId]?.displayName || providerId;
    throw new Error(`${displayName} não está instalado neste ambiente.`);
  }
  const configuration = launchOptions({ model: input.model, effort: input.effort }, invocation.driver.id);

  const [catalog, availableProviders, workspaceTree] = await Promise.all([
    registry ? registry.load(projectDir) : Promise.resolve([]),
    Promise.all(
      Object.keys(providers).map(async id => {
        if (id === providerId) return id;
        const resolved = await resolveProviderInvocation(id).catch(() => null);
        return resolved?.driver && resolved?.command ? id : null;
      }),
    ).then(items => items.filter(Boolean)),
    collectWorkspaceTree(projectDir),
  ]);

  const cwd = projectDir || process.cwd();
  const promptBase = {
    source,
    sourceContent,
    catalog,
    providers,
    availableProviderIds: availableProviders,
    workspaceTree,
    previousDraft: input.previousDraft,
    adjustmentNote,
  };

  let lastError = null;
  let lastRawOutput = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (input.signal?.aborted) {
      throw new Error('Geração de workflow cancelada.');
    }
    const prompt = buildWorkflowGenerationPrompt({
      ...promptBase,
      ...(attempt > 0 ? { previousError: lastError.message, previousOutput: lastRawOutput } : {}),
    });
    const result = await runWorker({
      command: invocation.command,
      prefix: invocation.prefix ?? [],
      driver: invocation.driver,
      cwd,
      prompt,
      configuration,
      signal: input.signal,
    });
    if (result?.aborted || input.signal?.aborted) {
      throw new Error('Geração de workflow cancelada.');
    }
    if (!result || result.exitCode !== 0) {
      throw new Error(
        result?.error
        || `O provedor ${invocation.driver.displayName} falhou ao gerar o workflow (código ${result?.exitCode ?? 1}).`,
      );
    }
    lastRawOutput = result.fullReport ?? result.report ?? '';
    try {
      const parsed = parseGeneratedWorkflow(lastRawOutput, {
        fallbackId: typeof input.previousDraft?.id === 'string' ? input.previousDraft.id : undefined,
      });
      const validated = validateGeneratedWorkflow(parsed, {
        catalog,
        availableProviders,
        providers,
      });
      return {
        ...validated,
        provider: invocation.driver.id,
        model: configuration.model ?? null,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }

  throw new Error(`Não foi possível gerar um workflow válido após nova tentativa: ${lastError?.message || 'erro desconhecido'}`);
}

module.exports = {
  collectWorkspaceTree,
  buildWorkflowGenerationPrompt,
  parseGeneratedWorkflow,
  validateGeneratedWorkflow,
  generateWorkflow,
};
