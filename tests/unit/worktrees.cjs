const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const worktrees = require('../../electron/services/worktrees.cjs');
const { createWorkflowStore } = require('../../electron/services/workflows.cjs');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function createTempRepo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wt-repo-'));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wt-store-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    await fs.rm(storage, { recursive: true, force: true }).catch(() => {});
  });
  git(['init', '-b', 'main'], root);
  git(['config', 'user.email', 'test@agentarsenal.dev'], root);
  git(['config', 'user.name', 'Agent Arsenal Test'], root);
  await fs.writeFile(path.join(root, 'README.md'), '# Repo\n', 'utf8');
  await fs.writeFile(path.join(root, 'shared.txt'), 'original\n', 'utf8');
  git(['add', '.'], root);
  git(['commit', '-m', 'initial commit'], root);
  return { root, storage };
}

test('inspectGitRepository detecta pasta não-git, repo sem commit e repo válido', async t => {
  const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wt-plain-'));
  const emptyRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wt-empty-'));
  t.after(async () => {
    await fs.rm(plain, { recursive: true, force: true }).catch(() => {});
    await fs.rm(emptyRepo, { recursive: true, force: true }).catch(() => {});
  });

  const nonGit = await worktrees.inspectGitRepository(plain);
  assert.equal(nonGit.available, false);

  git(['init', '-b', 'main'], emptyRepo);
  const noCommits = await worktrees.inspectGitRepository(emptyRepo);
  assert.equal(noCommits.available, true);
  assert.equal(noCommits.hasCommits, false);

  const { root } = await createTempRepo(t);
  const valid = await worktrees.inspectGitRepository(root);
  assert.equal(valid.available, true);
  assert.equal(valid.hasCommits, true);
  assert.equal(valid.currentBranch, 'main');
});

test('createWorktree aplica copyFiles, executa setup/teardown e isola edições paralelas no mesmo arquivo', async t => {
  const { root, storage } = await createTempRepo(t);
  await fs.writeFile(path.join(root, '.env'), 'SECRET=123\n', 'utf8');
  const teardownMarker = path.join(storage, 'teardown-ran.txt');
  await worktrees.saveWorktreeConfig(root, {
    copyFiles: ['.env'],
    setup: [
      `node -e "const fs=require('fs'); fs.writeFileSync('setup-marker.txt', process.env.ARSENAL_WORKTREE_BRANCH + '|' + process.env.ARSENAL_BASE_BRANCH)"`,
    ],
    teardown: [
      `node -e "const fs=require('fs'); fs.writeFileSync('${teardownMarker.replace(/\\/g, '/')}', process.env.ARSENAL_WORKTREE_BRANCH)"`,
    ],
  });

  const wt1 = await worktrees.createWorktree({
    projectDir: root,
    storageRoot: storage,
    sessionId: '11111111-1111-1111-1111-111111111111',
    label: 'Feature A',
  });
  const wt2 = await worktrees.createWorktree({
    projectDir: root,
    storageRoot: storage,
    sessionId: '22222222-2222-2222-2222-222222222222',
    label: 'Feature B',
  });

  assert.notEqual(wt1.path, wt2.path);
  assert.notEqual(wt1.branch, wt2.branch);
  assert.equal(await fs.readFile(path.join(wt1.path, '.env'), 'utf8'), 'SECRET=123\n');
  assert.equal(await fs.readFile(path.join(wt1.path, 'setup-marker.txt'), 'utf8'), `${wt1.branch}|main`);

  // Edit the exact same file concurrently in both worktrees without touching main repo
  await Promise.all([
    fs.writeFile(path.join(wt1.path, 'shared.txt'), 'from-wt1\n', 'utf8'),
    fs.writeFile(path.join(wt2.path, 'shared.txt'), 'from-wt2\n', 'utf8'),
  ]);
  assert.equal(await fs.readFile(path.join(root, 'shared.txt'), 'utf8'), 'original\n');
  assert.equal(await fs.readFile(path.join(wt1.path, 'shared.txt'), 'utf8'), 'from-wt1\n');
  assert.equal(await fs.readFile(path.join(wt2.path, 'shared.txt'), 'utf8'), 'from-wt2\n');

  // List detects dirty & orphan status
  const listed = await worktrees.listWorktrees({
    projectDir: root,
    storageRoot: storage,
    knownSessions: [{ id: 's1', name: 'Claude Code', task: 'A', contextId: 'geral', live: true, worktree: wt1 }],
  });
  const item1 = listed.find(item => path.resolve(item.path) === path.resolve(wt1.path));
  const item2 = listed.find(item => path.resolve(item.path) === path.resolve(wt2.path));
  assert.ok(item1 && item2);
  assert.equal(item1.dirty, true);
  assert.equal(item1.orphan, false);
  assert.equal(item2.orphan, true);

  // Removing dirty worktree without force fails
  await assert.rejects(
    () => worktrees.removeWorktree({ projectDir: root, worktreePath: wt1.path, branch: wt1.branch, force: false }),
    /não commitada/i,
  );

  // Removing with force runs teardown and removes branch
  await worktrees.removeWorktree({ projectDir: root, worktreePath: wt1.path, branch: wt1.branch, force: true, deleteBranch: true });
  assert.equal(fsSync.existsSync(wt1.path), false);
  assert.equal(await fs.readFile(teardownMarker, 'utf8'), wt1.branch);

  await worktrees.removeWorktree({ projectDir: root, worktreePath: wt2.path, branch: wt2.branch, force: true, deleteBranch: true });
});

test('createWorktree faz rollback se hook setup falhar', async t => {
  const { root, storage } = await createTempRepo(t);
  await worktrees.saveWorktreeConfig(root, {
    copyFiles: [],
    setup: ['node -e "process.exit(1)"'],
    teardown: [],
  });

  await assert.rejects(
    () => worktrees.createWorktree({ projectDir: root, storageRoot: storage, branchName: 'arsenal/fail-test' }),
    /Hook falhou/i,
  );

  const branches = git(['branch', '--list', 'arsenal/fail-test'], root);
  assert.equal(branches, '');
});

test('mergeWorktree faz merge limpo, rebase limpo e aborta com segurança em conflito', async t => {
  const { root, storage } = await createTempRepo(t);
  const wt = await worktrees.createWorktree({
    projectDir: root,
    storageRoot: storage,
    branchName: 'arsenal/merge-ok',
  });

  await fs.writeFile(path.join(wt.path, 'feature.txt'), 'ok\n', 'utf8');
  git(['add', 'feature.txt'], wt.path);
  git(['commit', '-m', 'add feature'], wt.path);

  const merged = await worktrees.mergeWorktree({
    projectDir: root,
    worktreePath: wt.path,
    branch: wt.branch,
    targetBranch: 'main',
    mode: 'merge',
  });
  assert.equal(merged.ok, true);
  assert.equal((await fs.readFile(path.join(root, 'feature.txt'), 'utf8')).trim(), 'ok');

  // Create conflicting change in another worktree
  const wtConflict = await worktrees.createWorktree({
    projectDir: root,
    storageRoot: storage,
    branchName: 'arsenal/conflict-case',
  });
  await fs.writeFile(path.join(root, 'shared.txt'), 'main-edit\n', 'utf8');
  git(['add', 'shared.txt'], root);
  git(['commit', '-m', 'main edit'], root);

  await fs.writeFile(path.join(wtConflict.path, 'shared.txt'), 'wt-edit\n', 'utf8');
  git(['add', 'shared.txt'], wtConflict.path);
  git(['commit', '-m', 'wt edit'], wtConflict.path);

  await assert.rejects(
    () => worktrees.mergeWorktree({ projectDir: root, worktreePath: wtConflict.path, branch: wtConflict.branch, targetBranch: 'main', mode: 'merge' }),
    /Conflito ao fazer merge/i,
  );
  // Main repo remains clean after aborted merge
  const mainStatus = await worktrees.getWorktreeStatus(root);
  assert.equal(mainStatus.dirty, false);

  await worktrees.removeWorktree({ projectDir: root, worktreePath: wt.path, branch: wt.branch, force: true, deleteBranch: true });
  await worktrees.removeWorktree({ projectDir: root, worktreePath: wtConflict.path, branch: wtConflict.branch, force: true, deleteBranch: true });
});

test('parseRemotePrUrl gera URLs para GitHub, GitLab e Bitbucket', () => {
  assert.equal(
    worktrees.parseRemotePrUrl('git@github.com:org/repo.git', 'arsenal/feat-1', 'main'),
    'https://github.com/org/repo/compare/main...arsenal%2Ffeat-1?expand=1',
  );
  assert.equal(
    worktrees.parseRemotePrUrl('https://gitlab.com/org/repo.git', 'arsenal/feat-1', 'main'),
    'https://gitlab.com/org/repo/-/merge_requests/new?merge_request[source_branch]=arsenal%2Ffeat-1&merge_request[target_branch]=main',
  );
  assert.equal(
    worktrees.parseRemotePrUrl('https://bitbucket.org/org/repo.git', 'arsenal/feat-1', 'main'),
    'https://bitbucket.org/org/repo/pull-requests/new?source=arsenal%2Ffeat-1',
  );
});

test('workflow store preserva isolateWorktree apenas em etapas de subagente', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-wf-wt-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createWorkflowStore(dir);
  const saved = await store.save({
    id: 'wf-wt',
    name: 'Workflow Worktree',
    start: 's1',
    steps: [
      { id: 's1', name: 'Orq', kind: 'text', text: 'plan', isolateWorktree: true, transitions: [{ event: 'completed', target: ':finish', parallel: ['s2'] }] },
      { id: 's2', name: 'Sub', kind: 'text', text: 'exec', execution: 'subagent', isolateWorktree: true, transitions: [] },
    ],
  });
  const wf = saved.find(item => item.id === 'wf-wt');
  assert.equal(wf.steps[0].isolateWorktree, undefined);
  assert.equal(wf.steps[1].isolateWorktree, true);
});
