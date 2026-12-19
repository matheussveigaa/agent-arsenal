const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createSubagentScheduler, normalizeSubagentScope, subagentResources } = require('../../electron/services/subagent-scheduler.cjs');

async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-scopes-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('normaliza caminhos relativos e rejeita evasão, caminhos absolutos e curingas', () => {
  assert.deepEqual(normalizeSubagentScope({ read: ['src\\api', './src/api/', ''], write: ['.'] }), { read: ['src/api'], write: ['.'] });
  assert.equal(normalizeSubagentScope({ write: [''] }), undefined);
  for (const invalid of ['../config', 'src/../config', '/src', 'C:\\src', '\\\\server\\src', 'src/*.ts', 'src./a']) {
    assert.throws(() => normalizeSubagentScope({ write: [invalid] }));
  }
  assert.throws(() => normalizeSubagentScope({ read: 'src' }));
});

test('aplica três vagas globais, admite leituras sobrepostas e mantém as vagas até a liberação', async t => {
  const root = await workspace(t);
  const scheduler = createSubagentScheduler();
  const resources = scope => subagentResources(root, normalizeSubagentScope(scope));
  const shared = await resources({ read: ['src'] });
  const tickets = await Promise.all([
    scheduler.acquire({ resources: shared }), scheduler.acquire({ resources: shared }),
    scheduler.acquire({ resources: await resources({ write: ['tests/a.ts'] }) }),
  ]);
  let waiting = 0;
  const fourth = scheduler.acquire({ resources: await resources({ write: ['tests/b.ts'] }), onWait: () => waiting++ });
  await Promise.resolve();
  assert.equal(waiting, 1);
  tickets[0]();
  const release = await fourth;
  tickets[0]();
  const abort = new AbortController();
  const fifth = scheduler.acquire({ resources: shared, signal: abort.signal, onWait: () => waiting++ });
  await Promise.resolve();
  assert.equal(waiting, 2);
  abort.abort(new Error('Cancelado em fila.'));
  await assert.rejects(fifth, /Cancelado em fila/);
  release();
  tickets.slice(1).forEach(done => done());
  const later = await scheduler.acquire({ resources: shared });
  later();
});

test('serializa escrita e leitura no mesmo caminho, preservando paralelismo em pastas independentes', async t => {
  const root = await workspace(t);
  const scheduler = createSubagentScheduler();
  const claim = async (scope, onWait = undefined) => scheduler.acquire({ resources: await subagentResources(root, normalizeSubagentScope(scope)), onWait });
  const edited = await claim({ write: ['src/api'] });
  let notify;
  const isWaiting = new Promise(resolve => { notify = resolve; });
  const reader = claim({ read: ['src/api/index.ts'] }, notify);
  await isWaiting;
  const unrelated = await claim({ write: ['src/api-client/index.ts'] });
  const legacyWaiting = Promise.withResolvers();
  const legacy = claim(undefined, legacyWaiting.resolve);
  await legacyWaiting.promise;
  edited();
  const readDone = await reader;
  readDone();
  unrelated();
  const legacyDone = await legacy;
  legacyDone();
});

test('resolve aliases do sistema de arquivos e bloqueia escopos que atravessam um link externo', async t => {
  const root = await workspace(t);
  const external = await workspace(t);
  const realDirectory = path.join(root, 'real');
  await fs.mkdir(realDirectory);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(realDirectory, path.join(root, 'alias'), kind);
  await fs.symlink(external, path.join(root, 'external'), kind);
  const scope = normalizeSubagentScope({ read: ['alias/sub/file.ts'], write: ['real'] });
  const { read, write } = await subagentResources(root, scope);
  assert.equal(read[0], path.join(write[0], 'sub', 'file.ts'));
  await assert.rejects(subagentResources(root, normalizeSubagentScope({ read: ['external/a'] })), /fora da pasta/);
});

test('explore sem escopo usa leitura paralela e inspect/cancel/releaseById controlam a fila sem travar', async t => {
  const root = await workspace(t);
  let changes = 0;
  const scheduler = createSubagentScheduler(2, { onChange: () => changes++ });
  const readOnly = await subagentResources(root, undefined, { readOnly: true });
  assert.deepEqual(readOnly.write, []);
  assert.equal(readOnly.read.length, 1);

  const r1 = await scheduler.acquire({ resources: readOnly, meta: { id: 'r1', parentId: 'p1', task: 'Explorar A' } });
  const r2 = await scheduler.acquire({ resources: readOnly, meta: { id: 'r2', parentId: 'p1', task: 'Explorar B' } });

  let waitInfo;
  const queuedByLimit = scheduler.acquire({
    resources: readOnly,
    meta: { id: 'r3', parentId: 'p1', task: 'Explorar C' },
    onWait: info => { waitInfo = info; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waitInfo.waitReason, 'slot_limit');
  assert.equal(waitInfo.position, 1);
  assert.equal(waitInfo.blockedBy.length, 2);

  const state = scheduler.inspect({ parentId: 'p1' });
  assert.equal(state.activeCount, 2);
  assert.equal(state.pendingCount, 1);
  assert.equal(state.pending[0].id, 'r3');
  assert.equal(state.pending[0].waitReason, 'slot_limit');

  // Cancelamento direto da fila por ID libera sem precisar abortar o orquestrador inteiro
  assert.equal(scheduler.cancel('r3', new Error('Cancelado via UI')), true);
  await assert.rejects(queuedByLimit, /Cancelado via UI/);
  assert.equal(scheduler.inspect().pendingCount, 0);

  // releaseById libera uma vaga presa e admite imediatamente o próximo
  const waitingWriter = scheduler.acquire({
    resources: await subagentResources(root, normalizeSubagentScope({ write: ['src'] })),
    meta: { id: 'w1', parentId: 'p1', task: 'Editar src' },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduler.inspect().pending[0].waitReason, 'slot_limit');
  assert.equal(scheduler.releaseById('r1'), true);
  assert.equal(scheduler.releaseById('r2'), true);
  const releaseWriter = await waitingWriter;
  assert.ok(changes > 0);
  releaseWriter();
  // idempotência de release
  r1();
  r2();
});

test('entrada sem escopo em espera não bloqueia escopos disjuntos imediatamente e respeita proteção contra starvation', async t => {
  const root = await workspace(t);
  const scheduler = createSubagentScheduler(3);
  const writeApi = await subagentResources(root, normalizeSubagentScope({ write: ['src/api'] }));
  const rootWrite = await subagentResources(root, undefined);
  const readDocs = await subagentResources(root, normalizeSubagentScope({ read: ['docs'] }));

  const holdApi = await scheduler.acquire({ resources: writeApi, meta: { id: 'api', task: 'Editar API' } });
  let rootWait;
  const waitingRoot = scheduler.acquire({
    resources: rootWrite,
    meta: { id: 'root-job', task: 'Tarefa sem escopo' },
    onWait: info => { rootWait = info; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rootWait.waitReason, 'scope_conflict');
  assert.equal(rootWait.blockedBy[0].id, 'api');

  // Leitura em docs não conflita com src/api e não deve ficar travada atrás de root-job
  const docs1 = await scheduler.acquire({ resources: readDocs, meta: { id: 'docs-1', task: 'Ler docs 1' } });
  docs1();
  const docs2 = await scheduler.acquire({ resources: readDocs, meta: { id: 'docs-2', task: 'Ler docs 2' } });
  docs2();
  const docs3 = await scheduler.acquire({ resources: readDocs, meta: { id: 'docs-3', task: 'Ler docs 3' } });
  docs3();

  // Após 3 bypasses, proteção contra starvation impede fura-fila infinito
  let starvedGuardWait;
  const docs4 = scheduler.acquire({
    resources: readDocs,
    meta: { id: 'docs-4', task: 'Ler docs 4' },
    onWait: info => { starvedGuardWait = info; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starvedGuardWait.waitReason, 'scope_conflict');

  holdApi();
  const releaseRoot = await waitingRoot;
  releaseRoot();
  const releaseDocs4 = await docs4;
  releaseDocs4();
});
