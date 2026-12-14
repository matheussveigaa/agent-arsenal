const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDrivers } = require('../../electron/providers/registry.cjs');
const { createProjectStore } = require('../../electron/services/projects.cjs');
const { createTelemetryHistoryStore } = require('../../electron/services/telemetry-history.cjs');
const { createTelemetryService, projectStorageKey } = require('../../electron/services/telemetry.cjs');
const { registerTelemetryIpc } = require('../../electron/ipc/telemetry.ipc.cjs');
const { tokenSnapshot, accumulateProviderUsage, aggregateOrchestratorUsage } = require('../../electron/providers/usage.cjs');

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

for (const id of Object.keys(createDrivers())) {
  test('telemetria isola falha e recupera consulta sem cotas · ' + id, async t => {
    const userDataDir = await makeTempDir('arsenal-quota-');
    t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
    let failed = true;
    const service = createTelemetryService({
      userDataDir, homeDir: userDataDir, drivers: mockDrivers(),
      projectStore: () => ({ load: async () => ({ projects: [], selected: null }) }),
      probeProviderLimits: async driver => {
        if (failed && driver === id) throw new Error('offline');
        return [];
      },
    });
    const failures = snapshot => snapshot.providers.filter(p => p.limitQueryFailed).map(p => p.id);
    assert.deepEqual(failures(await service.refreshLimits()), [id]);
    assert.deepEqual(failures(await service.getSnapshot()), [id]);
    failed = false;
    assert.deepEqual(failures(await service.refreshLimits()), []);
  });
}

function mockDrivers(available = { claude: '/bin/claude', codex: '/bin/codex', antigravity: '/bin/agy' }) {
  const real = createDrivers();
  const wrapped = {};
  for (const [id, driver] of Object.entries(real)) {
    wrapped[id] = {
      id: driver.id,
      displayName: driver.displayName,
      binaryName: driver.binaryName,
      detectBinaryPath: async () => available[id] ?? null,
    };
  }
  return wrapped;
}

async function writeSessionJson(storagePath, contextId, session) {
  const dir = path.join(storagePath, 'contexts', contextId, 'sessions');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${session.id}.json`), JSON.stringify(session, null, 2));
}

test('tokenSnapshot e accumulateProviderUsage preservam uso multi-provedor', () => {
  const initial = tokenSnapshot({ total: 100, current: 40, byProvider: { claude: 100, invalid: -5 } });
  assert.deepEqual(initial, { total: 100, current: 40, nativeTotal: undefined, byProvider: { claude: 100 } });

  const afterCodex = accumulateProviderUsage(initial.byProvider, 'codex', 250);
  assert.deepEqual(afterCodex, { claude: 100, codex: 250 });

  const afterAntigravity = accumulateProviderUsage(afterCodex, 'antigravity', 75);
  assert.deepEqual(afterAntigravity, { claude: 100, codex: 250, antigravity: 75 });
});

test('telemetry-history persiste sessões excluídas, lixeira purgada e limites por provedor', async t => {
  const userData = await makeTempDir('arsenal-telemetry-hist-');
  t.after(() => fs.rm(userData, { recursive: true, force: true }));

  const store = createTelemetryHistoryStore(userData);
  await store.recordDeletedSession({
    id: '11111111-1111-1111-1111-111111111111',
    driver: 'codex',
    agent: 'OpenAI Codex',
    mode: 'interactive',
    model: 'gpt-5.4',
    startedAt: '2026-12-01T10:00:00.000Z',
    endedAt: '2026-12-01T10:05:00.000Z',
    usage: { total: 900, byProvider: { claude: 400, codex: 500 } },
  });

  // Purged trash folder with an antigravity session
  const storage = path.join(userData, 'context-memory', 'abc');
  const trashId = '22222222-2222-2222-2222-222222222222';
  const trashSessions = path.join(storage, 'trash', trashId, 'payload', 'sessions');
  await fs.mkdir(trashSessions, { recursive: true });
  await fs.writeFile(path.join(trashSessions, '33333333-3333-3333-3333-333333333333.json'), JSON.stringify({
    id: '33333333-3333-3333-3333-333333333333',
    driver: 'antigravity',
    agent: 'Antigravity',
    mode: 'background-subagent',
    model: 'gemini-2.5-pro',
    startedAt: '2026-12-02T11:00:00.000Z',
    usage: { total: 320 },
  }));
  await store.recordPurgedTrash(storage, trashId);

  await store.recordLimits('antigravity', [{ id: 'agy:0:gemini-5h', name: 'Gemini Models', remaining: 85, minutes: 300, updatedAt: 1700000000000 }]);

  // Reload from disk with a new store instance
  const reloaded = await createTelemetryHistoryStore(userData).load();
  assert.equal(reloaded.archivedByProvider.claude.tokens, 400);
  assert.equal(reloaded.archivedByProvider.codex.tokens, 500);
  assert.equal(reloaded.archivedByProvider.codex.sessions, 1);
  assert.equal(reloaded.archivedByProvider.codex.orchestrators, 1);
  assert.equal(reloaded.archivedByProvider.antigravity.tokens, 320);
  assert.equal(reloaded.archivedByProvider.antigravity.subagents, 1);
  assert.equal(reloaded.providerLimits.antigravity[0].remaining, 85);
});

test('telemetryService agrega memória da máquina, provedores (Claude/Codex/Antigravity) e espaço em disco', async t => {
  const root = await makeTempDir('arsenal-telemetry-svc-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const userData = path.join(root, 'userData');
  const homeDir = path.join(root, 'home');
  const projectA = path.join(root, 'ProjetoAlfa');
  const projectB = path.join(root, 'ProjetoBeta');
  await Promise.all([userData, homeDir, projectA, projectB].map(dir => fs.mkdir(dir, { recursive: true })));

  // Populate config files and Electron cache
  const projects = createProjectStore(userData);
  await projects.select(projectA, [projectA, projectB]);
  await fs.writeFile(path.join(userData, 'workflows.json'), JSON.stringify({ version: 1, workflows: [] }));
  await fs.writeFile(path.join(userData, 'telegram.json'), JSON.stringify({ enabled: false }));
  await fs.mkdir(path.join(userData, 'Cache'), { recursive: true });
  await fs.writeFile(path.join(userData, 'Cache', 'blob.bin'), Buffer.alloc(4096, 1));
  await fs.mkdir(path.join(homeDir, '.agent-arsenal', 'skills', 'custom'), { recursive: true });
  await fs.writeFile(path.join(homeDir, '.agent-arsenal', 'skills', 'custom', 'SKILL.md'), '# Skill');

  // Create project memory folders
  const storageA = path.join(userData, 'context-memory', projectStorageKey(projectA));
  const storageB = path.join(userData, 'context-memory', projectStorageKey(projectB));
  const orphanStorage = path.join(userData, 'context-memory', 'deadbeef1234567890');
  await fs.mkdir(path.join(storageA, 'contexts', 'geral', 'handoffs'), { recursive: true });
  await fs.writeFile(path.join(storageA, 'contexts', 'geral', 'handoffs', 's1.md'), 'Repasse teste');

  // Write sessions across all 3 providers
  await writeSessionJson(storageA, 'geral', {
    id: '11111111-1111-1111-1111-111111111111',
    driver: 'claude',
    agent: 'Claude Code',
    mode: 'interactive',
    model: 'claude-sonnet-4-6',
    startedAt: '2026-12-05T10:00:00.000Z',
    endedAt: '2026-12-05T10:15:00.000Z',
    usage: { total: 1200 },
  });

  // Live session in memory whose in-memory usage (2500) is ahead of disk snapshot (2000)
  const liveSessionId = '22222222-2222-2222-2222-222222222222';
  await writeSessionJson(storageA, 'geral', {
    id: liveSessionId,
    driver: 'codex',
    agent: 'OpenAI Codex',
    mode: 'interactive',
    model: 'gpt-5.4',
    startedAt: '2026-12-06T12:00:00.000Z',
    usage: { total: 2000, byProvider: { codex: 2000 } },
  });

  // Antigravity session in projectB + orphan project session
  await writeSessionJson(storageB, 'geral', {
    id: '33333333-3333-3333-3333-333333333333',
    driver: 'antigravity',
    agent: 'Antigravity',
    mode: 'background-subagent',
    effective: { model: 'gemini-2.5-pro' },
    startedAt: '2026-12-06T14:00:00.000Z',
    usage: { total: 850, byProvider: { antigravity: 850 } },
  });
  await writeSessionJson(orphanStorage, 'geral', {
    id: '44444444-4444-4444-4444-444444444444',
    driver: 'claude',
    agent: 'Claude Code',
    mode: 'interactive',
    startedAt: '2026-12-04T09:00:00.000Z',
    usage: { total: 300 },
  });

  // Historical deleted session
  const telemetryHistory = createTelemetryHistoryStore(userData);
  await telemetryHistory.recordDeletedSession({
    id: '55555555-5555-5555-5555-555555555555',
    driver: 'antigravity',
    agent: 'Antigravity',
    mode: 'interactive',
    model: 'gemini-2.5-pro',
    startedAt: '2026-12-01T08:00:00.000Z',
    usage: { total: 150 },
  });

  const sessions = new Map([
    [liveSessionId, {
      driver: 'codex',
      name: 'OpenAI Codex',
      mode: 'interactive',
      directory: projectA,
      contextId: 'geral',
      title: 'Refatorar API',
      exited: false,
      handoffQueue: new Set(),
      log: 'saida terminal',
      output: 'buffer',
      usage: { total: 2500, current: 500, byProvider: { codex: 2500 } },
      limits: [{ id: 'codex:primary', remaining: 76, minutes: 300, updatedAt: 1700000001000 }],
      pty: {
        state: () => ({ running: true }),
        getPids: () => [9001],
      },
    }],
  ]);

  let probeCalls = [];
  const service = createTelemetryService({
    userDataDir: userData,
    homeDir,
    drivers: mockDrivers(),
    sessions,
    projectStore: () => projects,
    getProject: () => projectA,
    getProjectMemory: () => storageA,
    telemetryHistory,
    getAppMetrics: () => [
      { pid: 100, type: 'Browser', memory: { workingSetSize: 100 * 1024, peakWorkingSetSize: 120 * 1024 }, cpu: { percentCPUUsage: 2.5 } },
      { pid: 101, type: 'Tab', memory: { workingSetSize: 150 * 1024 }, cpu: { percentCPUUsage: 4.0 } },
    ],
    getSystemMemory: () => ({
      totalBytes: 16 * 1024 * 1024 * 1024,
      freeBytes: 8 * 1024 * 1024 * 1024,
      cpuCount: 8,
      uptimeSeconds: 3665,
      nodeMemory: { rss: 80 * 1024 * 1024, heapUsed: 30 * 1024 * 1024, heapTotal: 60 * 1024 * 1024 },
    }),
    getProcessMemoryByPids: async pids => new Map(pids.map(pid => [pid, 50 * 1024 * 1024])),
    probeProviderLimits: async driverId => {
      probeCalls.push(driverId);
      if (driverId === 'claude') {
        return [{ id: 'five_hour', remaining: 63, resetsAt: 2000000000, updatedAt: 1700000005000 }];
      }
      if (driverId === 'antigravity') {
        return [{ id: 'agy:0:gemini-5h', name: 'Gemini Models', remaining: 91, minutes: 300, updatedAt: 1700000005000 }];
      }
      return [];
    },
    now: () => 1700000010000,
  });

  const snap = await service.getSnapshot();

  // Memory assertions
  assert.equal(snap.memory.appTotalBytes, 250 * 1024 * 1024);
  assert.equal(snap.memory.childProcessesBytes, 50 * 1024 * 1024);
  assert.equal(snap.memory.combinedAppBytes, 300 * 1024 * 1024);
  assert.equal(snap.memory.processes.length, 2);
  assert.equal(snap.memory.activeSessions.length, 1);
  assert.equal(snap.memory.activeSessions[0].childMemoryBytes, 50 * 1024 * 1024);
  assert.equal(snap.memory.activeSessions[0].tokens, 2500);

  // Provider assertions (all 3 providers!)
  const byId = Object.fromEntries(snap.providers.map(p => [p.id, p]));
  assert.deepEqual(Object.keys(byId).sort(), ['antigravity', 'claude', 'codex']);
  assert.equal(byId.claude.cli, 'claude');
  assert.equal(byId.codex.cli, 'codex');
  assert.equal(byId.antigravity.cli, 'agy');
  assert.equal(byId.claude.canProbeLimits, true);
  assert.equal(byId.codex.canProbeLimits, true);
  assert.equal(byId.antigravity.canProbeLimits, true);

  assert.equal(byId.claude.totalTokens, 1500); // 1200 (projectA) + 300 (orphan)
  assert.equal(byId.claude.totalSessions, 2);
  assert.equal(byId.codex.totalTokens, 2500); // live overrides disk (no double counting!)
  assert.equal(byId.codex.activeSessions, 1);
  assert.equal(byId.codex.limits[0].remaining, 76);
  assert.equal(byId.antigravity.totalTokens, 1000); // 850 (projectB) + 150 (deleted history)
  assert.equal(byId.antigravity.archivedTokens, 150);
  assert.equal(byId.antigravity.totalSessions, 2);
  assert.equal(snap.totalTokensAllProviders, 5000);
  assert.equal(snap.totalSessionsAllProviders, 5);

  // Disk & paths assertions
  assert.equal(snap.disk.userDataPath, userData);
  assert.equal(snap.disk.contextMemoryPath, path.join(userData, 'context-memory'));
  assert.equal(snap.disk.currentProjectMemoryPath, storageA);
  assert.ok(snap.disk.totalUserDataBytes > 4096);
  assert.ok(snap.disk.electronCacheBytes >= 4096);
  assert.ok(snap.disk.contextMemoryBytes > 0);
  assert.ok(snap.disk.personalSkillsBytes > 0);
  assert.equal(snap.disk.projects.length, 3);
  assert.equal(snap.disk.projects[0].projectName, 'ProjetoAlfa');
  assert.equal(snap.disk.projects[0].isSelected, true);
  assert.equal(snap.disk.projects[0].handoffsCount, 1);
  assert.equal(snap.disk.projects.some(p => !p.isCataloged), true);

  // Limit refresh updates persisted history and returns fresh snapshot
  const refreshed = await service.refreshLimits();
  assert.ok(probeCalls.includes('claude'));
  assert.ok(probeCalls.includes('codex'));
  assert.ok(probeCalls.includes('antigravity'));
  const claudeRefreshed = refreshed.providers.find(p => p.id === 'claude');
  assert.equal(claudeRefreshed.limits[0].remaining, 63);
  const agyRefreshed = refreshed.providers.find(p => p.id === 'antigravity');
  assert.equal(agyRefreshed.limits[0].remaining, 91);
});

test('registerTelemetryIpc valida caminhos permitidos e bloqueia diretórios externos', async t => {
  const root = await makeTempDir('arsenal-telemetry-ipc-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const userData = path.join(root, 'userData');
  const homeDir = path.join(root, 'home');
  const outside = path.join(root, 'outside.txt');
  await fs.mkdir(userData, { recursive: true });
  await fs.writeFile(path.join(userData, 'projects.json'), '{}');
  await fs.writeFile(outside, 'secret');

  const projects = createProjectStore(userData);
  const service = createTelemetryService({
    userDataDir: userData,
    homeDir,
    drivers: mockDrivers(),
    sessions: new Map(),
    projectStore: () => projects,
  });

  const handlers = new Map();
  const openedDirs = [];
  const shownFiles = [];
  const mainFrame = { id: 'main' };
  registerTelemetryIpc(
    { handle: (channel, fn) => handlers.set(channel, fn) },
    {
      telemetryService: service,
      shell: {
        openPath: async target => { openedDirs.push(target); return ''; },
        showItemInFolder: target => { shownFiles.push(target); },
      },
      getWindow: () => ({ webContents: { mainFrame } }),
    },
  );

  const event = { senderFrame: mainFrame };
  await handlers.get('telemetry:open-path')(event, userData);
  assert.deepEqual(openedDirs, [path.resolve(userData)]);

  await handlers.get('telemetry:open-path')(event, path.join(userData, 'projects.json'));
  assert.deepEqual(shownFiles, [path.resolve(userData, 'projects.json')]);

  await assert.rejects(
    () => handlers.get('telemetry:open-path')(event, outside),
    /não pertence às pastas de configuração/,
  );

  await assert.rejects(
    () => handlers.get('telemetry:open-path')(event, path.join(userData, '..', 'outside.txt')),
    /não pertence às pastas de configuração/,
  );

  await assert.rejects(
    () => handlers.get('telemetry:open-path')({ senderFrame: { id: 'other' } }, userData),
    /Origem inválida/,
  );
});

test('telemetria não duplica tokens de subagentes quando orquestrador é consolidado na leitura', async t => {
  const root = await makeTempDir('arsenal-telemetry-subagent-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const userData = path.join(root, 'userData');
  const project = path.join(root, 'ProjetoSubagentes');
  await Promise.all([userData, project].map(dir => fs.mkdir(dir, { recursive: true })));

  const projects = createProjectStore(userData);
  await projects.select(project, [project]);
  const storage = path.join(userData, 'context-memory', projectStorageKey(project));

  const orchestratorRecord = {
    id: '11111111-1111-1111-1111-111111111111',
    driver: 'claude',
    agent: 'Claude Code',
    mode: 'interactive',
    integrated: true,
    startedAt: '2026-12-07T10:00:00.000Z',
    usage: { total: 61, current: 61, totals: { input: 24, output: 37 }, byProvider: { claude: 61 } },
  };
  const subagentRecord = {
    id: '22222222-2222-2222-2222-222222222222',
    parentId: orchestratorRecord.id,
    driver: 'claude',
    agent: 'Claude Code',
    mode: 'background-subagent',
    startedAt: '2026-12-07T10:01:00.000Z',
    usage: { total: 30, current: 30, breakdown: { input: 18, output: 12, cacheRead: 8 }, totals: { input: 18, output: 12 }, byProvider: { claude: 30 } },
  };
  await writeSessionJson(storage, 'geral', orchestratorRecord);
  await writeSessionJson(storage, 'geral', subagentRecord);

  const viewUsage = aggregateOrchestratorUsage(orchestratorRecord.usage, [
    { id: subagentRecord.id, title: 'Sub', driver: 'claude', status: 'completed', usage: subagentRecord.usage },
  ]);
  assert.equal(viewUsage.total, 91);

  const service = createTelemetryService({
    userDataDir: userData,
    homeDir: root,
    drivers: mockDrivers(),
    sessions: new Map(),
    projectStore: () => projects,
    getProject: () => project,
    getProjectMemory: () => storage,
  });

  const snap = await service.getSnapshot();
  const claude = snap.providers.find(p => p.id === 'claude');
  assert.equal(claude.totalTokens, 91);
  assert.equal(claude.totalSessions, 2);
  assert.equal(claude.orchestratorSessions, 1);
  assert.equal(claude.subagentSessions, 1);
});
