const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const {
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
  summarizePlanReview,
  buildApprovalPrompt,
  buildRevisionPrompt,
  resolveOpenSpecChangeDocuments,
  resolveWorkflowOpenSpecDocuments,
  snapshotOpenSpecChanges,
  finalizeReview,
} = require('../../electron/services/plan-review.cjs');
const {
  openProjectStorage,
  startRun,
  readPlanReview,
  savePlanReview,
  deleteAgent,
} = require('../../electron/services/contexts.cjs');
const {
  createWorkflowStore,
  validateWorkflow,
  restoreWorkflow,
  prepareWorkflow,
} = require('../../electron/services/workflows.cjs');
const { formatPlanReviewMessage } = require('../../electron/services/telegram-format.cjs');

async function tempDir(t, prefix = 'arsenal-plan-review-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('parsePlanMarkdown extrai blocos comentáveis e cards de tarefas de Markdown e OpenSpec', () => {
  const md = [
    '# Proposta',
    '',
    'Implementar revisão interativa de planos.',
    '',
    '## Tarefas',
    '- [ ] Criar parser de blocos',
    '- [x] Integrar persistência',
    '- [ ] Sincronizar com Telegram',
    '',
    '```js',
    'const ok = true;',
    '```',
  ].join('\n');

  const { blocks, tasks } = parsePlanMarkdown(md, 'tasks');
  assert.ok(blocks.length >= 5);
  assert.equal(tasks.length, 3);
  assert.equal(tasks[0].title, 'Criar parser de blocos');
  assert.equal(tasks[0].section, 'Tarefas');
  assert.equal(tasks[0].checkedInFile, false);
  assert.equal(tasks[1].checkedInFile, true);
  assert.equal(looksLikePlanMarkdown(md), true);
  assert.equal(looksLikePlanMarkdown('ok'), false);
});

test('múltiplos comentários em diferentes documentos são devolvidos em um único turno e cards filtram aprovação', () => {
  let review = createPlanReview({
    source: 'openspec',
    title: 'OpenSpec · auth-flow',
    openspecChange: { projectDir: '/repo', changeName: 'auth-flow', relativePath: 'openspec/changes/auth-flow' },
    documents: [
      { id: 'proposal', name: 'proposal.md', content: '# Proposta\n\nMigrar login para OAuth2.' },
      { id: 'tasks', name: 'tasks.md', content: '# Tarefas\n\n- [ ] Criar endpoint OAuth\n- [ ] Atualizar UI\n- [ ] Migrar banco legado' },
    ],
  });

  const propBlock = review.documents[0].blocks[1];
  const tasksBlock = review.documents[1].blocks[1];
  review = addReviewComment(review, { documentId: 'proposal', blockId: propBlock.id, text: 'Manter suporte a PKCE.' });
  review = addReviewComment(review, { documentId: 'tasks', blockId: tasksBlock.id, text: 'Separar migração em outra PR.' });
  assert.equal(review.comments.length, 2);

  const [t1, t2, t3] = review.documents[1].tasks;
  review = setTaskApproval(review, t1.id, 'approved');
  review = setTaskApproval(review, t2.id, 'pending');
  review = setTaskApproval(review, t3.id, 'rejected');
  review = setGeneralNote(review, 'Focar primeiro no fluxo principal.');

  const revisionPrompt = buildRevisionPrompt(review);
  assert.match(revisionPrompt, /proposal\.md/);
  assert.match(revisionPrompt, /Manter suporte a PKCE\./);
  assert.match(revisionPrompt, /Separar migração em outra PR\./);
  assert.match(revisionPrompt, /Migrar banco legado/);
  assert.match(revisionPrompt, /NÃO implemente alterações de código de produção ainda/i);

  const approvalPrompt = buildApprovalPrompt(review);
  assert.match(approvalPrompt, /Tarefas aprovadas para execução \(1\/3\)/);
  assert.match(approvalPrompt, /Criar endpoint OAuth/);
  assert.match(approvalPrompt, /NÃO executar agora \(1\)/);
  assert.match(approvalPrompt, /Atualizar UI/);
  assert.match(approvalPrompt, /Tarefas rejeitadas/);
  assert.match(approvalPrompt, /Migrar banco legado/);

  // Nova rodada preserva aprovações por título e incrementa revision
  const round2 = createPlanReview({
    source: 'openspec',
    title: 'OpenSpec · auth-flow',
    openspecChange: { projectDir: '/repo', changeName: 'auth-flow' },
    documents: [
      { id: 'tasks', name: 'tasks.md', content: '# Tarefas\n\n- [ ] Criar endpoint OAuth\n- [ ] Nova tarefa' },
    ],
    previousReview: finalizeReview(review, 'changes-requested', 'desktop'),
  });
  assert.equal(round2.revision, 2);
  assert.equal(round2.history.length, 1);
  assert.equal(round2.taskApprovals[round2.documents[0].tasks[0].id], 'approved');
  assert.equal(round2.taskApprovals[round2.documents[0].tasks[1].id], 'pending');

  const cleared = removeReviewComment(review, review.comments[0].id);
  assert.equal(cleared.comments.length, 1);
  const allApproved = setAllTasksApproval(cleared, 'approved');
  assert.equal(summarizePlanReview(allApproved).approvedTasks, 3);
});

test('estado da revisão persiste no contexto da sessão e é limpo ao excluir a sessão', async t => {
  const root = await tempDir(t, 'arsenal-ctx-review-');
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(project, { recursive: true });

  const storage = await openProjectStorage(profile, project);
  const sessionId = randomUUID();
  const run = await startRun(storage, 'geral', {
    id: sessionId,
    agent: 'Claude Code',
    driver: 'claude',
    mode: 'interactive',
    integrated: true,
    task: 'Planejar spec',
  });

  const review = createPlanReview({
    source: 'chat',
    title: 'Plano de teste',
    documents: [{ id: 'plan', name: 'plano.md', content: '# Plano\n\n- [ ] Passo 1\n- [ ] Passo 2' }],
  });
  const approved = setTaskApproval(review, review.documents[0].tasks[0].id, 'approved');
  await run.planReview(approved);

  const loaded = await readPlanReview(storage, 'geral', sessionId);
  assert.equal(loaded.id, approved.id);
  assert.equal(loaded.taskApprovals[approved.documents[0].tasks[0].id], 'approved');

  const finalized = finalizeReview(loaded, 'approved', 'telegram');
  await savePlanReview(storage, 'geral', sessionId, finalized);
  const reloaded = await readPlanReview(storage, 'geral', sessionId);
  assert.equal(reloaded.status, 'approved');
  assert.equal(reloaded.decidedBy, 'telegram');

  await deleteAgent(storage, 'geral', sessionId);
  const afterDelete = await readPlanReview(storage, 'geral', sessionId);
  assert.equal(afterDelete, null);
});

test('resolveOpenSpecChangeDocuments carrega proposal.md, design.md e tasks.md em ordem', async t => {
  const project = await tempDir(t, 'arsenal-openspec-docs-');
  const changeDir = path.join(project, 'openspec', 'changes', 'feature-review');
  await fs.mkdir(changeDir, { recursive: true });
  await fs.writeFile(path.join(changeDir, 'tasks.md'), '# Tasks\n- [ ] Task A\n', 'utf8');
  await fs.writeFile(path.join(changeDir, 'proposal.md'), '# Proposal\nMotivação.\n', 'utf8');
  await fs.writeFile(path.join(changeDir, 'design.md'), '# Design\nArquitetura.\n', 'utf8');

  const resolved = await resolveOpenSpecChangeDocuments(project, 'feature-review');
  assert.ok(resolved);
  assert.equal(resolved.openspecChange.changeName, 'feature-review');
  assert.deepEqual(resolved.documents.map(d => d.name), ['proposal.md', 'design.md', 'tasks.md']);
});

test('snapshot distingue specs de mesmo nome e ignora mudanças OpenSpec intactas', async t => {
  const project = await tempDir(t);
  async function writeSpec(module, name, text) {
    const change = path.join(project, module, 'openspec', 'changes', name);
    await fs.mkdir(change, { recursive: true });
    await fs.writeFile(path.join(change, 'tasks.md'), `# Tarefas\n- [ ] ${text}\n`);
  }
  await writeSpec('frontend', 'existente', 'Ignorar');
  await writeSpec('backend', 'mesmo-nome', 'Antes');
  const baseline = await snapshotOpenSpecChanges(project);
  assert.deepEqual(await resolveWorkflowOpenSpecDocuments(project, { baseline }), []);
  await writeSpec('backend', 'mesmo-nome', 'Depois');
  await writeSpec('frontend', 'mesmo-nome', 'Criada');
  const changes = await resolveWorkflowOpenSpecDocuments(project, { baseline });
  const review = createPlanReview({
    openspecChanges: changes.map(change => change.openspecChange), documents: changes.flatMap(change => change.documents),
  });
  assert.deepEqual(review.openspecChanges.map(change => change.relativePath), [
    'backend/openspec/changes/mesmo-nome', 'frontend/openspec/changes/mesmo-nome',
  ]);
  assert.equal(new Set(review.documents.map(doc => doc.tasks[0].id)).size, 2);
});

test('workflows validam, persistem e restauram etapas plan-review e formatPlanReviewMessage gera HTML válido', async t => {
  const profile = await tempDir(t, 'arsenal-wf-plan-');
  const store = createWorkflowStore(profile);

  const wf = {
    id: 'spec-pipeline',
    name: 'Spec para Implementação',
    start: 'planejar',
    steps: [
      {
        id: 'planejar',
        name: 'Planejar OpenSpec',
        kind: 'plan-review',
        planSource: 'openspec',
        reviewSkill: { id: 'arch-review', scope: 'built-in' },
        autoRunReviewSkill: true,
        text: 'Focar na paridade entre provedores.',
        transitions: [{ event: 'approved', target: 'implementar' }],
      },
      {
        id: 'implementar',
        name: 'Implementar',
        kind: 'text',
        text: 'Implementar tarefas aprovadas.',
        transitions: [],
      },
    ],
  };

  const saved = await store.save(wf);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].steps[0].kind, 'plan-review');
  assert.equal(saved[0].steps[0].planSource, 'openspec');
  assert.deepEqual(saved[0].steps[0].reviewSkill, { id: 'arch-review', scope: 'built-in' });
  assert.equal(saved[0].steps[0].autoRunReviewSkill, true);

  assert.throws(() => validateWorkflow({
    ...wf,
    steps: [{ ...wf.steps[0], execution: 'subagent' }, wf.steps[1]],
  }), /orquestrador/i);

  const prepared = prepareWorkflow(saved[0], [], {
    request: 'Adicionar revisão de planos',
    buildPrompt: prompt => prompt,
  });
  assert.match(prepared.steps[0].prompt, /Modo Planejamento & Especificação \(OpenSpec\)/);
  assert.match(prepared.steps[0].prompt, /NÃO altere código de produção nesta etapa/);

  const restored = restoreWorkflow({ ...prepared, status: 'awaiting-review' });
  assert.equal(restored.status, 'awaiting-review');

  const review = createPlanReview({
    source: 'workflow',
    title: 'Spec para Implementação · Planejar OpenSpec',
    documents: [{ id: 'tasks', name: 'tasks.md', content: '# Tasks\n- [ ] Item 1\n- [ ] Item 2' }],
  });
  const html = formatPlanReviewMessage(review);
  assert.match(html, /Spec para Implementação/);
  assert.match(html, /0\/2/);
  assert.match(html, /tasks\.md/);
});

test('2º review por skill acumula pareceres, gera prompt somente leitura e entra como insumo nos ajustes', () => {
  let review = createPlanReview({
    source: 'openspec',
    title: 'OpenSpec · pagamentos',
    documents: [
      { id: 'design', name: 'design.md', content: '# Design\n\nWebhook síncrono.' },
      { id: 'tasks', name: 'tasks.md', content: '# Tasks\n\n- [ ] Criar endpoint webhook' },
    ],
  });

  const prompt = buildSkillReviewPrompt(review, 'Verifique idempotência e segurança.');
  assert.match(prompt, /Verifique idempotência e segurança/);
  assert.match(prompt, /design\.md/);
  assert.match(prompt, /NÃO modifique arquivos do repositório/i);

  review = startSkillReviewEntry(review, {
    id: 'sr-1',
    skillId: 'security-review',
    skillScope: 'built-in',
    skillName: 'Security Review',
    provider: 'claude',
    providerName: 'Claude Code',
  });
  assert.equal(review.skillReviews.length, 1);
  assert.equal(review.skillReviews[0].status, 'running');

  review = completeSkillReviewEntry(review, 'sr-1', {
    status: 'completed',
    content: '- Adicionar validação de assinatura HMAC no webhook.',
  });
  assert.equal(review.skillReviews[0].status, 'completed');
  assert.equal(review.skillReviews[0].includeInRevision, false);

  review = toggleSkillReviewInRevision(review, 'sr-1', true);
  const revisionPrompt = buildRevisionPrompt(review);
  assert.match(revisionPrompt, /Insumos do 2º Review por Skill/);
  assert.match(revisionPrompt, /Security Review/);
  assert.match(revisionPrompt, /assinatura HMAC/);

  review = removeSkillReviewEntry(review, 'sr-1');
  assert.equal(review.skillReviews.length, 0);
});
