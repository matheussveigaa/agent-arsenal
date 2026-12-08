const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDrivers, listProviderIds } = require('../../electron/providers/registry.cjs');
const { launchOptions } = require('../../electron/providers/models.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');
const memory = require('../../electron/services/contexts.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const { searchWorkspaceFiles, invalidateWorkspaceFileCache } = require('../../electron/services/code-workspace.cjs');

const providerFixture = path.join(__dirname, '..', 'fixtures', 'provider-cli.cjs');
const antigravityFixture = path.join(__dirname, '..', 'fixtures', 'antigravity-cli.cjs');

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('Tempo esgotado aguardando conclusão de turno de paridade @file.');
}

async function createParityHarness(t, providerId) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), `arsenal-at-parity-${providerId}-`));
  t.after(async () => {
    invalidateWorkspaceFileCache();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const projectDir = path.join(root, 'workspace');
  await fsp.mkdir(path.join(projectDir, 'src', 'features', 'orchestrator'), { recursive: true });
  await fsp.mkdir(path.join(projectDir, 'docs'), { recursive: true });
  await fsp.writeFile(path.join(projectDir, 'src', 'features', 'orchestrator', 'orchestrator.tsx'), 'export const ok = true;\n');
  await fsp.writeFile(path.join(projectDir, 'docs', 'meu guia.md'), '# Guia\n');

  const storage = await memory.openProjectStorage(root, projectDir);
  const drivers = createDrivers();
  const binaries = {};
  for (const id of listProviderIds()) {
    const target = path.join(root, id === 'antigravity' ? 'agy' : id);
    await fsp.copyFile(id === 'antigravity' ? antigravityFixture : providerFixture, target);
    binaries[id] = target;
    if (process.platform === 'win32') {
      const shimPath = `${target}.cmd`;
      await fsp.writeFile(shimPath, `@echo off\r\n"${process.execPath}" "${target}" %*\r\n`, 'utf8');
      drivers[id].detectBinaryPath = async () => shimPath;
      drivers[id].getNpmShimInvocation = async (_bin, args) => ({ command: process.execPath, commandArgs: [target, ...args] });
    } else {
      const wrapperPath = `${target}.sh`;
      await fsp.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`, 'utf8');
      await fsp.chmod(wrapperPath, 0o755);
      drivers[id].detectBinaryPath = async () => wrapperPath;
    }
  }

  const sessions = new Map();
  const commandApprovals = createCommandApprovals(root);

  async function launchSession(options, directory, contextStorage) {
    const driver = drivers[options.driver];
    const id = crypto.randomUUID();
    const terminal = startOrchestrator({
      command: process.execPath,
      prefix: [binaries[driver.id]],
      cwd: directory,
      driver,
      configuration: launchOptions(options, driver.id),
      commandApprovals,
      usage: {},
    });
    t.after(() => terminal.kill());

    const record = {
      pty: terminal,
      exited: false,
      contextStorage,
      contextId: options.contextId ?? 'geral',
      mode: 'interactive',
      directory,
      usage: {},
      handoffQueue: new Set(),
      conversation: conversationLog([]),
      name: driver.displayName,
      driver: driver.id,
      task: options.prompt || '',
      title: '',
      saveTitle: async () => {},
      saveModel: async () => {},
      saveProvider: async () => {},
    };
    sessions.set(id, record);
    terminal.onActivity(entry => {
      record.conversation.add(entry);
    });
    terminal.onExit(({ exitCode }) => {
      record.exited = true;
      record.exitCode = exitCode ?? 0;
    });

    return {
      id,
      driver: driver.id,
      name: driver.displayName,
      mode: 'interactive',
      integrated: true,
      project: directory,
      contextId: record.contextId,
    };
  }

  const controller = createSessionController({
    sessions,
    drivers,
    registry: { load: async () => [] },
    workflowStore: { list: async () => [] },
    projectStore: () => ({ load: async () => ({ projects: [{ directory: projectDir }] }), select: async () => {}, forgetSession: async () => {} }),
    activeMemoryRuns: new Map(),
    deletingSessions: new Map(),
    getProject: () => projectDir,
    selectedMemory: () => storage,
    activateProject: async () => {},
    snapshot: async () => ({
      project: projectDir,
      projects: [{ directory: projectDir, available: true }],
      selection: { contextId: 'geral' },
      harnesses: listProviderIds().map(id => ({ id, name: drivers[id].displayName, available: true })),
    }),
    withMemory: (_storage, fn) => fn(),
    launchSession,
    stopSession: async session => { session?.pty?.kill?.(); },
    prepareSessionTransfer: async () => ({ prompt: 'transfer', images: [] }),
  });

  return { projectDir, sessions, controller };
}

test('paridade entre provedores: busca fuzzy e envio de referências @arquivo funcionam de forma idêntica em Claude, Codex e Antigravity', { timeout: 25000 }, async t => {
  const providerIds = listProviderIds();
  assert.ok(providerIds.includes('claude'));
  assert.ok(providerIds.includes('codex'));
  assert.ok(providerIds.includes('antigravity'));

  const messageText = 'force-urgent-turn Compare @src/features/orchestrator/orchestrator.tsx com @"docs/meu guia.md"';
  const snapshots = [];

  for (const driverId of providerIds) {
    const { projectDir, sessions, controller } = await createParityHarness(t, driverId);
    const found = await searchWorkspaceFiles(projectDir, 'orch');
    assert.equal(found[0]?.path, 'src/features/orchestrator/orchestrator.tsx');

    const launched = await controller.launch({ project: projectDir, driver: driverId, contextId: 'geral', integrated: true });
    await controller.sendPrompt(launched.id, messageText, [], undefined, []);

    const record = sessions.get(launched.id);
    await waitFor(() => {
      const entries = record.conversation.history();
      const hasAssistant = entries.some(e => e.kind === 'assistant');
      return hasAssistant && !record.pty.state().running;
    }, 8000);

    const history = record.conversation.history();
    const userEntry = history.find(e => e.kind === 'user' && e.text === messageText);
    const assistantEntry = history.find(e => e.kind === 'assistant');
    assert.ok(userEntry, `mensagem com @arquivo ausente no provedor ${driverId}`);
    assert.ok(
      assistantEntry?.text.includes('@src/features/orchestrator/orchestrator.tsx')
        && assistantEntry?.text.includes('@"docs/meu guia.md"'),
      `provedor ${driverId} não recebeu as referências @arquivo intactas: ${assistantEntry?.text}`,
    );

    snapshots.push({
      foundPaths: found.map(item => item.path),
      userText: userEntry.text,
      echoedMentions: true,
    });
    record.pty.kill();
  }

  for (let i = 1; i < snapshots.length; i++) {
    assert.deepEqual(snapshots[i], snapshots[0]);
  }
});
