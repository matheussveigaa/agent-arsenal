const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  buildWorkflowExportPayload,
  defaultWorkflowExportFilename,
  findNonBuiltinWorkflowSkills,
} = require('../../electron/services/workflows.cjs');
const { registerWorkflowsIpc } = require('../../electron/ipc/workflows.ipc.cjs');

function sampleWorkflow(overrides = {}) {
  return {
    id: 'wf-export-test',
    name: 'Revisão & Entrega',
    start: 'step-1',
    steps: [
      {
        id: 'step-1',
        name: 'Planejar',
        kind: 'skill',
        skill: { id: 'brainstorming', scope: 'built-in' },
        transitions: [{ event: 'completed', target: 'step-2' }],
      },
      {
        id: 'step-2',
        name: 'Implementar',
        kind: 'text',
        text: 'Implementar alteração com testes.',
        execution: 'subagent',
        models: {
          claude: { model: 'claude-sonnet-4-6', effort: 'high' },
          codex: { model: 'gpt-5.4', effort: 'medium' },
          antigravity: { model: 'gemini-3-pro', effort: 'high' },
        },
        transitions: [],
      },
    ],
    ...overrides,
  };
}

test('gera nome padrão sanitizado para exportação JSON de workflow', () => {
  assert.equal(defaultWorkflowExportFilename('Revisão & Entrega Final!'), 'revisao-entrega-final.workflow.json');
  assert.equal(defaultWorkflowExportFilename('   '), 'workflow.workflow.json');
  assert.equal(defaultWorkflowExportFilename('CI/CD_2026'), 'ci-cd-2026.workflow.json');
});

test('buildWorkflowExportPayload valida, normaliza e preserva modelos de todos os provedores (claude, codex, antigravity)', () => {
  const payload = buildWorkflowExportPayload(sampleWorkflow());
  assert.equal(payload.schemaVersion, 1);
  assert.match(payload.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(payload.workflow.id, 'wf-export-test');
  assert.equal(payload.workflow.name, 'Revisão & Entrega');
  assert.deepEqual(payload.workflow.steps[1].models, {
    claude: { model: 'claude-sonnet-4-6', effort: 'high' },
    codex: { model: 'gpt-5.4', effort: 'medium' },
    antigravity: { model: 'gemini-3-pro', effort: 'high' },
  });

  assert.throws(
    () => buildWorkflowExportPayload(sampleWorkflow({ name: '   ' })),
    /Informe um nome para o workflow/,
  );
});

test('identifica skills não padrão do app antes da exportação', () => {
  const catalog = [
    { id: 'brainstorming', scope: 'built-in', name: 'Brainstorming', usable: true },
    { id: 'github:org:custom', scope: 'global', name: 'Custom GitHub Skill', usable: true },
    { id: 'deploy-local', scope: 'project', name: 'Deploy Local', usable: true },
  ];

  // Somente built-in e texto -> sem avisos
  assert.deepEqual(findNonBuiltinWorkflowSkills(sampleWorkflow(), catalog), []);

  // Com skills global, project e indisponível -> retorna todas
  const wfWithExternal = sampleWorkflow({
    steps: [
      {
        id: 'step-1',
        name: 'Pesquisar',
        kind: 'skill',
        skill: { id: 'brainstorming', scope: 'built-in' },
        transitions: [{ event: 'completed', target: 'step-2' }],
      },
      {
        id: 'step-2',
        name: 'Auditar',
        kind: 'skill',
        skill: { id: 'github:org:custom', scope: 'global' },
        transitions: [{ event: 'completed', target: 'step-3' }],
      },
      {
        id: 'step-3',
        name: 'Publicar',
        kind: 'skill',
        skill: { id: 'deploy-local', scope: 'project' },
        transitions: [{ event: 'completed', target: 'step-4' }],
      },
      {
        id: 'step-4',
        name: 'Legado',
        kind: 'skill',
        skill: { id: 'missing-skill', scope: 'project' },
        transitions: [],
      },
    ],
  });

  const warnings = findNonBuiltinWorkflowSkills(wfWithExternal, catalog);
  assert.deepEqual(warnings, [
    {
      stepId: 'step-2',
      stepName: 'Auditar',
      skillId: 'github:org:custom',
      skillName: 'Custom GitHub Skill',
      scope: 'global',
      unavailable: false,
    },
    {
      stepId: 'step-3',
      stepName: 'Publicar',
      skillId: 'deploy-local',
      skillName: 'Deploy Local',
      scope: 'project',
      unavailable: false,
    },
    {
      stepId: 'step-4',
      stepName: 'Legado',
      skillId: 'missing-skill',
      skillName: 'missing-skill',
      scope: 'project',
      unavailable: true,
    },
  ]);
});

test('IPC workflows:export usa diálogo nativo, grava JSON formatado, trata cancelamento e bloqueia workflow inválido', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wf-export-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const handlers = new Map();
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
  const targetFile = path.join(dir, 'revisao-entrega.workflow.json');
  const dialogCalls = [];
  let nextDialogResult = { canceled: false, filePath: targetFile };
  const fakeWindow = { id: 'main-win' };

  registerWorkflowsIpc(ipcMain, {
    workflowStore: { list: async () => [], save: async () => [], remove: async () => [] },
    dialog: {
      showSaveDialog: async (owner, options) => {
        dialogCalls.push({ owner, options });
        return nextDialogResult;
      },
    },
    getWindow: () => fakeWindow,
  });

  const exportHandler = handlers.get('workflows:export');
  assert.equal(typeof exportHandler, 'function');

  // 1. Exportação bem-sucedida
  const exported = await exportHandler({}, sampleWorkflow());
  assert.deepEqual(exported, { canceled: false, filePath: targetFile });
  assert.equal(dialogCalls.length, 1);
  assert.equal(dialogCalls[0].owner, fakeWindow);
  assert.equal(dialogCalls[0].options.defaultPath, 'revisao-entrega.workflow.json');
  assert.deepEqual(dialogCalls[0].options.filters, [{ name: 'Workflow JSON', extensions: ['json'] }]);

  const parsed = JSON.parse(await fs.readFile(targetFile, 'utf8'));
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.workflow.name, 'Revisão & Entrega');
  assert.deepEqual(Object.keys(parsed.workflow.steps[1].models).sort(), ['antigravity', 'claude', 'codex']);

  // 2. Cancelamento no diálogo nativo
  nextDialogResult = { canceled: true, filePath: undefined };
  const canceled = await exportHandler({}, sampleWorkflow());
  assert.deepEqual(canceled, { canceled: true });
  assert.equal(dialogCalls.length, 2);

  // 3. Workflow inválido falha antes de abrir diálogo nativo
  await assert.rejects(
    () => exportHandler({}, sampleWorkflow({ name: '' })),
    /Informe um nome para o workflow/,
  );
  assert.equal(dialogCalls.length, 2);
});
