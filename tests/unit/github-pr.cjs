const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createGithubPrService, classifyAccess, aggregateChecks } = require('../../electron/services/github-pr.cjs');
const { runGit, prepareWorktreePr } = require('../../electron/services/worktrees.cjs');
const { formatPrFeedbackPrompt } = require('../../src/features/orchestrator/github-pr-feedback.ts');

// The same simulated GitHub API drives the service, provider and packaged Electron tests.
function githubFixture({ source = 'team/project', target = source, remoteHead = '', checkError = 0 } = {}) {
  const state = { remoteHead, pull: undefined, posts: 0, pushes: 0, checkError, simulatedConflict: false,
    archived: false, targetPull: true, targetPush: true, sourcePush: true, requests: [] };
  const fail = (status, message = 'Fixture HTTP ' + status) => Object.assign(new Error(message), { status });
  function openPull(payload = {}) {
    return { number: 42, title: payload.title ?? 'Implementar R06', state: 'open',
      head: { sha: state.remoteHead, ref: (payload.head ?? 'feature').split(':').at(-1), repo: { full_name: source } },
      base: { ref: payload.base ?? 'main' } };
  }
  async function request(endpoint, payload) {
    state.requests.push([endpoint, payload]);
    if (state.accessError) throw state.accessError;
    const pathname = new URL('https://api.github.com/' + endpoint).pathname;
    const repo = pathname.split('/').slice(2, 4).join('/');
    const result = data => ({ data, next: false });
    if (endpoint === 'graphql') {
      if (state.graphqlError) throw fail(403);
      return result({ data: { repository: { pullRequest: { reviewThreads: {
        nodes: [{ isResolved: false, comments: { nodes: [{ databaseId: 123 }] } }],
        pageInfo: { hasNextPage: false },
      } } } } });
    }
    if (pathname === '/repos/' + repo) {
      return result({ default_branch: 'main', archived: repo === target && state.archived,
        permissions: { pull: repo !== target || state.targetPull, push: repo === target ? state.targetPush : state.sourcePush },
        ...(repo === source && source !== target ? { parent: { full_name: target } } : {}) });
    }
    if (pathname.endsWith('/pulls')) {
      if (payload) {
        if (repo !== target) throw fail(422, 'repositório errado');
        state.posts++;
        state.pull ??= openPull(payload);
        if (state.simulatedConflict) throw fail(422, 'A pull request already exists');
        return result(state.pull);
      }
      return result(repo === target && state.pull ? [state.pull] : []);
    }
    if (pathname.includes('/branches/')) {
      if (!state.remoteHead) throw fail(404, 'Branch not found');
      return result({ commit: { sha: state.remoteHead } });
    }
    if (pathname.endsWith('/check-runs')) {
      if (state.checkError) throw fail(state.checkError);
      return result({ check_runs: [{ id: 1, name: 'TypeScript', status: 'completed', conclusion: 'failure',
        output: { summary: 'Falha de tipos', text: 'TS2322' }, details_url: 'https://github.com/team/project/actions/runs/1' }] });
    }
    if (pathname.endsWith('/statuses')) return result([
      { id: 2, context: 'Lint', state: 'success', description: 'Lint passou' },
      { id: 1, context: 'Lint', state: 'failure', description: 'Execução antiga' },
    ]);
    if (pathname.endsWith('/pulls/42/comments')) return result([{
      id: 123, user: { login: 'revisora' }, body: 'Ajuste a validação.', path: 'src/check.ts', original_line: 18,
      diff_hunk: '@@ -18 +18 @@', created_at: '2026-12-01T09:00:00Z',
    }]);
    if (pathname.endsWith('/pulls/42/reviews')) return result([{
      id: 124, user: { login: 'revisor' }, body: 'Revise os tipos.', submitted_at: '2026-12-01T10:00:00Z',
    }]);
    if (pathname.endsWith('/issues/42/comments')) return result([{
      id: 125, user: { login: 'autor' }, body: 'Comentário geral.', created_at: '2026-12-01T11:00:00Z',
    }]);
    throw fail(500, 'Endpoint inesperado no fixture: ' + endpoint);
  }
  return { state, request, openPull };
}

async function gitFixture(t, { source = 'team/project', fork } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-github-pr-'));
  const project = path.join(root, 'project');
  const worktree = path.join(root, 'worktree');
  const bare = path.join(root, 'remote.git');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(project);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Arsenal Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, windowsHide: true, stdio: 'pipe' }).toString().trim();
  git(project, 'init', '-b', 'main');
  git(root, 'init', '--bare', bare);
  git(project, 'commit', '--allow-empty', '-m', 'base');
  git(project, 'remote', 'add', 'origin', 'https://github.com/' + source + '.git');
  if (fork) git(project, 'remote', 'set-url', '--push', 'origin', 'git@github.com:' + fork + '.git');
  const baseSha = git(project, 'rev-parse', 'HEAD');
  git(project, 'worktree', 'add', '-b', 'feature', worktree);
  git(worktree, 'commit', '--allow-empty', '-m', 'feature');
  const head = () => git(worktree, 'rev-parse', 'HEAD');
  function service(fixture) {
    return createGithubPrService({ request: fixture.request, git: async (args, directory, opts) => {
      assert.deepEqual(args.slice(0, 3), ['push', '--', 'origin']);
      const result = await runGit(['push', '--', bare, args[3]], directory, opts);
      fixture.state.pushes++;
      fixture.state.remoteHead = git(bare, 'rev-parse', 'refs/heads/feature');
      return result;
    } });
  }
  return { root, project, worktree, bare, baseSha, git, head, service };
}

function createInput(details, push = false) {
  const { branch, headSha, repository, source, headBranch, baseBranch } = details;
  return { branch, headSha, repository, source, headBranch, baseBranch, title: 'Implementar R06', body: '', push };
}

if (require.main === module) {
  test('classifica acesso, conclusão de CI e leitura parcial separadamente', async t => {
    const git = await gitFixture(t);
    const fixture = githubFixture({ remoteHead: git.head() });
    const service = git.service(fixture);
    fixture.state.pull = fixture.openPull();
    const details = await service.readDetails(git.worktree);
    assert.equal(details.accessState, 'ok');
    assert.equal(details.ciState, 'failing');
    assert.deepEqual(details.checks.map(item => [item.name, item.state]), [['TypeScript', 'failing'], ['Lint', 'passing']]);
    assert.deepEqual(details.comments.map(comment => comment.kind), ['inline', 'review', 'issue']);
    assert.equal(details.comments[0].resolved, false);
    fixture.state.checkError = 403;
    fixture.state.graphqlError = true;
    const denied = await service.readDetails(git.worktree);
    assert.equal(denied.accessState, 'ok');
    assert.equal(denied.checksState, 'access_denied');
    assert.equal(denied.ciState, 'access_error');
    assert.match(denied.checksAccessError, /permissões/);
    assert.equal(denied.comments[0].resolved, undefined);
    fixture.state.checkError = 503;
    assert.equal((await service.readSummary(git.worktree)).ciState, 'unavailable');
    for (const [error, state] of [
      [{ code: 'ENOENT' }, 'gh_missing'], [{ status: 401 }, 'unauthenticated'],
      [{ status: 403 }, 'forbidden'], [{ status: 404 }, 'not_found_or_private'],
      [{ status: 429 }, 'rate_limited'], [{ status: 403, message: 'secondary rate limit' }, 'rate_limited'],
      [{ code: 'ETIMEDOUT' }, 'network_error'],
    ]) {
      assert.equal(classifyAccess(error), state);
      fixture.state.accessError = error;
      assert.equal((await service.readSummary(git.worktree)).accessState, state);
    }
    assert.equal(aggregateChecks([]), 'none');
    assert.equal(aggregateChecks([{ state: 'neutral' }]), 'neutral');
    assert.equal(aggregateChecks([{ state: 'passing' }]), 'passing');
    assert.equal(aggregateChecks([{ state: 'passing' }, { state: 'pending' }]), 'pending');
  });

  test('valida permissões, base, detach, fork e push explícito; acompanha commits locais', async t => {
    const git = await gitFixture(t, { fork: 'dev/project' });
    const fixture = githubFixture({ source: 'dev/project', target: 'team/project' });
    const service = git.service(fixture);
    fixture.state.targetPull = false;
    await assert.rejects(service.create(git.worktree, {}), /permissão de leitura/);
    fixture.state.targetPull = true;
    fixture.state.archived = true;
    await assert.rejects(service.create(git.worktree, {}), /arquivado/);
    fixture.state.archived = false;
    fixture.state.targetPush = false; // A readable upstream can accept a PR from a writable fork.
    fixture.state.sourcePush = false;
    const details = await service.readDetails(git.worktree);
    assert.equal(details.repository, 'team/project');
    assert.equal(details.source, 'dev/project');
    assert.equal(details.needsPush, true);
    await assert.rejects(service.create(git.worktree, createInput(details)), /Autorize o push/);
    await assert.rejects(service.create(git.worktree, createInput(details, true)), /permissão de push.*origem/);
    assert.equal(fixture.state.pushes, 0);
    fixture.state.sourcePush = true;
    const created = await service.create(git.worktree, createInput(details, true));
    assert.equal(created.created, true);
    assert.equal(created.existing, false);
    assert.equal(fixture.state.pushes, 1);
    assert.deepEqual(fixture.state.requests.find(([endpoint, payload]) => endpoint.endsWith('/pulls') && payload)[1], {
      title: 'Implementar R06', body: '', head: 'dev:feature', base: 'main', head_repo: 'project',
    });
    git.git(git.worktree, 'commit', '--allow-empty', '-m', 'novo');
    const updated = await service.readSummary(git.worktree);
    assert.equal(updated.headSha, git.head());
    assert.equal(updated.pull.headSha, details.headSha);
    assert.equal(updated.remoteAhead, 1);
    assert.equal(updated.outdated, true);
    assert.equal(updated.unpublished, true);
    assert.equal((await service.create(git.worktree, createInput(updated, true))).existing, true);
    assert.equal(fixture.state.pushes, 1);
    git.git(git.project, 'checkout', '--detach', git.baseSha);
    assert.equal((await service.readSummary(git.project)).accessState, 'detached_head');
    git.git(git.project, 'checkout', 'main');
    git.git(git.project, 'remote', 'set-url', '--push', 'origin', 'https://github.com/team/project.git');
    const same = githubFixture();
    const sameService = git.service(same);
    assert.match((await sameService.readDetails(git.project)).creationBlock, /igual à branch base/);
    same.state.targetPush = false;
    assert.match((await sameService.readDetails(git.worktree)).creationBlock, /permissão de push.*destino/);
  });

  test('lock por branch, rechecagem antes do POST e recuperação de duplicata 422', async t => {
    const git = await gitFixture(t);
    git.git(git.worktree, 'update-ref', 'refs/remotes/origin/feature', git.baseSha);
    git.git(git.worktree, 'branch', '--set-upstream-to=origin/feature', 'feature');
    for (const simulatedConflict of [false, true]) {
      const fixture = githubFixture({ remoteHead: git.baseSha });
      fixture.state.simulatedConflict = simulatedConflict;
      const service = git.service(fixture);
      const details = await service.readDetails(git.worktree);
      assert.equal(details.needsPush, true);
      assert.equal(details.upstream, 'origin/feature');
      assert.equal(details.ahead, 1);
      assert.equal(details.behind, 0);
      const input = createInput(details);
      const results = await Promise.all(Array.from({ length: 4 }, () => service.create(git.worktree, input)));
      assert.equal(fixture.state.posts, 1);
      assert.equal(fixture.state.pushes, 0);
      assert.equal(results.filter(item => item.created).length, simulatedConflict ? 0 : 1);
      assert.ok(results.every(item => item.pull.number === 42 && item.created !== item.existing));
      assert.deepEqual(await service.create(git.worktree, input), { created: false, existing: true, pull: results[0].pull });
      const index = fixture.state.requests.findIndex(([endpoint, payload]) => endpoint.endsWith('/pulls') && payload);
      const pullsBeforePost = fixture.state.requests.slice(0, index)
        .filter(([endpoint, payload]) => !payload && /\/pulls\?state=open/.test(endpoint));
      assert.ok(pullsBeforePost.length >= 3);
    }
    const single = githubFixture({ remoteHead: git.baseSha });
    const singleService = git.service(single);
    const singleDetails = await singleService.readDetails(git.worktree);
    await singleService.create(git.worktree, createInput(singleDetails));
    const singlePostIndex = single.state.requests.findIndex(([endpoint, payload]) => endpoint.endsWith('/pulls') && payload);
    assert.match(single.state.requests[singlePostIndex - 1][0], /\/pulls\?state=open/);
  });

  test('comparação legada restrita a GitLab e Bitbucket', async t => {
    const git = await gitFixture(t);
    const service = git.service(githubFixture());
    const options = { projectDir: git.project, worktreePath: git.worktree, branch: 'feature', baseBranch: 'main' };
    await assert.rejects(prepareWorktreePr({ ...options, push: true }), /Use a integração de PR para o GitHub/);
    git.git(git.project, 'remote', 'remove', 'origin');
    const noRemote = await service.readSummary(git.worktree);
    assert.equal(noRemote.accessState, 'not_github_repo');
    assert.equal(noRemote.externalPrAvailable, false);
    git.git(git.project, 'remote', 'add', 'origin', 'https://gitlab.com/team/project.git');
    const gitlabSummary = await service.readSummary(git.worktree);
    assert.equal(gitlabSummary.accessState, 'not_github_repo');
    assert.equal(gitlabSummary.externalPrAvailable, true);
    assert.deepEqual(await prepareWorktreePr(options), {
      pushed: false,
      url: 'https://gitlab.com/team/project/-/merge_requests/new?merge_request[source_branch]=feature&merge_request[target_branch]=main',
    });
    git.git(git.project, 'remote', 'set-url', '--push', 'origin', 'git@github.com:team/project.git');
    await assert.rejects(prepareWorktreePr({ ...options, push: true }), /O remote de push precisa apontar para GitLab ou Bitbucket/);
  });

  test('formata apenas feedback selecionado, com ordem e referências de arquivo estáveis', () => {
    const pull = { number: 42, repository: 'team/project', title: 'Revisar', url: 'https://github.com/team/project/pull/42',
      headSha: 'abc', headBranch: 'feature', baseBranch: 'main' };
    const checks = [{ id: 'check:9', name: 'Build', status: 'failure' }, { id: 'check:3', name: 'Tipos', status: 'failure' }];
    const comments = [{ id: 'inline:1', author: 'reviewer', path: 'src/test.ts', originalLine: 18, body: 'Corrigir o tipo.' }];
    const text = formatPrFeedbackPrompt(pull, checks, comments);
    assert.equal(text, formatPrFeedbackPrompt(pull, checks.toReversed(), comments));
    assert.match(text, /PR #42 em team\/project/);
    assert.match(text, /Commit verificado: abc/);
    assert.match(text, /Tipos \(failure\)[\s\S]*Build \(failure\)/);
    assert.match(text, /@src\/test.ts:18\nCorrigir o tipo\./);
    assert.doesNotMatch(formatPrFeedbackPrompt(pull, [], comments), /Build|Tipos/);
  });
}

module.exports = { githubFixture, gitFixture, createInput, formatPrFeedbackPrompt };
