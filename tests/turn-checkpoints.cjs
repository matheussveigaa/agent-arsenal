const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');

const execFileAsync = promisify(execFile);

const {
  MAX_CHECKPOINT_FILE_SIZE,
  MAX_CHECKPOINTS,
  isSecretPath,
  resolveWithinRoot,
  createUnifiedDiff,
  createCheckpointStore,
} = require('../electron/services/turn-checkpoints.cjs');
const memory = require('../electron/services/contexts.cjs');
const { conversationLog } = require('../electron/services/conversation-log.cjs');
const { createSessionController } = require('../electron/services/session-controller.cjs');
const { createWorkflowStore } = require('../electron/services/workflows.cjs');
const { createProjectStore } = require('../electron/services/projects.cjs');

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

async function initGitRepo(dir) {
  await git(dir, 'init');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test User');
  await fs.writeFile(path.join(dir, 'base.txt'), 'linha 1\nlinha 2\n', 'utf8');
  await fs.writeFile(path.join(dir, 'remove-me.txt'), 'vai ser removido\n', 'utf8');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'init');
}

test('createUnifiedDiff gera hunks lineares e contagens corretas', () => {
  const diff1 = createUnifiedDiff('a.txt', 'um\ndois\ntres\n', 'um\ndois editado\ntres\nquatro\n');
  assert.equal(diff1.added, 2);
  assert.equal(diff1.removed, 1);
  assert.match(diff1.diff, /^--- a\/a\.txt/m);
  assert.match(diff1.diff, /^\+\+\+ b\/a\.txt/m);
  assert.match(diff1.diff, /^\+dois editado$/m);
  assert.match(diff1.diff, /^-dois$/m);

  const created = createUnifiedDiff('novo.txt', '', 'a\nb\n');
  assert.equal(created.added, 2);
  assert.equal(created.removed, 0);

  const deleted = createUnifiedDiff('del.txt', 'x\ny\nz\n', '');
  assert.equal(deleted.added, 0);
  assert.equal(deleted.removed, 3);
});

test('isSecretPath exclui segredos e permite templates .env', () => {
  for (const secret of [
    '.env',
    '.env.local',
    '.env.production',
    'config/.env.staging',
    'tls/server.pem',
    'tls/private.key',
    'certs/app.p12',
    'certs/app.pfx',
    'certs/keystore.jks',
    '.ssh/id_rsa',
    '.ssh/id_rsa.pub',
    '.ssh/id_ed25519',
    '.npmrc',
    '.netrc',
    '.pypirc',
    'credentials.json',
    'secrets/credentials-prod.json',
  ]) {
    assert.equal(isSecretPath(secret), true, `esperado segredo: ${secret}`);
  }
  for (const allowed of ['.env.example', '.env.sample', '.env.template', 'src/env.ts', 'config/settings.json']) {
    assert.equal(isSecretPath(allowed), false, `esperado permitido: ${allowed}`);
  }
});

test('restaura criação, edição e exclusão após reinício preservando edição local pré-tarefa e histórico Git', async t => {
  const root = await tempDir(t, 'arsenal-cp-git-');
  const repo = path.join(root, 'repo');
  const cpDir = path.join(root, 'session.checkpoints');
  await fs.mkdir(repo, { recursive: true });
  await initGitRepo(repo);

  // Edição local não commitada pré-tarefa
  await fs.writeFile(path.join(repo, 'base.txt'), 'edição local inicial\nlinha 2\n', 'utf8');
  await fs.writeFile(path.join(repo, 'untouched-local.txt'), 'arquivo local não commitado\n', 'utf8');

  const headBefore = await git(repo, 'rev-parse', 'HEAD');
  const refsBefore = await git(repo, 'show-ref');

  const store1 = createCheckpointStore(cpDir);
  const cp1Before = await store1.capture({ workingDirectory: repo, phase: 'before', turnId: 't1', label: 'Turno 1' });

  // Turno 1 edita base.txt
  await fs.writeFile(path.join(repo, 'base.txt'), 'alterado no turno 1\nlinha 2\n', 'utf8');
  const cp1After = await store1.capture({ workingDirectory: repo, phase: 'after', turnId: 't1', label: 'Turno 1' });

  // Turno 2 cria subdir/novo.txt e remove remove-me.txt
  const cp2Before = await store1.capture({ workingDirectory: repo, phase: 'before', turnId: 't2', label: 'Turno 2' });
  await fs.mkdir(path.join(repo, 'subdir', 'nested'), { recursive: true });
  await fs.writeFile(path.join(repo, 'subdir', 'nested', 'novo.txt'), 'criado no turno 2\n', 'utf8');
  await fs.unlink(path.join(repo, 'remove-me.txt'));
  await store1.capture({ workingDirectory: repo, phase: 'after', turnId: 't2', label: 'Turno 2' });

  // Simula reinício do app com nova instância da store
  const store2 = createCheckpointStore(cpDir);

  // Pré-visualização não altera disco
  const preview2 = await store2.previewRestore({ workingDirectory: repo, checkpointId: cp2Before.id });
  assert.equal(preview2.isGitRepo, true);
  assert.equal(preview2.counts.conflicts, 0);
  assert.deepEqual(
    preview2.files.map(f => [f.path, f.action]),
    [
      ['remove-me.txt', 'create'],
      ['subdir/nested/novo.txt', 'delete'],
    ],
  );
  // Edição local em untouched-local.txt não entra no delta
  assert.equal(preview2.files.some(f => f.path === 'untouched-local.txt'), false);

  // Restaura ao pré-turno 2
  const restore2 = await store2.applyRestore({
    workingDirectory: repo,
    checkpointId: cp2Before.id,
    stateToken: preview2.stateToken,
  });
  assert.equal(restore2.appliedCount, 2);
  assert.equal(await fs.readFile(path.join(repo, 'remove-me.txt'), 'utf8'), 'vai ser removido\n');
  await assert.rejects(fs.stat(path.join(repo, 'subdir', 'nested', 'novo.txt')));
  // Diretórios vazios criados pelo turno foram limpos
  await assert.rejects(fs.stat(path.join(repo, 'subdir')));
  // Checkpoint pre-restore criado
  const allAfter = await store2.list();
  assert.ok(allAfter.some(cp => cp.id === restore2.checkpointId && cp.kind === 'pre-restore'));

  // Restaura ao pré-turno 1 -> base.txt volta para a edição local pré-tarefa (não HEAD)
  const preview1 = await store2.previewRestore({ workingDirectory: repo, checkpointId: cp1Before.id });
  await store2.applyRestore({ workingDirectory: repo, checkpointId: cp1Before.id, stateToken: preview1.stateToken });
  assert.equal(await fs.readFile(path.join(repo, 'base.txt'), 'utf8'), 'edição local inicial\nlinha 2\n');
  assert.equal(await fs.readFile(path.join(repo, 'untouched-local.txt'), 'utf8'), 'arquivo local não commitado\n');

  // Histórico Git intocado
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(await git(repo, 'show-ref'), refsBefore);
  assert.equal(await git(repo, 'stash', 'list'), '');
  assert.notEqual(cp1After.id, cp1Before.id);
});

test('detecta edições posteriores do usuário (modified/created/deleted) e permite preservar arquivos desmarcados', async t => {
  const root = await tempDir(t, 'arsenal-cp-conflicts-');
  const dir = path.join(root, 'proj');
  const cpDir = path.join(root, 'cp');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'mod.txt'), 'v1\n', 'utf8');
  await fs.writeFile(path.join(dir, 'del.txt'), 'presente\n', 'utf8');

  const store = createCheckpointStore(cpDir);
  const cpBefore = await store.capture({ workingDirectory: dir, phase: 'before', turnId: 't1', label: 'T1' });
  await fs.writeFile(path.join(dir, 'mod.txt'), 'v2-turno\n', 'utf8');
  await store.capture({ workingDirectory: dir, phase: 'after', turnId: 't1', label: 'T1' });

  // Edições manuais posteriores
  await fs.writeFile(path.join(dir, 'mod.txt'), 'v3-manual\n', 'utf8');
  await fs.writeFile(path.join(dir, 'manual-new.txt'), 'manual\n', 'utf8');
  await fs.unlink(path.join(dir, 'del.txt'));

  const preview = await store.previewRestore({ workingDirectory: dir, checkpointId: cpBefore.id });
  assert.equal(preview.isGitRepo, false);
  const byPath = Object.fromEntries(preview.files.map(f => [f.path, f]));
  assert.equal(byPath['mod.txt'].action, 'modify');
  assert.equal(byPath['mod.txt'].conflict, 'modified-after-turn');
  assert.equal(byPath['manual-new.txt'].action, 'delete');
  assert.equal(byPath['manual-new.txt'].conflict, 'created-after-turn');
  assert.equal(byPath['del.txt'].action, 'create');
  assert.equal(byPath['del.txt'].conflict, 'deleted-after-turn');

  // Rejeita stateToken obsoleto (TOCTOU)
  await assert.rejects(
    store.applyRestore({ workingDirectory: dir, checkpointId: cpBefore.id, stateToken: 'token-invalido' }),
    /Atualize a prévia/,
  );

  // Restaura apenas mod.txt e del.txt, preservando manual-new.txt
  await store.applyRestore({
    workingDirectory: dir,
    checkpointId: cpBefore.id,
    stateToken: preview.stateToken,
    includePaths: ['mod.txt', 'del.txt'],
  });
  assert.equal(await fs.readFile(path.join(dir, 'mod.txt'), 'utf8'), 'v1\n');
  assert.equal(await fs.readFile(path.join(dir, 'del.txt'), 'utf8'), 'presente\n');
  assert.equal(await fs.readFile(path.join(dir, 'manual-new.txt'), 'utf8'), 'manual\n');
});

test('projeto fora de Git ignora diretórios pesados e restaura normalmente', async t => {
  const root = await tempDir(t, 'arsenal-cp-nogit-');
  const dir = path.join(root, 'plain');
  const cpDir = path.join(root, 'cp');
  await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(dir, '.arsenal'), { recursive: true });
  await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'ignored', 'utf8');
  await fs.writeFile(path.join(dir, '.arsenal', 'meta.json'), '{}', 'utf8');
  await fs.writeFile(path.join(dir, 'index.js'), 'console.log(1);\n', 'utf8');

  const store = createCheckpointStore(cpDir);
  const cpBefore = await store.capture({ workingDirectory: dir, phase: 'before', turnId: 't1' });
  await fs.writeFile(path.join(dir, 'index.js'), 'console.log(2);\n', 'utf8');
  await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'changed', 'utf8');

  const preview = await store.previewRestore({ workingDirectory: dir, checkpointId: cpBefore.id });
  assert.equal(preview.isGitRepo, false);
  assert.deepEqual(preview.files.map(f => f.path), ['index.js']);
  await store.applyRestore({ workingDirectory: dir, checkpointId: cpBefore.id, stateToken: preview.stateToken });
  assert.equal(await fs.readFile(path.join(dir, 'index.js'), 'utf8'), 'console.log(1);\n');
  // node_modules permanece intocado
  assert.equal(await fs.readFile(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'changed');
});

test('exclui segredos, arquivos > 5MB, symlinks e caminhos fora da raiz', async t => {
  const root = await tempDir(t, 'arsenal-cp-sec-');
  const dir = path.join(root, 'proj');
  const outsideFile = path.join(root, 'outside.txt');
  const cpDir = path.join(root, 'cp');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(outsideFile, 'segredo-externo', 'utf8');
  await fs.writeFile(path.join(dir, '.env'), 'API_KEY=123', 'utf8');
  await fs.writeFile(path.join(dir, '.env.example'), 'API_KEY=', 'utf8');
  await fs.writeFile(path.join(dir, 'credentials.json'), '{"secret":1}', 'utf8');
  await fs.writeFile(path.join(dir, 'private.key'), 'KEY', 'utf8');
  await fs.writeFile(path.join(dir, 'huge.bin'), Buffer.alloc(MAX_CHECKPOINT_FILE_SIZE + 16, 65));
  await fs.writeFile(path.join(dir, 'ok.txt'), 'ok\n', 'utf8');

  let symlinkCreated = false;
  try {
    await fs.symlink(outsideFile, path.join(dir, 'escape-link.txt'));
    symlinkCreated = true;
  } catch {
    // Em alguns ambientes Windows sem privilégio, symlink pode falhar; validamos resolveWithinRoot também.
  }

  await assert.rejects(resolveWithinRoot(dir, '../outside.txt'), /fora do projeto/);
  await assert.rejects(resolveWithinRoot(dir, path.resolve(outsideFile)), /fora do projeto/);

  const store = createCheckpointStore(cpDir);
  const cp = await store.capture({ workingDirectory: dir, phase: 'before', turnId: 't1' });
  assert.equal(cp.skipped.secrets, 3);
  assert.equal(cp.skipped.tooLarge, 1);
  if (symlinkCreated) {
    assert.equal(cp.skipped.outsideRoot, 1);
  }

  const full = await store.get(cp.id);
  assert.ok(full.files['ok.txt']);
  assert.ok(full.files['.env.example']);
  assert.equal(full.files['.env'], undefined);
  assert.equal(full.files['credentials.json'], undefined);
  assert.equal(full.files['private.key'], undefined);
  assert.equal(full.files['huge.bin'], undefined);
  assert.equal(full.files['escape-link.txt'], undefined);

  // Modifica .env e ok.txt; restore restaura ok.txt mas nunca sobrescreve .env
  await fs.writeFile(path.join(dir, '.env'), 'API_KEY=MODIFIED', 'utf8');
  await fs.writeFile(path.join(dir, 'ok.txt'), 'changed\n', 'utf8');
  const preview = await store.previewRestore({ workingDirectory: dir, checkpointId: cp.id });
  assert.deepEqual(preview.files.map(f => f.path), ['ok.txt']);
  await store.applyRestore({ workingDirectory: dir, checkpointId: cp.id, stateToken: preview.stateToken });
  assert.equal(await fs.readFile(path.join(dir, '.env'), 'utf8'), 'API_KEY=MODIFIED');
  assert.equal(await fs.readFile(path.join(dir, 'ok.txt'), 'utf8'), 'ok\n');
});

test('retenção preserva baseline inicial + janela recente de 30 checkpoints e limpa blobs órfãos via GC', async t => {
  const root = await tempDir(t, 'arsenal-cp-retention-');
  const dir = path.join(root, 'proj');
  const cpDir = path.join(root, 'cp');
  await fs.mkdir(dir, { recursive: true });

  const store = createCheckpointStore(cpDir);
  const ids = [];
  for (let i = 0; i < MAX_CHECKPOINTS + 5; i++) {
    await fs.writeFile(path.join(dir, 'counter.txt'), `versao-${i}\n`, 'utf8');
    const cp = await store.capture({ workingDirectory: dir, phase: i % 2 === 0 ? 'before' : 'after', turnId: `t-${i}` });
    ids.push(cp.id);
  }

  const listed = await store.list();
  assert.equal(listed.length, MAX_CHECKPOINTS);
  // Preserva o baseline inicial (índice 0) e os 29 mais recentes
  assert.equal(listed[0].id, ids[0]);
  assert.equal(listed[0].isBaseline, true);
  assert.equal(listed[1].id, ids[6]);
  assert.equal(listed.at(-1).id, ids.at(-1));

  const blobs = await fs.readdir(path.join(cpDir, 'blobs'));
  assert.equal(blobs.length, MAX_CHECKPOINTS);
});

test('deleteAgent remove .checkpoints e restoreCheckpoint preserva workflow, plan-review e handoffs', async t => {
  const root = await tempDir(t, 'arsenal-cp-controller-');
  const profile = path.join(root, 'profile');
  const projectDir = path.join(root, 'proj');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'main.js'), 'v1\n', 'utf8');

  const storage = await memory.openProjectStorage(profile, projectDir);
  const sessionId = randomUUID();
  const run = await memory.startRun(storage, 'geral', {
    id: sessionId,
    agent: 'Claude Code',
    driver: 'claude',
    mode: 'interactive',
    integrated: true,
    task: 'Teste workflow',
  });
  await run.workflow({
    id: 'wf-1',
    name: 'Fluxo',
    status: 'paused',
    stepId: 'step-2',
    steps: [{ id: 'step-2', name: 'Etapa 2', kind: 'text', transitions: [] }],
    stepStates: {},
  });
  await run.planReview({ id: 'pr-1', status: 'approved', title: 'Plano' });
  await memory.saveHandoff(storage, 'geral', sessionId, 'Repasse importante');

  const cpDir = memory.sessionCheckpointsDir(storage, 'geral', sessionId);
  const store = createCheckpointStore(cpDir);
  const cpBefore = await store.capture({ workingDirectory: projectDir, phase: 'before', turnId: 't1', label: 'Passo 1' });
  await fs.writeFile(path.join(projectDir, 'main.js'), 'v2\n', 'utf8');
  await store.capture({ workingDirectory: projectDir, phase: 'after', turnId: 't1', label: 'Passo 1' });

  const initialLog = conversationLog();
  initialLog.add({ kind: 'user', text: 'Editar main.js', checkpointId: cpBefore.id, checkpointPhase: 'before' });
  await run.conversation(initialLog.history());
  await run.finish(0, 'ok');

  const sessions = new Map();
  const activeMemoryRuns = new Map();
  const deletingSessions = new Map();
  const emitted = [];

  const controller = createSessionController({
    sessions,
    drivers: {},
    registry: { load: async () => [] },
    workflowStore: createWorkflowStore(profile),
    projectStore: () => createProjectStore(profile),
    telemetryHistory: null,
    activeMemoryRuns,
    deletingSessions,
    getProject: () => projectDir,
    selectedMemory: () => storage,
    activateProject: async () => {},
    snapshot: async () => ({}),
    withMemory: (_s, fn) => fn(),
    launchSession: async () => { throw new Error('unused'); },
    stopSession: async () => {},
    prepareSessionTransfer: async () => ({ prompt: '', images: [] }),
    onEmit: event => emitted.push(event),
  });

  const convBefore = await controller.readConversation(projectDir, 'geral', sessionId);
  assert.equal(convBefore.checkpoints.length, 2);

  const preview = await controller.previewCheckpoint(projectDir, 'geral', sessionId, cpBefore.id);
  assert.equal(preview.hasWorkflow, true);

  const restoreRes = await controller.restoreCheckpoint(projectDir, 'geral', sessionId, cpBefore.id, {
    stateToken: preview.stateToken,
  });
  assert.equal(await fs.readFile(path.join(projectDir, 'main.js'), 'utf8'), 'v1\n');

  // Workflow, plan-review e handoffs permanecem intactos
  assert.equal((await memory.readWorkflow(storage, 'geral', sessionId)).stepId, 'step-2');
  assert.equal((await memory.readPlanReview(storage, 'geral', sessionId)).status, 'approved');
  assert.equal((await memory.readAgent(storage, 'geral', sessionId)).handoff, 'Repasse importante');

  // Histórico linear recebe entrada notice com pre-restore checkpointId
  const convAfter = await controller.readConversation(projectDir, 'geral', sessionId);
  const lastEntry = convAfter.entries.at(-1);
  assert.equal(lastEntry.kind, 'notice');
  assert.equal(lastEntry.checkpointId, restoreRes.checkpointId);
  assert.equal(lastEntry.checkpointPhase, 'pre-restore');

  // Desfazer restauração via pre-restore checkpoint volta para v2
  const undoPreview = await controller.previewCheckpoint(projectDir, 'geral', sessionId, restoreRes.checkpointId);
  await controller.restoreCheckpoint(projectDir, 'geral', sessionId, restoreRes.checkpointId, {
    stateToken: undoPreview.stateToken,
  });
  assert.equal(await fs.readFile(path.join(projectDir, 'main.js'), 'utf8'), 'v2\n');

  // deleteAgent limpa diretório .checkpoints
  assert.ok(await fs.stat(cpDir));
  await memory.deleteAgent(storage, 'geral', sessionId);
  await assert.rejects(fs.stat(cpDir));
});
