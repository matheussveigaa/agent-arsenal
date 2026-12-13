const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const ts = require('typescript');
const { createCanvasLaunchJournal } = require('../../electron/services/canvas-launch.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const memory = require('../../electron/services/contexts.cjs');

function load(name, imports) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/features/orchestrator', name), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const module = { exports: {} };
  const loadImport = id => imports[id] ?? (id.startsWith('.') ? {} : require(id));
  new Function('module', 'exports', 'require', outputText)(module, module.exports, loadImport);
  return module.exports;
}

const titles = require('../../shared/session-title.mjs');
const agents = load('agents.tsx', { '../../../shared/session-title.mjs': titles });
const { arrangeCanvas, canvasAttention, canvasChatActivity, canvasCurve, canvasDetail, canvasHasChat, canvasLinks, centerCanvas, canDelegateFromCanvas, canvasFolders, canvasSessionInView, canvasSessions, canvasSidebarMenuPosition, canvasSidebarSessions,
  canvasStatus, placeCanvasNode, readCanvasLayout, writeCanvasLayout, zoomCanvas } =
  load('agent-canvas-model.ts', { './agents': agents });

const { sidebarTree, sidebarTitle, sections } = load('canvas-sidebar-model.ts', {
  './agents': agents, './agent-canvas-model': load('agent-canvas-model.ts', { './agents': agents }),
});
for (const driver of ['claude', 'codex', 'antigravity', 'future']) {
  test(driver + ' · lançamento abre chat integrado ou do subagente', () => {
    const terminal = { driver, mode: 'interactive', integrated: false };
    assert.equal(canvasHasChat(terminal), false);
    assert.equal(canvasHasChat({ ...terminal, integrated: true }), true);
    assert.equal(canvasHasChat({ ...terminal, mode: 'background-subagent' }), true);
  });

  test(driver + ' · prévia do Canvas acompanha atividade ao vivo e volta ao histórico', () => {
    const conversation = { entries: [
      { kind: 'user', text: 'Revisar alterações' },
      { kind: 'assistant', text: 'Alterações revisadas por ' + driver },
      { kind: 'log', text: 'Saída bruta' },
    ] };
    const tool = { id: 'a', title: 'Ler alterações' };
    const draft = { id: 'b', text: 'Conferindo testes' };
    assert.deepEqual(canvasChatActivity(conversation, { tools: [tool], drafts: [draft] }),
      { label: 'Em andamento', text: tool.title });
    assert.deepEqual(canvasChatActivity(conversation, { tools: [], drafts: [draft] }),
      { label: 'Respondendo', text: draft.text });
    assert.deepEqual(canvasChatActivity(conversation, { tools: [], drafts: [] }),
      { label: 'Resposta', text: 'Alterações revisadas por ' + driver });
    assert.deepEqual(canvasChatActivity({ entries: [{ kind: 'tool', text: 'Detalhes', summary: 'Ler arquivos' }] }),
      { label: 'Atividade', text: 'Ler arquivos' });
    assert.equal(canvasChatActivity({ entries: [] }), undefined);
  });

  test(driver + ' · árvore do Canvas mantém contexto, prioridade, títulos e filtros', () => {
    const root = { id: 'root', canvasId: 'stable', integrated: true, mode: 'interactive', driver, title: 'Nova conversa', task: 'Revisão de código' };
    const child = { id: 'child', parentId: root.id, mode: 'background-subagent', driver, task: 'Inspeção visual' };
    const shell = { id: 'shell', mode: 'interactive', driver, archived: true, startedAt: '2025-01-01', endedAt: '2026-12-10' };
    const sessions = [root, child, shell];
    const activity = { root: { running: false } };
    const tree = (pins = [], query = '') => sidebarTree(sessions, agents.groupSessions(sessions), activity, pins, query, Date.parse('2026-12-12'));
    assert.equal(sidebarTitle(root), 'Revisão de código');
    assert.equal(sidebarTitle({ ...root, task: '' }), 'Conversa stable');
    assert.equal(sidebarTitle({ ...root, customTitle: 'Preferida' }), 'Preferida');
    assert.equal(tree().terminals, 1);
    assert.equal(tree().count, 3);
    assert.equal(sections[tree().trees.find(t => t.terminal).section], 'Recentes');
    const branch = () => tree([], 'INSPECAO').trees[0];
    assert.equal(branch().root.session.id, root.id);
    assert.equal(branch().kids[0].session.id, child.id);
    assert.equal(sections[branch().section], 'Em execução');
    child.exitCode = 1;
    assert.equal(sections[branch().section], 'Com erro');
    activity.root.questions = 1;
    assert.equal(sections[branch().section], 'Aguardando');
    assert.equal(sections[tree(['stable'], 'revisao').trees[0].section], 'Fixadas');
    assert.equal(sections[tree(['child'], 'revisao').trees[0].section], 'Fixadas');
    assert.equal(tree([], 'inexistente').trees.length, 0);
    child.exitCode = 0;
    activity.root.questions = 0;
    assert.equal(sections[branch().section], 'Anteriores');
  });
}

test('Menu da sessão permanece dentro da janela e lista os nós da pasta ativa', () => {
  const size = { width: 150, height: 40 };
  const viewport = { width: 440, height: 600 };
  assert.deepEqual(canvasSidebarMenuPosition({ x: 430, y: 598 }, size, viewport), { x: 290, y: 560 });
  assert.deepEqual(canvasSidebarMenuPosition({ x: 25, y: 30 }, size, viewport), { x: 25, y: 30 });
  assert.deepEqual(canvasSidebarMenuPosition({ x: -20, y: 12 }, size, { width: 80, height: 20 }), { x: 0, y: 0 });
  const root = { id: 'leader' };
  const worker = { id: 'worker', parentId: 'leader' };
  const terminal = { id: 'terminal' };
  assert.deepEqual(canvasSidebarSessions('all', [root, worker, terminal]), []);
  assert.deepEqual(canvasSidebarSessions('leader', [root, worker]), [worker]);
  assert.deepEqual(canvasSidebarSessions('leader', [worker]), [worker]);
  assert.deepEqual(canvasSidebarSessions('terminals', [terminal]), [terminal]);
});

test('Uma execução anterior abre no mesmo nó lógico sem tomar o nó de outra sessão', () => {
  const previous = { id: 'old' };
  const reopened = { id: 'new', canvasId: 'old' };
  const other = { id: 'other' };
  const sessions = [previous, reopened, other];
  assert.equal(canvasSessionInView('old', sessions, [reopened, other]), previous);
  assert.equal(canvasSessionInView('new', sessions, [reopened, other]), reopened);
  assert.equal(canvasSessionInView('other', sessions, [reopened]), undefined);
  assert.equal(canvasSessionInView('old', [reopened, other], [reopened]), undefined);
});

test('Modal Novo oferece subagentes conforme os orquestradores disponíveis na vista de origem', () => {
  const all = { project: 'repo', context: 'geral', view: 'all', kind: 'orchestrator' };
  assert.equal(canDelegateFromCanvas(all, []), false);
  assert.equal(canDelegateFromCanvas(all, ['other']), true);
  assert.equal(canDelegateFromCanvas({ ...all, view: 'terminals' }, ['other']), false);
  assert.equal(canDelegateFromCanvas({ ...all, view: 'leader', parent: 'leader' }, ['other']), false);
  assert.equal(canDelegateFromCanvas({ ...all, view: 'leader', parent: 'leader' }, ['leader', 'other']), true);
  assert.equal(canDelegateFromCanvas({ ...all, parent: 'leader' }, ['leader']), true);
});

for (const driver of ['claude', 'codex', 'antigravity', 'future-provider']) {
  test(`Excluir a sessão de ${driver} mantém seu subagente disponível no Canvas`, async t => {
    const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-delete-'));
    t.after(() => fs.promises.rm(temporary, { recursive: true, force: true }));
    const directory = path.join(temporary, 'project');
    await fs.promises.mkdir(directory);
    const storage = await memory.openProjectStorage(path.join(temporary, 'profile'), directory);
    const parentId = randomUUID();
    const childId = randomUUID();
    for (const session of [{ id: parentId, mode: 'interactive' }, { id: childId, parentId, mode: 'background-subagent' }]) {
      const run = await memory.startRun(storage, 'geral', { ...session, agent: driver, driver, task: 'Sessão de teste' });
      await run.finish(0, '');
    }
    const forgotten = [];
    const controller = createSessionController({
      sessions: new Map(), activeMemoryRuns: new Map(), deletingSessions: new Map(),
      selectedMemory: () => storage, withMemory: (_, action) => action(),
      stopSession: async () => {}, projectStore: () => ({
        forgetSession: async (project, id) => forgotten.push([project, id]),
      }),
    });

    await controller.deleteAgent(directory, 'geral', parentId);
    assert.deepEqual(forgotten, [[directory, parentId]]);
    await assert.rejects(memory.readAgentRecord(storage, 'geral', parentId), /não encontrado/);
    const { agents: saved } = await memory.getContext(storage, 'geral');
    assert.deepEqual(canvasSessions(saved, agents.groupSessions(saved), parentId).map(session => session.id), [childId]);
  });

  test(`Títulos curtos e manuais mantêm a tarefa da sessão de ${driver}`, async t => {
    const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-title-'));
    t.after(() => fs.promises.rm(temporary, { recursive: true, force: true }));
    const directory = path.join(temporary, 'project');
    await fs.promises.mkdir(directory);
    const storage = await memory.openProjectStorage(path.join(temporary, 'profile'), directory);
    const id = randomUUID();
    const task = 'Melhorar o Canvas do projeto. ' + 'Detalhes e referências da tarefa. '.repeat(7);
    const title = titles.summarizeSessionTitle(task);
    const session = { id, driver, integrated: true, task };
    assert.equal(agents.sessionTitle(session), 'Melhorar o Canvas do projeto');
    assert.equal(agents.sessionTitle({ ...session, title }), title);
    assert.equal(agents.sessionTitle({ ...session, customTitle: 'Mapa de agentes' }), 'Mapa de agentes');
    assert.equal(agents.sessionTitle({ ...session, task: '' }), 'Nova conversa');
    const run = await memory.startRun(storage, 'geral', { id, agent: driver, driver, mode: 'interactive', task, title });
    const active = new Map([[id, { storage, contextId: 'geral', rename: run.rename }]]);
    const controller = createSessionController({
      sessions: new Map(), activeMemoryRuns: active, deletingSessions: new Set(), selectedMemory: () => storage,
      withMemory: (_, action) => action(),
    });
    await assert.rejects(controller.renameAgent(directory, 'geral', id, ' '), /56 caracteres/);
    await controller.renameAgent(directory, 'geral', id, '  Mapa\n de agentes  ');
    await run.title('Título automático posterior');
    await run.finish(0, 'Saída preservada');
    const original = await memory.readAgentRecord(storage, 'geral', id);
    assert.equal(original.task, task);
    assert.equal(original.title, 'Título automático posterior');
    assert.equal(original.customTitle, 'Mapa de agentes');
    active.clear();
    await controller.renameAgent(directory, 'geral', id, 'Mapa arquivado');
    assert.equal((await memory.getContext(storage, 'geral')).agents[0].customTitle, 'Mapa arquivado');
    assert.equal((await memory.readAgentRecord(storage, 'geral', id)).result, 'Saída preservada');
  });

  test(`Canvas de ${driver} agrega instâncias, mantém vínculos e agrupa retomadas`, () => {
    const root = { id: 'parent', driver, mode: 'interactive', archived: true, integrated: true };
    const live = { id: 'live', driver, mode: 'background-subagent', parentId: root.id, archived: true, live: true };
    const done = { id: 'done', driver, mode: 'background-subagent', parentId: root.id, exitCode: 0 };
    const orphan = { id: 'orphan', driver, mode: 'background-subagent', parentId: 'removed' };
    const standalone = { ...orphan, id: 'solo', parentId: undefined };
    const other = { ...standalone, id: 'other' };
    const terminal = { ...root, id: 'terminal', integrated: false, canvasRole: 'terminal' };
    const restarted = { ...live, id: 'new-run', canvasId: live.id, archived: false };
    const sessions = [root, live, done, orphan, standalone, other, terminal, restarted];
    const groups = agents.groupSessions(sessions);
    assert.deepEqual(canvasFolders(groups).map(group => group.id), ['parent', 'removed', '']);
    assert.deepEqual(canvasSessions(sessions, groups, 'parent'), [root, restarted, done]);
    assert.deepEqual(canvasSessions(sessions, groups, 'removed'), [orphan]);
    assert.deepEqual(canvasSessions(sessions, groups, ''), [standalone, other]);
    assert.deepEqual(canvasSessions(sessions, groups, 'terminals'), [terminal]);
    assert.deepEqual(canvasSessions(sessions, groups, 'all'), [root, restarted, done, orphan, standalone, other, terminal]);
    assert.deepEqual(canvasSessions(sessions, groups, 'unknown'), []);
  });

  test(`Canvas de ${driver} atualiza estado e repasse com os eventos comuns`, () => {
    const root = { driver, mode: 'interactive', integrated: true };
    const idle = { running: false, queued: 0, approvals: 0 };
    assert.equal(canvasStatus(root, idle).label, 'Disponível');
    assert.equal(canvasStatus(root, { ...idle, running: true }).label, 'Em execução');
    assert.equal(canvasStatus(root, { ...idle, questions: 1 }).label, 'Aguardando resposta');
    assert.equal(canvasStatus(root, { ...idle, approvals: 1 }).label, 'Aguardando aprovação');
    assert.equal(canvasStatus({ ...root, mode: 'background-subagent' }, idle).label, 'Em execução');
    assert.equal(canvasStatus({ ...root, exitCode: 0, delivery: 'pending' }, idle).label, 'Repasse disponível');
    assert.equal(canvasStatus({ ...root, exitCode: 1 }, idle).tone, 'error');
  });
}

test('Resumo remove links e mantém o limite inclusive com Unicode', () => {
  assert.equal(titles.summarizeSessionTitle('# Melhorar o Canvas https://example.com'), 'Melhorar o Canvas');
  assert.equal(titles.summarizeSessionTitle('Revisar o [painel do Canvas](https://example.com). Restante da tarefa.'), 'Revisar o painel do Canvas');
  const result = titles.summarizeSessionTitle('🎨'.repeat(90));
  assert.equal(Array.from(result).length, titles.SESSION_TITLE_LIMIT);
  assert.equal(result.at(-1), '…');
  assert.equal(titles.normalizeCustomSessionTitle('🎨'.repeat(57)), '');
});

test('O quadro preserva geometria e câmera por vista, contexto e projeto', () => {
  const settings = new Map();
  Object.defineProperty(global, 'localStorage', { configurable: true, value: {
    getItem: key => settings.get(key),
    setItem: (key, value) => settings.set(key, value),
  } });
  try {
    const layout = placeCanvasNode(readCanvasLayout('repo', 'geral', 'all'), 'one', { x: -70, y: 80 });
    const zoomed = { ...layout, camera: zoomCanvas(layout.camera, { x: 24, y: 24 }, 0.7) };
    assert.equal(writeCanvasLayout('repo', 'geral', 'all', zoomed), true);
    assert.deepEqual(readCanvasLayout('repo', 'geral', 'all'), zoomed);
    for (const scope of [['outro', 'geral', 'all'], ['repo', 'outro', 'all'], ['repo', 'geral', 'parent']]) {
      assert.deepEqual(readCanvasLayout(...scope).nodes, {});
    }
    assert.equal(placeCanvasNode(zoomed, 'one'), zoomed);
    assert.equal(placeCanvasNode(zoomed, 'two').nodes.two.y, 0);
    global.localStorage.setItem = () => { throw new Error('Quota'); };
    assert.equal(writeCanvasLayout('repo', 'geral', 'all', layout), false);
    assert.deepEqual(readCanvasLayout('repo', 'geral', 'all'), zoomed);
  } finally {
    delete global.localStorage;
  }
});

for (const driver of ['claude', 'codex', 'antigravity', 'future-provider']) {
  test(`Lançamento de ${driver} reaproveita o mesmo resultado após perda da confirmação`, async t => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-ledger-'));
    t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
    const options = { canvasOperation: randomUUID(), driver };
    let started = 0;
    const session = { id: options.canvasOperation, driver };
    const launch = createCanvasLaunchJournal(directory, async (_, id) => {
      assert.equal(id, session.id);
      started++;
      return session;
    }, async () => session);
    const first = launch(options);
    assert.strictEqual(launch(options), first);
    await first;
    const restarted = createCanvasLaunchJournal(directory, async () => assert.fail('spawn duplicado'), async () => session);
    assert.deepEqual(await restarted(options), session);
    assert.equal(started, 1);
  });

  test(`Canvas de ${driver} exige histórico para retomar e confirma a raiz quando a worktree sumiu`, async t => {
    const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-resume-'));
    t.after(() => fs.promises.rm(temporary, { recursive: true, force: true }));
    const directory = path.join(temporary, 'project');
    await fs.promises.mkdir(directory);
    const storage = await memory.openProjectStorage(path.join(temporary, 'profile'), directory);
    const id = randomUUID();
    const canvasId = randomUUID();
    const run = await memory.startRun(storage, 'geral', {
      id, canvasId, driver, agent: driver, mode: 'interactive', task: 'Exemplo',
      worktree: { path: path.join(directory, 'worktree-ausente'), branch: 'teste' },
    });
    await run.finish(0, '');
    let count = 0;
    const controller = createSessionController({
      sessions: new Map(), activeMemoryRuns: new Map(), deletingSessions: new Set(), drivers: {},
      getProject: () => directory, selectedMemory: () => storage,
      withMemory: (_, action) => action(), projectStore: () => ({}),
      launchSession: (_, project, __, restore) => {
        count++;
        assert.equal(project, directory);
        assert.equal(restore.previous.canvasId, canvasId);
        assert.equal(restore.previous.worktree, undefined);
        assert.equal(restore.useProjectDirectory, true);
        return { id, canvasId };
      },
    });
    const request = { project: directory, contextId: 'geral', id, canvas: true };
    await assert.rejects(controller.resumeAgent({ ...request, fresh: false }), /Histórico nativo indisponível/);
    await assert.rejects(controller.resumeAgent({ ...request, fresh: true }), /canvas-worktree/);
    assert.equal(count, 0);
    assert.deepEqual(await controller.resumeAgent({ ...request, fresh: true, useProjectDirectory: true }), { id, canvasId });
    assert.equal(count, 1);
  });
}

test('Lançamento diferencia erro confirmado e reserva sem confirmação', async t => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'arsenal-canvas-ledger-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const failed = { canvasOperation: randomUUID() };
  let started = 0;
  const launch = createCanvasLaunchJournal(directory, async () => {
    started++;
    throw new Error('CLI indisponível');
  }, async (_, liveOnly) => {
    if (liveOnly) return undefined;
    throw new Error('Confirmação pendente');
  });
  await assert.rejects(launch(failed), /canvas-launch-failed.*CLI indisponível/);
  await assert.rejects(launch(failed), /canvas-launch-failed.*CLI indisponível/);
  const pending = { canvasOperation: randomUUID() };
  await fs.promises.mkdir(path.join(directory, pending.canvasOperation));
  await assert.rejects(launch(pending), /Confirmação pendente/);
  assert.equal(started, 1);
});

for (const driver of ['claude', 'codex', 'antigravity', 'future']) {
  test(driver + ': zoom, pendências e organização respeitam o nó lógico', () => {
    const root = { driver, id: 'next', canvasId: 'root' };
    const a = { driver, id: 'a', parentId: 'next' };
    const b = { driver, id: 'b', parentId: 'root' };
    const team = [a, root, b];
    const node = { x: -2100, y: 3400, width: 460, height: 280 };
    const camera = { x: 0, y: 0, zoom: .25 };
    const layout = { camera, nodes: { root: node, a: node, b: node, hidden: node } };
    const { nodes } = arrangeCanvas(layout, team, team);
    assert.equal(nodes.hidden, node);
    assert.equal(layout.nodes.a, node);
    assert(nodes.a.x > nodes.root.x + node.width);
    assert(nodes.a.y + node.height < nodes.b.y);
    assert.equal(nodes.root.y, (nodes.a.y + nodes.b.y) / 2);
    assert.equal(canvasLinks(team, team).length, 2);
    assert.deepEqual(canvasLinks([a], team), []);
    assert.equal(canvasCurve(nodes.root, nodes.a), 'M460,304 C516,304 516,140 572,140');
    assert.match(canvasCurve(nodes.a, nodes.b), /^M802,280 C/);
    assert.equal(canvasAttention(root, { approvals: 1, questions: 1 }), 'approval');
    assert.equal(canvasAttention(root, { questions: 1 }), 'question');
    assert.equal(canvasAttention({ ...root, exitCode: 0 }, { approvals: 1 }), undefined);
    assert.deepEqual([.25, .5, 1].map(canvasDetail), ['mini', 'summary', 'full']);
    const centered = centerCanvas(node, 900, 600, camera, true);
    assert.equal(centered.x + (node.x + node.width / 2) * centered.zoom, 450);
    assert.equal(centered.y + (node.y + node.height / 2) * centered.zoom, 300);
    assert.equal(centerCanvas(node, 900, 600, centered, true), centered);
    assert(centerCanvas(node, 300, 450, camera).zoom * node.width <= 300);
    const pair = centerCanvas(nodes.a, 1150, 620, camera, true, nodes.root);
    assert(pair.x >= 0 && pair.x + (nodes.a.x + nodes.a.width) * pair.zoom <= 1150);
    assert.deepEqual(centerCanvas(nodes.a, 480, 360, camera, true, nodes.root),
      centerCanvas(nodes.a, 480, 360, camera, true));
    const grid = arrangeCanvas(layout, team.map(session => ({ ...session, parentId: undefined })), team);
    assert(grid.nodes.root.x > grid.nodes.a.x && grid.nodes.b.y > grid.nodes.a.y);
  });
}
