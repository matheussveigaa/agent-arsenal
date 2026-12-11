const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDrivers } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createProjectStore } = require('../../electron/services/projects.cjs');
const { createTelemetryHistoryStore } = require('../../electron/services/telemetry-history.cjs');
const { createTelemetryService } = require('../../electron/services/telemetry.cjs');
const memory = require('../../electron/services/contexts.cjs');

async function runProviderTurn(driver, scriptPath, cwd, prompt, saveTaskUsage) {
  const orchestrator = startOrchestrator({
    command: process.execPath,
    prefix: [scriptPath],
    cwd,
    driver,
    configuration: {},
    newIdentity: '87654321-1234-1234-1234-123456789abc',
    saveTaskUsage,
  });

  let latestUsage;
  orchestrator.onUsage(value => { latestUsage = value; });

  const idle = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timeout aguardando turno em ${driver.id}`)), 10000);
    const listener = orchestrator.onState(() => {
      if (orchestrator.state().running) return;
      clearTimeout(timeout);
      listener.dispose();
      resolve();
    });
  });

  assert.equal(orchestrator.push({ id: 'task-parity', prompt, message: prompt, label: '[Você] ' + prompt }), true);
  await idle;
  const exited = new Promise(resolve => orchestrator.onExit(resolve));
  orchestrator.kill();
  await exited;
  return latestUsage;
}

test('paridade de telemetria: Claude Code, OpenAI Codex e Antigravity registram consumo e aparecem igualmente no snapshot', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-telemetry-parity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const userData = path.join(root, 'userData');
  const project = path.join(root, 'ProjetoParidade');
  const binDir = path.join(root, 'bin');
  await Promise.all([userData, project, binDir].map(dir => fs.mkdir(dir, { recursive: true })));

  // provider-cli.cjs infere claude vs codex pelo basename de process.argv[1]
  const providerCliSource = await fs.readFile(path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs'), 'utf8');
  const claudeScript = path.join(binDir, 'claude');
  const codexScript = path.join(binDir, 'codex');
  await fs.writeFile(claudeScript, providerCliSource, { mode: 0o755 });
  await fs.writeFile(codexScript, providerCliSource, { mode: 0o755 });
  const scriptByProvider = {
    claude: claudeScript,
    codex: codexScript,
    antigravity: path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs'),
  };

  const projects = createProjectStore(userData);
  await projects.select(project, [project]);
  const storage = await memory.openProjectStorage(userData, project);
  const drivers = createDrivers();

  const recordedByProvider = {};
  for (const providerId of ['claude', 'codex', 'antigravity']) {
    const driver = drivers[providerId];
    const samples = [];
    const prompt = providerId === 'antigravity' ? 'usage-breakdown' : 'usage-first';
    const usage = await runProviderTurn(driver, scriptByProvider[providerId], project, prompt, sample => samples.push(sample));
    assert.ok(usage && Number.isSafeInteger(usage.total) && usage.total > 0, `${providerId} deve reportar tokens > 0`);
    assert.equal(usage.byProvider?.[providerId], usage.total, `${providerId} deve preencher usage.byProvider.${providerId}`);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].id, 'task-parity');
    assert.equal(samples[0].provider, providerId);
    assert.equal(samples[0].exitCode, 0);
    assert.equal(samples[0].total, usage.total);
    assert.deepEqual(samples[0].tokens, {
      claude: { input: 24, output: 37, cacheRead: 14 },
      codex: { input: 31, output: 30, cacheRead: 15 },
      antigravity: { input: 13, output: 3, cacheRead: 5, cacheWrite: 1, reasoning: 2 },
    }[providerId]);
    recordedByProvider[providerId] = usage.total;

    const run = await memory.startRun(storage, 'geral', {
      id: `${providerId === 'claude' ? 'aaaaaaaa' : providerId === 'codex' ? 'bbbbbbbb' : 'cccccccc'}-1111-1111-1111-111111111111`,
      agent: driver.displayName,
      driver: providerId,
      mode: 'interactive',
      integrated: true,
      task: `Teste ${providerId}`,
      usage,
    });
    await run.finish(0, 'ok', false);
  }

  const telemetryHistory = createTelemetryHistoryStore(userData);
  const service = createTelemetryService({
    userDataDir: userData,
    drivers: Object.fromEntries(Object.entries(drivers).map(([id, driver]) => [id, {
      id: driver.id,
      displayName: driver.displayName,
      binaryName: driver.binaryName,
      detectBinaryPath: async () => scriptByProvider[id],
    }])),
    sessions: new Map(),
    projectStore: () => projects,
    getProject: () => project,
    getProjectMemory: () => storage,
    telemetryHistory,
  });

  const snapshot = await service.getSnapshot();
  assert.equal(snapshot.providers.length, 3);
  assert.equal(snapshot.totalSessionsAllProviders, 3);

  const expectedTotal = Object.values(recordedByProvider).reduce((sum, n) => sum + n, 0);
  assert.equal(snapshot.totalTokensAllProviders, expectedTotal);

  for (const providerId of ['claude', 'codex', 'antigravity']) {
    const item = snapshot.providers.find(p => p.id === providerId);
    assert.ok(item, `Provedor ${providerId} deve estar presente na telemetria`);
    assert.equal(item.totalTokens, recordedByProvider[providerId], `${providerId} deve somar os tokens reais executados`);
    assert.equal(item.totalSessions, 1, `${providerId} deve contabilizar 1 sessão`);
    assert.equal(item.available, true);
    assert.equal(item.byProject.length, 1);
    assert.equal(item.byProject[0].projectName, 'ProjetoParidade');
    assert.equal(item.byProject[0].tokens, recordedByProvider[providerId]);
  }
});
