const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { test } = require('node:test');
const { createDrivers, listProviderIds } = require('../../electron/providers/registry.cjs');
const { launchOptions } = require('../../electron/providers/models.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { createCommandApprovals } = require('../../electron/services/command-approvals.cjs');
const { createCheckpointStore } = require('../../electron/services/turn-checkpoints.cjs');
const { createSessionController } = require('../../electron/services/session-controller.cjs');
const { conversationLog } = require('../../electron/services/conversation-log.cjs');
const memory = require('../../electron/services/contexts.cjs');
const { githubFixture, gitFixture, createInput, formatPrFeedbackPrompt } = require('../unit/github-pr.cjs');

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = await predicate();
    if (value) return value;
    await pause(40);
  }
  throw new Error('Tempo esgotado aguardando envio e checkpoint do feedback do PR.');
}

for (const providerId of listProviderIds()) {
  test(`PR e CI pelo controlador, fila e checkpoints (${providerId})`, { timeout: 35_000 }, async t => {
    const repo = await gitFixture(t);
    const fixture = githubFixture();
    const storage = await memory.openProjectStorage(repo.root, repo.project);
    const drivers = createDrivers();
    const driver = drivers[providerId];
    const id = randomUUID();
    const executable = path.join(repo.root, providerId);
    const fixtureName = providerId === 'antigravity' ? 'antigravity-cli.cjs' : 'provider-cli.cjs';
    await fs.copyFile(path.join(__dirname, '..', 'fixtures', fixtureName), executable);
    const checkpoints = createCheckpointStore(memory.sessionCheckpointsDir(storage, 'geral', id));
    const run = await memory.startRun(storage, 'geral', {
      id, agent: driver.displayName, driver: providerId, mode: 'interactive', integrated: true, task: 'Feedback de PR',
    });
    let releaseFirst;
    const gate = new Promise(resolve => { releaseFirst = resolve; });
    let firstBefore = false;
    const finished = [];
    const terminal = startOrchestrator({
      command: process.execPath, prefix: [executable], cwd: repo.worktree, driver,
      configuration: launchOptions({}, providerId), commandApprovals: createCommandApprovals(repo.root), usage: {},
      saveWorkflow: run.workflow,
      checkpoints: {
        async beforeTurn({ turnId, label }) {
          if (!firstBefore) {
            firstBefore = true;
            await gate;
          }
          return checkpoints.capture({ workingDirectory: repo.worktree, phase: 'before', turnId, label });
        },
        async afterTurn({ turnId, label }) {
          const checkpoint = await checkpoints.capture({ workingDirectory: repo.worktree, phase: 'after', turnId, label });
          finished.push(turnId);
          return checkpoint;
        },
      },
    });
    t.after(() => { releaseFirst(); terminal.kill(); });
    const record = {
      pty: terminal, exited: false, contextStorage: storage, contextId: 'geral', mode: 'interactive',
      directory: repo.project, workingDirectory: repo.worktree, usage: {}, handoffQueue: new Set(),
      conversation: conversationLog([]), task: 'Feedback de PR', driver: providerId,
      name: driver.displayName, promptSync: memory.createPromptSyncState(),
    };
    const controller = createSessionController({
      sessions: new Map([[id, record]]), activeMemoryRuns: new Map(), deletingSessions: new Map(),
      drivers, getProject: () => repo.project, selectedMemory: expected => {
        assert.equal(expected, repo.project);
        return storage;
      },
      githubPrService: repo.service(fixture),
    });
    terminal.onActivity(entry => record.conversation.add(entry));
    terminal.onState(() => controller.emit({ type: 'conversation-changed', id }));
    const args = [repo.project, 'geral', id];
    const initial = await controller.readConversationPrDetails(...args);
    assert.equal(initial.branch, 'feature');
    assert.notEqual(initial.headSha, repo.baseSha);
    const input = createInput(initial, true);
    assert.equal((await controller.createConversationPr(...args, input)).created, true);
    assert.equal((await controller.createConversationPr(...args, input)).existing, true);
    assert.equal(fixture.state.posts, 1);
    assert.equal(fixture.state.pushes, 1);
    const details = await controller.readConversationPrDetails(...args);
    assert.equal(details.ciState, 'failing');
    assert.equal(details.pull.number, 42);
    const prompt = formatPrFeedbackPrompt(details.pull, details.checks.filter(check => check.state === 'failing'), [details.comments[0]]);
    await controller.sendPrompt(id, 'Primeiro turno');
    await waitFor(() => firstBefore);
    const messageId = await controller.sendPrompt(id, prompt);
    assert.equal(terminal.state().queued, 1);
    assert.match(prompt, /@src\/check.ts:18/);
    assert.doesNotMatch(prompt, /Lint passou|Comentário geral/);
    repo.git(repo.worktree, 'commit', '--allow-empty', '-m', 'commit durante o turno');
    releaseFirst();
    if (providerId === 'claude' || providerId === 'codex') {
      for (let index = 0; index < 2; index++) {
        const approval = await waitFor(() => terminal.state().approvals[0]);
        controller.decideApproval(...args, approval.id, providerId === 'claude');
        await waitFor(() => finished.length > index);
      }
    }
    await waitFor(() => finished.length === 2 && !terminal.state().running);
    const history = record.conversation.history();
    assert.ok(history.some(entry => entry.kind === 'user' && entry.text.includes('Ajuste a validação.')));
    assert.equal(history.filter(entry => entry.kind === 'assistant').length, 2);
    const stored = (await checkpoints.list()).filter(checkpoint => checkpoint.turnId === messageId);
    assert.deepEqual(stored.map(checkpoint => checkpoint.phase).sort(), ['after', 'before']);
    const updated = await controller.readConversationGit(...args, true);
    assert.equal(updated.headSha, repo.head());
    assert.equal(updated.outdated, true);
    assert.equal(updated.remoteAhead, 1);
    assert.equal(updated.ciState, details.ciState);
  });
}
