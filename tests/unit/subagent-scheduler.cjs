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
