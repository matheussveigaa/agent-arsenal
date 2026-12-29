const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDrivers } = require('../../electron/providers/registry.cjs');
const { createTelemetryService, projectStorageKey } = require('../../electron/services/telemetry.cjs');
const { createTelemetryScanner } = require('../../electron/services/telemetry-scan.cjs');
const { registerTelemetryIpc } = require('../../electron/ipc/telemetry.ipc.cjs');

const PROVIDERS = Object.keys(createDrivers());
const AGENT_NAMES = { claude: 'Claude Code', codex: 'OpenAI Codex', antigravity: 'Antigravity' };

async function makeRoot(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function sessionRecord(index, driver, total = 100) {
  return {
    id: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
    driver,
    agent: AGENT_NAMES[driver] ?? driver,
    mode: 'interactive',
    model: 'modelo-teste',
    startedAt: '2026-12-05T10:00:00.000Z',
    endedAt: '2026-12-05T10:05:00.000Z',
    usage: { total, byProvider: { [driver]: total } },
  };
}

async function writeSession(storage, record, contextId = 'geral') {
  const dir = path.join(storage, 'contexts', contextId, 'sessions');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${record.id}.json`);
  await fs.writeFile(file, JSON.stringify(record));
  return file;
}

function mockDrivers(onDetect = () => {}) {
  return Object.fromEntries(Object.entries(createDrivers()).map(([id, driver]) => [id, {
    id: driver.id,
    displayName: driver.displayName,
    binaryName: driver.binaryName,
    detectBinaryPath: async () => { onDetect(id); return `/bin/${id}`; },
  }]));
}

function createService(userData, project, overrides = {}) {
  return createTelemetryService({
    userDataDir: userData,
    homeDir: path.dirname(userData),
    drivers: mockDrivers(overrides.onDetect),
    sessions: overrides.sessions ?? new Map(),
    projectStore: () => ({ load: async () => ({ selected: project, projects: [{ directory: project }] }) }),
    getProject: () => project,
    getProjectMemory: () => path.join(userData, 'context-memory', projectStorageKey(project)),
    getProcessMemoryByPids: overrides.getProcessMemoryByPids,
    getAppMetrics: () => [],
  });
}

async function treeSize(directory) {
  let bytes = 0;
  let files = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const inner = await treeSize(full);
      bytes += inner.bytes;
      files += inner.files;
    } else if (entry.isFile()) {
      bytes += (await fs.stat(full)).size;
      files += 1;
    }
  }
  return { bytes, files };
}

test('scanner reaproveita sessões inalteradas e relê só as que mudaram (mtime/tamanho)', async t => {
  const root = await makeRoot(t, 'arsenal-scan-incremental-');
  const userData = path.join(root, 'userData');
  const storage = path.join(userData, 'context-memory', 'chave-projeto');
  const files = [];
  for (let i = 1; i <= 5; i += 1) files.push(await writeSession(storage, sessionRecord(i, PROVIDERS[i % PROVIDERS.length])));
  const scanner = createTelemetryScanner({ userDataDir: userData, personalSkillsDir: path.join(root, 'skills') });

  const first = await scanner.scan();
  assert.equal(first.sessions.length, 5);
  assert.deepEqual(scanner.stats(), { ...scanner.stats(), files: 5, reads: 5, reused: 0 });

  await scanner.scan();
  assert.equal(scanner.stats().reads, 0, 'nada mudou: nenhuma leitura de JSON');
  assert.equal(scanner.stats().reused, 5);

  await fs.writeFile(files[2], JSON.stringify(sessionRecord(3, PROVIDERS[0], 9999)));
  const changed = await scanner.scan();
  assert.equal(scanner.stats().reads, 1, 'só o arquivo alterado é relido');
  assert.equal(changed.sessions.find(item => item.record.id === sessionRecord(3, PROVIDERS[0]).id).record.usage.total, 9999);

  await fs.rm(files[0]);
  assert.equal((await scanner.scan()).sessions.length, 4, 'sessão removida some do agregado');
});

test('scanner ignora JSON malformado sem relê-lo até o arquivo mudar e separa lixeira de sessões ativas', async t => {
  const root = await makeRoot(t, 'arsenal-scan-malformed-');
  const userData = path.join(root, 'userData');
  const storage = path.join(userData, 'context-memory', 'chave-projeto');
  await writeSession(storage, sessionRecord(1, 'claude'));
  const broken = path.join(storage, 'contexts', 'geral', 'sessions', 'quebrado.json');
  await fs.writeFile(broken, '{ nao eh json');
  await fs.writeFile(path.join(storage, 'contexts', 'geral', 'sessions', 'conversa.chat.json'), JSON.stringify(sessionRecord(2, 'codex')));
  const trashSessions = path.join(storage, 'trash', 'lixo-1', 'payload', 'sessions');
  await fs.mkdir(trashSessions, { recursive: true });
  await fs.writeFile(path.join(trashSessions, 'x.json'), JSON.stringify(sessionRecord(3, 'antigravity')));
  const scanner = createTelemetryScanner({ userDataDir: userData, personalSkillsDir: path.join(root, 'skills') });

  const scan = await scanner.scan();
  assert.deepEqual(scan.sessions.map(item => [item.record.id, item.inTrash]).sort(),
    [[sessionRecord(1, 'claude').id, false], [sessionRecord(3, 'antigravity').id, true]].sort());
  assert.equal(scan.projects['chave-projeto'].trashCount, 1);
  await scanner.scan();
  assert.equal(scanner.stats().reads, 0, 'malformado em cache não é relido');
});

test('scanner mede disco igual a uma contagem independente em uma única caminhada', async t => {
  const root = await makeRoot(t, 'arsenal-scan-disk-');
  const userData = path.join(root, 'userData');
  const storage = path.join(userData, 'context-memory', 'chave-projeto');
  await writeSession(storage, sessionRecord(1, 'claude'));
  await fs.mkdir(path.join(storage, 'contexts', 'geral', 'handoffs'), { recursive: true });
  await fs.writeFile(path.join(storage, 'contexts', 'geral', 'handoffs', 'a.md'), 'repasse');
  await fs.mkdir(path.join(userData, 'Cache', 'Cache_Data'), { recursive: true });
  await fs.writeFile(path.join(userData, 'Cache', 'Cache_Data', 'f_1'), Buffer.alloc(300, 1));
  await fs.writeFile(path.join(userData, 'workflows.json'), '{}');
  const scanner = createTelemetryScanner({ userDataDir: userData, personalSkillsDir: path.join(root, 'skills') });

  const scan = await scanner.scan();
  const expected = await treeSize(userData);
  // O arquivo de cache é gravado depois da caminhada, então só aparece na contagem independente.
  const cacheSize = (await fs.stat(scanner.cacheFilePath)).size;
  assert.equal(scan.totalBytes, expected.bytes - cacheSize);
  assert.equal(scan.totalFiles, expected.files - 1);
  assert.equal(scan.top.Cache.sizeBytes, 300);
  assert.equal(scan.projects['chave-projeto'].handoffs, 1);
  assert.equal(scan.projects['chave-projeto'].contexts, 1);
  assert.equal(scan.personalSkills.exists, false);
});

test('cache persistido restaura a varredura sem caminhar pelo disco e sobrevive a arquivo corrompido', async t => {
  const root = await makeRoot(t, 'arsenal-scan-persist-');
  const userData = path.join(root, 'userData');
  const storage = path.join(userData, 'context-memory', 'chave-projeto');
  for (let i = 1; i <= 3; i += 1) await writeSession(storage, sessionRecord(i, PROVIDERS[i % PROVIDERS.length], i * 10));
  const options = { userDataDir: userData, personalSkillsDir: path.join(root, 'skills') };
  const original = createTelemetryScanner(options);
  const scanned = await original.scan();
  await original.flush();

  const restarted = createTelemetryScanner(options);
  assert.equal(restarted.current(), null);
  const restored = await restarted.loadPersisted();
  assert.equal(restored.totalBytes, scanned.totalBytes);
  assert.deepEqual(restored.sessions.map(item => item.record.usage.total).sort(), [10, 20, 30]);
  await restarted.scan();
  assert.equal(restarted.stats().reads, 0, 'reinício reaproveita as entradas persistidas');

  await fs.writeFile(restarted.cacheFilePath, '{ corrompido');
  const recovered = createTelemetryScanner(options);
  assert.equal(await recovered.loadPersisted(), null);
  assert.equal((await recovered.scan()).sessions.length, 3);
});

for (const provider of PROVIDERS) {
  test('snapshot em cache abre sem esperar e converge para o completo · ' + provider, async t => {
    const root = await makeRoot(t, 'arsenal-cached-snapshot-');
    const userData = path.join(root, 'userData');
    const project = path.join(root, 'ProjetoCache');
    await fs.mkdir(project, { recursive: true });
    const storage = path.join(userData, 'context-memory', projectStorageKey(project));
    await writeSession(storage, sessionRecord(1, provider, 700));
    const service = createService(userData, project);

    const pending = await service.getCachedSnapshot();
    assert.equal(pending.scan.state, 'pending');
    assert.equal(pending.scan.scannedAt, null);
    assert.equal(pending.providers.find(item => item.id === provider).totalTokens, 0, 'sem varredura ainda: não inventa números');

    await service.warmUp();
    const cached = await service.getCachedSnapshot();
    assert.equal(cached.scan.state, 'fresh');
    const full = await service.getSnapshot();
    assert.deepEqual(cached.providers.map(({ id, totalTokens, totalSessions }) => ({ id, totalTokens, totalSessions })),
      full.providers.map(({ id, totalTokens, totalSessions }) => ({ id, totalTokens, totalSessions })));
    assert.equal(cached.providers.find(item => item.id === provider).totalTokens, 700);
    assert.equal(cached.disk.totalUserDataBytes > 0, true);
    assert.equal(cached.disk.projects[0].sessionsCount, 1);
  });
}

test('snapshot completo enxerga sessão alterada em disco; os demais provedores permanecem iguais', async t => {
  const root = await makeRoot(t, 'arsenal-cached-change-');
  const userData = path.join(root, 'userData');
  const project = path.join(root, 'ProjetoMuda');
  const storage = path.join(userData, 'context-memory', projectStorageKey(project));
  for (const [index, provider] of PROVIDERS.entries()) await writeSession(storage, sessionRecord(index + 1, provider, 100));
  const service = createService(userData, project);

  const before = await service.getSnapshot();
  await writeSession(storage, sessionRecord(1, PROVIDERS[0], 4242));
  const after = await service.getSnapshot();
  const totals = snapshot => Object.fromEntries(snapshot.providers.map(item => [item.id, item.totalTokens]));
  assert.equal(totals(after)[PROVIDERS[0]], 4242);
  for (const provider of PROVIDERS.slice(1)) assert.equal(totals(after)[provider], totals(before)[provider]);
});

test('detecção de CLIs e memória dos filhos são reaproveitadas entre sondagens rápidas', async t => {
  const root = await makeRoot(t, 'arsenal-cached-probes-');
  const userData = path.join(root, 'userData');
  const project = path.join(root, 'ProjetoProbes');
  await fs.mkdir(userData, { recursive: true });
  const detections = [];
  let memorySamples = 0;
  const live = new Map([['live-1', {
    driver: PROVIDERS[0], name: 'Agente', mode: 'interactive', exited: false, handoffQueue: new Set(),
    usage: { total: 5 }, pty: { state: () => ({ running: true }), getPids: () => [4321] },
  }]]);
  const service = createService(userData, project, {
    sessions: live,
    onDetect: id => detections.push(id),
    getProcessMemoryByPids: async pids => { memorySamples += 1; return new Map(pids.map(pid => [pid, 1024])); },
  });

  const first = await service.getCachedSnapshot();
  await service.getCachedSnapshot();
  await service.getCachedSnapshot();
  assert.equal(detections.length, PROVIDERS.length, 'where/which roda uma vez por provedor, não a cada sondagem');
  assert.equal(memorySamples, 1, 'amostra de memória dos CLIs reaproveitada');
  assert.equal(first.providers.every(item => item.available), true);
  await service.warmUp(); // Aguarda a varredura em background antes de remover o diretório temporário.
});

test('payload por provedor é limitado mas totais continuam completos', async t => {
  const root = await makeRoot(t, 'arsenal-cached-cap-');
  const userData = path.join(root, 'userData');
  const project = path.join(root, 'ProjetoCap');
  const memory = path.join(userData, 'context-memory');
  const projectRoots = Array.from({ length: 30 }, (_, i) => path.join(memory, `proj-${String(i).padStart(2, '0')}`));
  for (const [index, storage] of projectRoots.entries()) await writeSession(storage, sessionRecord(index + 1, PROVIDERS[0], 10));
  const service = createService(userData, project);

  const snapshot = await service.getSnapshot();
  const provider = snapshot.providers.find(item => item.id === PROVIDERS[0]);
  assert.equal(provider.totalSessions, 30);
  assert.equal(provider.totalTokens, 300);
  assert.equal(provider.byProject.length, 20);
  assert.equal(snapshot.disk.projects.length, 30);
});

test('IPC entrega o cache por padrão e só espera a varredura completa com force', async () => {
  const calls = [];
  const handlers = new Map();
  const mainFrame = {};
  registerTelemetryIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, {
    telemetryService: {
      getSnapshot: async () => { calls.push('full'); return { kind: 'full' }; },
      getCachedSnapshot: async () => { calls.push('cached'); return { kind: 'cached' }; },
      refreshLimits: async () => ({}),
      isAllowedPath: () => false,
    },
    shell: {},
    getWindow: () => ({ webContents: { mainFrame } }),
  });
  const event = { senderFrame: mainFrame };
  const handler = handlers.get('telemetry:snapshot');

  assert.deepEqual(await handler(event), { kind: 'cached' });
  assert.deepEqual(await handler(event, {}), { kind: 'cached' });
  assert.deepEqual(await handler(event, { force: 'sim' }), { kind: 'cached' }, 'só true literal força');
  assert.deepEqual(await handler(event, { force: true }), { kind: 'full' });
  assert.deepEqual(calls, ['cached', 'cached', 'cached', 'full']);
});
