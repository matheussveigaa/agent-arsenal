const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { registerWorkflowsIpc } = require('../../electron/ipc/workflows.ipc.cjs');
const {
  collectWorkspaceTree,
  buildWorkflowGenerationPrompt,
  parseGeneratedWorkflow,
  validateGeneratedWorkflow,
  generateWorkflow,
} = require('../../electron/services/workflow-generator.cjs');

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wfgen-unit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const sampleCatalog = [
  { id: 'builtin-plan', scope: 'built-in', name: 'Planejar', description: 'Skill padrão', instructions: 'Planejar etapa', usable: true },
  { id: 'repo-audit', scope: 'project', name: 'Auditoria do Repo', description: 'Skill externa do projeto', instructions: 'Auditar repo', usable: true },
  { id: 'broken-skill', scope: 'global', name: 'Skill Quebrada', description: 'Sem instruções', instructions: '', usable: false },
];

test('collectWorkspaceTree lista até 2 níveis ignorando diretórios de build/dependências', async t => {
  const root = await tempDir(t);
  await Promise.all([
    fs.mkdir(path.join(root, 'src', 'features'), { recursive: true }),
    fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true }),
    fs.mkdir(path.join(root, '.git', 'objects'), { recursive: true }),
    fs.mkdir(path.join(root, 'dist', 'assets'), { recursive: true }),
    fs.mkdir(path.join(root, 'build'), { recursive: true }),
    fs.mkdir(path.join(root, 'release'), { recursive: true }),
  ]);
  await Promise.all([
    fs.writeFile(path.join(root, 'package.json'), '{}'),
    fs.writeFile(path.join(root, 'src', 'index.ts'), ''),
  ]);
  const tree = await collectWorkspaceTree(root);
  assert.ok(tree.includes('src/'));
  assert.ok(tree.includes('src/features/'));
  assert.ok(tree.includes('src/index.ts'));
  assert.ok(tree.includes('package.json'));
  assert.ok(!tree.some(entry => /node_modules|\.git|dist|build|release/.test(entry)));
});

test('buildWorkflowGenerationPrompt cobre pedido, OpenSpec, plano e refinamento', () => {
  const reqPrompt = buildWorkflowGenerationPrompt({
    source: 'request',
    sourceContent: 'Criar fluxo de revisão',
    catalog: sampleCatalog,
    availableProviderIds: ['claude', 'codex'],
    workspaceTree: ['src/', 'package.json'],
  });
  assert.match(reqPrompt, /<workflow-json>/);
  assert.match(reqPrompt, /As ferramentas estão desabilitadas/);
  assert.match(reqPrompt, /builtin-plan/);
  assert.match(reqPrompt, /repo-audit/);
  assert.doesNotMatch(reqPrompt, /broken-skill/);
  assert.match(reqPrompt, /Origem \(request\)/);

  const refinePrompt = buildWorkflowGenerationPrompt({
    source: 'openspec',
    sourceContent: 'Mudança OpenSpec: auth-v2',
    catalog: sampleCatalog,
    availableProviderIds: ['claude'],
    previousDraft: { id: 'wf-1', name: 'Atual', start: 'a', steps: [{ id: 'a', name: 'A', kind: 'text', text: 'x', transitions: [] }] },
    adjustmentNote: 'Adicionar etapa de testes em paralelo',
    previousError: 'Erro de ciclo',
  });
  assert.match(refinePrompt, /Origem \(openspec\)/);
  assert.match(refinePrompt, /Rascunho atual para refinamento/);
  assert.match(refinePrompt, /Adicionar etapa de testes em paralelo/);
  assert.match(refinePrompt, /Erro de ciclo/);
});

test('parseGeneratedWorkflow e validateGeneratedWorkflow aplicam validação estrita e warnings', () => {
  assert.throws(
    () => parseGeneratedWorkflow('Sem marcadores JSON'),
    /não trouxe o bloco <workflow-json>/,
  );
  assert.throws(
    () => parseGeneratedWorkflow('<workflow-json>\n{ invalido }\n</workflow-json>'),
    /JSON inválido/,
  );

  const validRaw = `<workflow-json>
  \`\`\`json
  {
    "summary": "Fluxo completo",
    "workflow": {
      "name": "Entrega com Auditoria",
      "start": "planejar",
      "steps": [
        {
          "id": "planejar",
          "name": "Planejar",
          "kind": "plan-review",
          "planSource": "openspec",
          "reviewSkill": { "id": "repo-audit", "scope": "project" },
          "execution": "orchestrator",
          "preferredProvider": "claude",
          "completionCriteria": ["Spec criada"],
          "transitions": [{ "event": "approved", "target": "executar" }]
        },
        {
          "id": "executar",
          "name": "Executar",
          "kind": "skill",
          "skill": { "id": "repo-audit", "scope": "project" },
          "execution": "subagent",
          "preferredProvider": "antigravity",
          "subagentScope": { "read": ["src"], "write": ["src"] },
          "completionCriteria": ["Código implementado"],
          "transitions": []
        }
      ]
    }
  }
  \`\`\`
  </workflow-json>`;
  const parsed = parseGeneratedWorkflow(validRaw);
  const validated = validateGeneratedWorkflow(parsed, {
    catalog: sampleCatalog,
    availableProviders: ['claude'],
  });
  assert.equal(validated.workflow.name, 'Entrega com Auditoria');
  assert.equal(validated.summary, 'Fluxo completo');
  assert.equal(validated.warnings.length, 2);
  assert.ok(validated.warnings.some(w => /skill externa/i.test(w)));
  assert.ok(validated.warnings.some(w => /Antigravity.*não está instalado/i.test(w)));

  // Rejeita skill ausente ou unusable
  const unusableSkillParsed = parseGeneratedWorkflow(`<workflow-json>
  { "workflow": { "name": "X", "start": "s1", "steps": [
    { "id": "s1", "name": "S1", "kind": "skill", "skill": { "id": "broken-skill", "scope": "global" }, "completionCriteria": ["OK"], "transitions": [] }
  ] } }
  </workflow-json>`);
  assert.throws(
    () => validateGeneratedWorkflow(unusableSkillParsed, { catalog: sampleCatalog, availableProviders: ['claude'] }),
    /ausente ou indisponível/,
  );

  // Rejeita reviewSkill ausente
  const missingReviewSkillParsed = parseGeneratedWorkflow(`<workflow-json>
  { "workflow": { "name": "X", "start": "s1", "steps": [
    { "id": "s1", "name": "S1", "kind": "plan-review", "reviewSkill": { "id": "nao-existe", "scope": "project" }, "completionCriteria": ["OK"], "transitions": [] }
  ] } }
  </workflow-json>`);
  assert.throws(
    () => validateGeneratedWorkflow(missingReviewSkillParsed, { catalog: sampleCatalog, availableProviders: ['claude'] }),
    /revisão ausente ou indisponível/,
  );

  // Rejeita subagentScope em etapa orchestrator
  const badScopeParsed = parseGeneratedWorkflow(`<workflow-json>
  { "workflow": { "name": "X", "start": "s1", "steps": [
    { "id": "s1", "name": "S1", "kind": "text", "execution": "orchestrator", "subagentScope": { "read": ["src"] }, "text": "a", "completionCriteria": ["OK"], "transitions": [] }
  ] } }
  </workflow-json>`);
  assert.throws(
    () => validateGeneratedWorkflow(badScopeParsed, { catalog: sampleCatalog, availableProviders: ['claude'] }),
    /orquestrador e não pode definir subagentScope/,
  );

  // Rejeita preferredProvider inválido
  const badProviderParsed = parseGeneratedWorkflow(`<workflow-json>
  { "workflow": { "name": "X", "start": "s1", "steps": [
    { "id": "s1", "name": "S1", "kind": "text", "preferredProvider": "gemini-invalido", "text": "a", "completionCriteria": ["OK"], "transitions": [] }
  ] } }
  </workflow-json>`);
  assert.throws(
    () => validateGeneratedWorkflow(badProviderParsed, { catalog: sampleCatalog, availableProviders: ['claude'] }),
    /provedor preferido inválido/,
  );

  // Rejeita ciclo sem limite
  const cycleParsed = parseGeneratedWorkflow(`<workflow-json>
  { "workflow": { "name": "X", "start": "s1", "steps": [
    { "id": "s1", "name": "S1", "kind": "text", "text": "a", "completionCriteria": ["OK"], "transitions": [{ "event": "completed", "target": "s2" }] },
    { "id": "s2", "name": "S2", "kind": "text", "text": "b", "completionCriteria": ["OK"], "transitions": [{ "event": "completed", "target": "s1" }] }
  ] } }
  </workflow-json>`);
  assert.throws(
    () => validateGeneratedWorkflow(cycleParsed, { catalog: sampleCatalog, availableProviders: ['claude'] }),
    /ciclo/,
  );

  // Rejeita etapa sem completionCriteria
  const noCriteriaParsed = parseGeneratedWorkflow(`<workflow-json>
  { "workflow": { "name": "X", "start": "s1", "steps": [
    { "id": "s1", "name": "S1", "kind": "text", "text": "a", "transitions": [] }
  ] } }
  </workflow-json>`);
  assert.throws(
    () => validateGeneratedWorkflow(noCriteriaParsed, { catalog: sampleCatalog, availableProviders: ['claude'] }),
    /critério de conclusão/i,
  );
});

test('generateWorkflow executa 1 retentativa enviando erros de validação, falha na 2ª tentativa e suporta origens OpenSpec/Plano e cancelamento', async t => {
  const root = await tempDir(t);
  const specDir = path.join(root, 'openspec', 'changes', 'nova-api');
  await fs.mkdir(specDir, { recursive: true });
  await fs.writeFile(path.join(specDir, 'proposal.md'), '# Proposal\nCriar API REST.\n');
  await fs.writeFile(path.join(specDir, 'design.md'), '# Design\nRotas REST.\n');
  await fs.writeFile(path.join(specDir, 'tasks.md'), '# Tasks\n- [ ] Criar endpoint\n- [ ] Testar\n');

  const prompts = [];
  const driver = new ClaudeCodeDriver();
  const resolveProviderInvocation = async id => (id === 'claude' ? { driver, command: 'claude', prefix: [] } : null);
  const registry = { load: async () => sampleCatalog };

  // 1. Retry único: 1ª resposta inválida, 2ª resposta válida
  const retryResult = await generateWorkflow(
    { source: 'openspec', projectDir: root, changeName: 'nova-api', instructions: 'Usar subagentes', providerId: 'claude' },
    {
      registry,
      resolveProviderInvocation,
      runWorker: async ({ prompt }) => {
        prompts.push(prompt);
        if (prompts.length === 1) {
          return {
            exitCode: 0,
            report: '<workflow-json>\n{"workflow":{"name":"Ruim","start":"a","steps":[{"id":"a","name":"A","kind":"text","execution":"orchestrator","subagentScope":{"read":["src"]},"text":"x","completionCriteria":["ok"],"transitions":[]}]}}\n</workflow-json>',
          };
        }
        return {
          exitCode: 0,
          report: '<workflow-json>\n{"summary":"Corrigido","workflow":{"name":"API REST","start":"a","steps":[{"id":"a","name":"Planejar","kind":"text","execution":"orchestrator","text":"Planejar","completionCriteria":["Plano ok"],"transitions":[]}]}}\n</workflow-json>',
        };
      },
    },
  );
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Mudança OpenSpec: nova-api/);
  assert.match(prompts[0], /Usar subagentes/);
  assert.match(prompts[1], /subagentScope/);
  assert.equal(retryResult.workflow.name, 'API REST');
  assert.equal(retryResult.summary, 'Corrigido');
  assert.equal(retryResult.provider, 'claude');

  // 2. Rejeita após 2ª tentativa inválida
  let attempts = 0;
  await assert.rejects(
    () => generateWorkflow(
      { source: 'plan', projectDir: root, plan: { title: 'Plano X', documents: [{ name: 'plan.md', content: '# Plano\n- [ ] Tarefa 1' }], approvedTasks: ['Tarefa 1'] }, providerId: 'claude' },
      {
        registry,
        resolveProviderInvocation,
        runWorker: async () => {
          attempts += 1;
          return { exitCode: 0, report: 'Sem JSON' };
        },
      },
    ),
    /após nova tentativa/,
  );
  assert.equal(attempts, 2);

  // 3. Cancelamento via IPC workflows:generate / workflows:generate-cancel
  const handlers = new Map();
  registerWorkflowsIpc(
    { handle: (channel, fn) => handlers.set(channel, fn) },
    {
      workflowStore: { list: async () => [], save: async () => [], remove: async () => [] },
      dialog: { showSaveDialog: async () => ({ canceled: true }) },
      getWindow: () => null,
      getProject: () => root,
      generateWorkflow: ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Geração de workflow cancelada.')), { once: true });
      }),
    },
  );
  const pendingGen = handlers.get('workflows:generate')(null, { requestId: 'req-cancel-1', source: 'request', request: 'Gerar', providerId: 'claude' });
  const canceledReply = await handlers.get('workflows:generate-cancel')(null, 'req-cancel-1');
  assert.deepEqual(canceledReply, { canceled: true });
  await assert.rejects(() => pendingGen, /cancelada/);
});
