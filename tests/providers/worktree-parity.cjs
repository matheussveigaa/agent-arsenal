const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ClaudeCodeDriver, CodexDriver, AntigravityDriver } = require('../../electron/providers/registry.cjs');
const { startOrchestrator } = require('../../electron/services/orchestrator-transport.cjs');
const { prepareWorkflow } = require('../../electron/services/workflows.cjs');
const worktrees = require('../../electron/services/worktrees.cjs');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createRepoAndStorage(t) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wt-parity-repo-'));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wt-parity-store-'));
  t.after(async () => {
    await fs.rm(repo, { recursive: true, force: true }).catch(() => {});
    await fs.rm(storage, { recursive: true, force: true }).catch(() => {});
  });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@agentarsenal.dev'], repo);
  git(['config', 'user.name', 'Agent Arsenal Parity'], repo);
  await fs.writeFile(path.join(repo, 'app.txt'), 'base\n', 'utf8');
  git(['add', '.'], repo);
  git(['commit', '-m', 'init'], repo);
  return { repo, storage };
}

function waitForIdle(terminal) {
  return new Promise(resolve => {
    const listener = terminal.onState(() => {
      if (terminal.state().running) return;
      listener.dispose();
      resolve(terminal.state().workflow);
    });
  });
}

async function createCwdTrackingFixture(dir, driver) {
  const provider = path.join(dir, driver.id);
  const fixture = driver.id === 'antigravity' ? 'antigravity-cli.cjs' : 'provider-cli.cjs';
  const target = path.join(dir, `${driver.id}.fixture.cjs`);
  await fs.copyFile(path.join(__dirname, '..', 'fixtures', fixture), target);
  const logFile = path.join(dir, 'cwds.log');
  await fs.writeFile(
    provider,
    `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');\nrequire(${JSON.stringify(target)});\n`,
    'utf8',
  );
  return { provider, logFile };
}

async function readCwds(logFile) {
  const raw = await fs.readFile(logFile, 'utf8');
  return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line).cwd);
}

for (const driver of [new ClaudeCodeDriver(), new CodexDriver(), new AntigravityDriver()]) {
  test(`paridade de isolamento em Git worktree para orquestrador e subagentes paralelos (${driver.id})`, { timeout: 30000 }, async t => {
    const { repo, storage } = await createRepoAndStorage(t);
    const { provider, logFile } = await createCwdTrackingFixture(storage, driver);

    // 1. Orquestrador isolado em worktree própria
    const orchestratorWt = await worktrees.createWorktree({
      projectDir: repo,
      storageRoot: storage,
      label: `orq-${driver.id}`,
    });

    const childWorktrees = [];
    const flow = {
      id: `wt-parity-${driver.id}`,
      name: 'Worktree Parity',
      start: 'root',
      steps: [
        {
          id: 'root',
          name: 'Orquestrador',
          kind: 'text',
          text: 'workflow-test: step-root',
          transitions: [{
            event: 'completed',
            target: ':finish',
            parallel: ['sub-a', 'sub-b'],
            waitForSubagents: true,
          }],
        },
        {
          id: 'sub-a',
          name: 'Subagente A',
          kind: 'text',
          text: 'workflow-test: sub-a',
          execution: 'subagent',
          isolateWorktree: true,
          transitions: [],
        },
        {
          id: 'sub-b',
          name: 'Subagente B',
          kind: 'text',
          text: 'workflow-test: sub-b',
          execution: 'subagent',
          isolateWorktree: true,
          transitions: [],
        },
      ],
    };

    const run = prepareWorkflow(flow, [], {
      request: 'Executar em worktrees isoladas',
      message: 'Executar em worktrees isoladas',
      images: [],
      buildPrompt: task => task,
    });

    const terminal = startOrchestrator({
      command: process.execPath,
      prefix: [provider],
      cwd: orchestratorWt.path,
      driver,
      configuration: {},
      saveWorkflow: async () => {},
      launchWorkflowChild: async child => {
        assert.equal(child.isolateWorktree, true);
        const childWt = await worktrees.createWorktree({
          projectDir: repo,
          storageRoot: storage,
          label: child.name,
        });
        childWorktrees.push(childWt);
        child.start(childWt.path);
      },
    });
    t.after(() => terminal.kill());

    const done = waitForIdle(terminal);
    terminal.push({ workflow: run, message: run.message, label: '[Você] ' + run.message });
    const summary = await done;
    assert.equal(summary.status, 'completed');
    assert.equal(childWorktrees.length, 2);
    assert.notEqual(childWorktrees[0].path, childWorktrees[1].path);
    assert.notEqual(childWorktrees[0].path, orchestratorWt.path);

    // Verify real process.cwd() of every spawned provider process:
    // - main repo was never used as cwd
    // - orchestrator ran in its own worktree
    // - each parallel subagent ran in its own isolated worktree
    const recordedCwds = (await readCwds(logFile)).map(item => path.resolve(item));
    const norm = value => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
    const normalizedCwds = recordedCwds.map(norm);

    assert.equal(normalizedCwds.includes(norm(repo)), false, `repo principal não deve ser cwd (${driver.id})`);
    assert.ok(normalizedCwds.includes(norm(orchestratorWt.path)), `orquestrador ${driver.id} deve rodar na sua worktree`);
    assert.ok(normalizedCwds.includes(norm(childWorktrees[0].path)), `subagente A (${driver.id}) deve rodar na sua worktree isolada`);
    assert.ok(normalizedCwds.includes(norm(childWorktrees[1].path)), `subagente B (${driver.id}) deve rodar na sua worktree isolada`);

    for (const wt of [orchestratorWt, ...childWorktrees]) {
      await worktrees.removeWorktree({ projectDir: repo, worktreePath: wt.path, branch: wt.branch, force: true, deleteBranch: true });
    }
  });
}
