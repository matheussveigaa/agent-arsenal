const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readGitBranch, listBranchPulls } = require('../../electron/services/conversation-git.cjs');

test('Git da conversa usa o HEAD da worktree e consulta todos os PRs abertos da branch', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-chat-git-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'worktree');
  await fs.mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
  assert.deepEqual(await readGitBranch(repo), {});
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init');
  git('worktree', 'add', '-b', 'feat/chat', worktree);
  git('remote', 'add', 'origin', 'git@github.com:fork/chat.git');
  git('remote', 'add', 'upstream', 'https://github.com/base/chat.git');

  assert.deepEqual(await readGitBranch(repo), { branch: 'main' });
  assert.deepEqual(await readGitBranch(worktree), { branch: 'feat/chat' });
  const row = (number, state = 'open', source = 'fork/chat') =>
    ({ number, state, head: { ref: 'feat/chat', repo: { full_name: source } } });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    calls.push(url);
    if (!url.pathname.includes('/base/')) return Response.json([]);
    return url.searchParams.get('page') === '1'
      ? Response.json([row(9), row(6, 'closed'), row(5, 'open', 'outro/chat')], { headers: { link: '<next>; rel="next"' } })
      : Response.json([row(12)]);
  });
  assert.deepEqual(await listBranchPulls(worktree, 'feat/chat'), [
    { number: 9, url: 'https://github.com/base/chat/pull/9' },
    { number: 12, url: 'https://github.com/base/chat/pull/12' },
  ]);
  assert.equal(calls.length, 3);
  assert(calls.every(url => url.searchParams.get('head') === 'fork:feat/chat' && url.searchParams.get('state') === 'open'));
  git('checkout', '--detach');
  assert.deepEqual(await readGitBranch(repo), { detached: git('rev-parse', '--short', 'HEAD') });
});
