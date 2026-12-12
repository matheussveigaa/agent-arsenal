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

const agents = load('agents.tsx', {});
const { canvasFolders, canvasSessions, canvasStatus, placeCanvasNode, readCanvasLayout, writeCanvasLayout, zoomCanvas } =
  load('agent-canvas-model.ts', { './agents': agents });

for (const driver of ['claude', 'codex', 'antigravity', 'future-provider']) {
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
