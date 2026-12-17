const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { parseRemotePrUrl, runGit } = require('./worktrees.cjs');
const { countCommits, readConversationGitLocal, readGitRemotes } = require('./conversation-git.cjs');

const execFileAsync = promisify(execFile);
const accessMessages = {
  gh_missing: 'Instale o GitHub CLI (gh) para acessar os dados do PR.',
  unauthenticated: 'Entre no GitHub com gh auth login.',
  forbidden: 'O GitHub recusou o acesso. Verifique as permissões e os escopos da conta.',
  not_found_or_private: 'Repositório ou recurso privado, removido ou indisponível para esta conta.',
  rate_limited: 'Limite de requisições do GitHub atingido. Tente novamente mais tarde.',
  network_error: 'Não foi possível consultar o GitHub. Verifique a conexão e tente novamente.',
  not_github_repo: 'Nenhum remote de push do GitHub foi encontrado.',
  detached_head: 'O HEAD está destacado. Selecione uma branch para usar PRs.',
};

function classifyAccess(error) {
  const message = String(error?.message ?? '');
  if (error?.code === 'ENOENT') return 'gh_missing';
  if (error?.status === 429 || /rate limit|x-ratelimit-remaining:\s*0/i.test(message)) return 'rate_limited';
  if (error?.status === 401 || /gh auth login|not logged|authentication required|bad credentials/i.test(message)) return 'unauthenticated';
  if (error?.status === 403) return 'forbidden';
  if (error?.status === 404) return 'not_found_or_private';
  return 'network_error';
}

async function ghRequest(endpoint, payload) {
  const args = ['api', '--hostname', 'github.com', '--include', '-H', 'Accept: application/vnd.github+json'];
  if (payload) args.push('--method', 'POST', '--input', '-');
  const pending = execFileAsync('gh', [...args, endpoint], {
    windowsHide: true, timeout: 12_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
  });
  if (payload) {
    pending.child.stdin.on('error', () => {});
    pending.child.stdin.end(JSON.stringify(payload));
  }
  let stdout;
  try {
    ({ stdout } = await pending);
  } catch (error) {
    const output = String(error.stdout ?? '');
    const headers = output.split(/\r?\n\r?\n/, 1)[0];
    const stderr = String(error.stderr ?? '');
    const status = Number(headers.match(/^HTTP\/\S+ (\d+)/m)?.[1] ?? stderr.match(/HTTP (\d+)/)?.[1]);
    const message = [stderr, output.slice(headers.length).trim(), headers.match(/^x-ratelimit-remaining:.*$/im)?.[0]].filter(Boolean).join('\n');
    throw Object.assign(new Error(message), { code: error.code, status });
  }
  const separator = stdout.match(/\r?\n\r?\n/);
  if (!separator) throw new Error('Resposta inválida do GitHub.');
  const headers = stdout.slice(0, separator.index);
  return { data: JSON.parse(stdout.slice(separator.index + separator[0].length)),
    next: /^link:.*rel="next"/im.test(headers) };
}

const sameRepo = (first, second) => first?.toLowerCase() === second?.toLowerCase();
const repoPath = repo => 'repos/' + repo;
const encode = encodeURIComponent;
const toPull = (repository, row) => ({
  repository, number: row.number, title: row.title ?? '', url: 'https://github.com/' + repository + '/pull/' + row.number,
  headSha: row.head.sha, headBranch: row.head.ref, headRepository: row.head.repo?.full_name, baseBranch: row.base?.ref ?? '',
});

function checkState(value) {
  if (['failure', 'error', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(value)) return 'failing';
  if (value === 'success') return 'passing';
  if (['neutral', 'skipped', 'cancelled', 'completed'].includes(value)) return 'neutral';
  return 'pending';
}

function aggregateChecks(checks) {
  for (const state of ['failing', 'pending', 'passing', 'neutral']) {
    if (checks.some(check => check.state === state)) return state;
  }
  return 'none';
}

function createGithubPrService({ request = ghRequest, git = runGit } = {}) {
  const inFlight = new Map();
  const summaries = new Map();
  const get = async path => (await request(path)).data;
  async function pages(path, field) {
    const rows = [];
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({ per_page: '100', page: String(page) });
      const { data, next } = await request(path + (path.includes('?') ? '&' : '?') + query);
      const batch = field ? data[field] : data;
      if (!Array.isArray(batch)) throw new Error('Resposta paginada inválida do GitHub.');
      rows.push(...batch);
      if (!next) return rows;
    }
  }

  async function findPulls(repository, source, headBranch) {
    const query = new URLSearchParams({ state: 'open', head: source.split('/')[0] + ':' + headBranch });
    const rows = await pages(repoPath(repository) + '/pulls?' + query);
    return rows.filter(row => row.state === 'open' && row.head?.ref === headBranch &&
      sameRepo(source, row.head.repo?.full_name) && Number.isSafeInteger(row.number) && row.number > 0)
      .map(row => toPull(repository, row));
  }

  async function inspect(directory, local) {
    if (local.detached) return { ...local, accessState: 'detached_head', accessMessage: accessMessages.detached_head };
    if (!local.branch) return { ...local, accessState: 'not_github_repo', accessMessage: accessMessages.not_github_repo };
    const { targets, sources, remote, tracking, merge, ambiguousPush } = await readGitRemotes(directory, local.branch);
    const source = sources.get(remote);
    if (!source) {
      const originUrl = await runGit(['remote', 'get-url', 'origin'], directory, { timeout: 5000 })
        .then(({ stdout }) => stdout.trim()).catch(() => '');
      const parsedExternal = originUrl ? parseRemotePrUrl(originUrl, local.branch) : null;
      const externalPrAvailable = Boolean(parsedExternal && !new URL(parsedExternal).hostname.includes('github.com'));
      return { ...local, accessState: 'not_github_repo', accessMessage: accessMessages.not_github_repo, externalPrAvailable };
    }
    const headBranch = local.branch;
    const trackedBranch = remote === tracking && merge.startsWith('refs/heads/') ? merge.slice(11) : headBranch;
    const targetCandidates = [targets.get(tracking), targets.get('upstream'), targets.get(remote), targets.get('origin')];
    let partial = { ...local, source, headBranch };
    try {
      // Read the source and its fork parent before choosing a default target.
      const sourceMeta = await get(repoPath(source));
      const configured = [...targetCandidates, ...targets.values()].filter(repo => repo && !sameRepo(repo, source));
      const network = [sourceMeta.parent?.full_name, sourceMeta.source?.full_name].filter(Boolean);
      const target = configured.find(repo => network.some(parent => sameRepo(repo, parent))) ??
        network[0] ?? targetCandidates.find(Boolean) ?? source;
      partial = { ...partial, repository: target };
      const targetMeta = sameRepo(target, source) ? sourceMeta : await get(repoPath(target));
      const repositories = [...new Map([target, source, ...configured].map(repo => [repo.toLowerCase(), repo])).values()];
      const pullResults = await Promise.allSettled(repositories.map(repo => findPulls(repo, source, headBranch)));
      const pulls = pullResults.flatMap(result => result.status === 'fulfilled' ? result.value : []);
      if (!pulls.length && trackedBranch !== headBranch && trackedBranch !== targetMeta.default_branch) {
        pulls.push(...await findPulls(target, source, trackedBranch).catch(() => []));
      }
      const pull = pulls[0];
      if (!pull && pullResults[0].status === 'rejected') throw pullResults[0].reason;
      const permission = targetMeta.permissions;
      const baseBranch = targetMeta.default_branch;
      const fork = !sameRepo(target, source);
      const creationBlock = targetMeta.archived ? 'O repositório de destino está arquivado.'
        : permission?.pull !== true ? 'Sua conta não tem permissão de leitura no repositório de destino.'
          : !fork && permission.push !== true ? 'Sua conta não tem permissão de push no repositório de destino.'
            : !local.headSha ? 'Crie um commit antes de abrir um PR.'
              : !baseBranch ? 'A branch base do repositório está indisponível.'
                : !fork && headBranch === baseBranch ? 'A branch de origem é igual à branch base.' : undefined;
      const pushBlock = sourceMeta.archived ? 'O repositório de origem está arquivado.'
        : sourceMeta.permissions?.push !== true ? 'Sua conta não tem permissão de push no repositório de origem.'
          : ambiguousPush.has(remote) ? 'O remote possui mais de uma URL de push.' : undefined;
      partial = { ...partial, accessState: 'ok', baseBranch, pull,
        pullRequests: pulls.map(({ number, url }) => ({ number, url })),
        creationBlock, pushBlock, remote,
        permissions: { pull: permission?.pull === true, push: permission?.push === true, archived: targetMeta.archived === true },
      };
      let remoteHeadSha = pull?.headSha;
      if (!pull && !creationBlock) {
        try {
          remoteHeadSha = (await get(repoPath(source) + '/branches/' + encode(headBranch))).commit.sha;
        } catch (error) {
          if (classifyAccess(error) !== 'not_found_or_private') throw error;
        }
      }
      const distance = remoteHeadSha && local.headSha ? await countCommits(directory, remoteHeadSha, local.headSha) : {};
      const unpublished = Boolean(local.headSha && (distance.ahead > 0 ||
        (distance.ahead === undefined && !remoteHeadSha && !creationBlock)));
      return { ...partial, remoteHeadSha, remoteAhead: distance.ahead, remoteBehind: distance.behind,
        remoteDiverged: Boolean(remoteHeadSha && distance.ahead === undefined && local.headSha !== remoteHeadSha),
        unpublished, needsPush: unpublished,
        outdated: Boolean(pull?.headSha && local.headSha && pull.headSha !== local.headSha),
      };
    } catch (error) {
      const accessState = classifyAccess(error);
      return { ...partial, accessState, accessMessage: accessMessages[accessState] };
    }
  }

  async function checksFor(pull) {
    if (!pull?.headSha) return { checks: [], ciState: pull ? 'unavailable' : 'none', checksState: pull ? 'unavailable' : 'ok' };
    async function commitPages(suffix, field) {
      const path = repository => repoPath(repository) + '/commits/' + encode(pull.headSha) + suffix;
      const fork = pull.headRepository && !sameRepo(pull.headRepository, pull.repository);
      let rows;
      try {
        rows = await pages(path(pull.repository), field);
      } catch (error) {
        if (!fork || error.status !== 404) throw error;
      }
      return fork && !rows?.length ? pages(path(pull.headRepository), field) : rows;
    }
    const [runs, statuses] = await Promise.allSettled([
      commitPages('/check-runs?filter=latest', 'check_runs'),
      commitPages('/statuses'),
    ]);
    const checks = [];
    if (runs.status === 'fulfilled') {
      for (const row of runs.value) {
        const status = row.conclusion ?? row.status;
        checks.push({ id: 'check:' + row.id, name: row.name, status, state: checkState(status),
          summary: row.output?.summary || row.output?.title, detail: row.output?.text, url: row.details_url || row.html_url });
      }
    }
    if (statuses.status === 'fulfilled') {
      const seen = new Set();
      for (const row of statuses.value) {
        if (seen.has(row.context)) continue;
        seen.add(row.context);
        checks.push({ id: 'status:' + row.id, name: row.context, status: row.state,
          state: checkState(row.state), summary: row.description, url: row.target_url });
      }
    }
    const failures = [runs, statuses].filter(result => result.status === 'rejected');
    if (!failures.length) return { checks, ciState: aggregateChecks(checks), checksState: 'ok' };
    const access = failures.map(result => classifyAccess(result.reason));
    const denied = access.find(state => ['forbidden', 'unauthenticated', 'not_found_or_private'].includes(state));
    return { checks, ciState: denied ? 'access_error' : 'unavailable',
      checksState: denied ? 'access_denied' : 'unavailable', checksAccessError: accessMessages[denied ?? access[0]] };
  }

  async function threadResolution(pull) {
    const [owner, name] = pull.repository.split('/');
    const byRoot = new Map();
    const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String) {
      repository(owner:$owner,name:$name) { pullRequest(number:$number) {
        reviewThreads(first:100,after:$cursor) {
          nodes { isResolved comments(first:1) { nodes { databaseId } } }
          pageInfo { endCursor hasNextPage }
        }
      } }
    }`;
    let cursor = null;
    do {
      const { data } = await request('graphql', { query, variables: { owner, name, number: pull.number, cursor } });
      const threads = data.data?.repository?.pullRequest?.reviewThreads;
      if (!threads) break;
      for (const thread of threads.nodes) {
        const root = thread.comments.nodes[0]?.databaseId;
        if (root) byRoot.set(root, thread.isResolved);
      }
      cursor = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null;
    } while (cursor);
    return byRoot;
  }

  async function commentsFor(pull) {
    if (!pull) return { comments: [] };
    const root = repoPath(pull.repository);
    const endpoint = root + '/pulls/' + pull.number;
    const [inline, reviews, issue] = await Promise.allSettled([
      pages(endpoint + '/comments'), pages(endpoint + '/reviews'), pages(root + '/issues/' + pull.number + '/comments'),
    ]);
    const resolution = inline.status === 'fulfilled' && inline.value.length
      ? await threadResolution(pull).catch(() => new Map()) : new Map();
    const comments = [];
    for (const { kind, result } of [
      { kind: 'inline', result: inline },
      { kind: 'review', result: reviews },
      { kind: 'issue', result: issue },
    ]) {
      if (result.status !== 'fulfilled') continue;
      for (const row of result.value) {
        if (!row.body?.trim()) continue;
        const thread = row.in_reply_to_id ?? row.id;
        comments.push({ id: kind + ':' + row.id, kind, author: row.user?.login ?? 'GitHub',
          body: row.body, createdAt: row.created_at ?? row.submitted_at, url: row.html_url,
          ...(kind === 'inline' ? { path: row.path, line: row.line, originalLine: row.original_line,
            threadId: String(thread), diffHunk: row.diff_hunk, resolved: resolution.get(thread) } : {}),
        });
      }
    }
    comments.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
    const failure = [inline, reviews, issue].find(result => result.status === 'rejected');
    return { comments, commentsAccessError: failure ? accessMessages[classifyAccess(failure.reason)] : undefined };
  }

  async function readSummary(directory) {
    const local = await readConversationGitLocal(directory);
    const upstream = 'upstream' in local ? local.upstream : undefined;
    const key = JSON.stringify([directory, local.branch, local.headSha, upstream]);
    if (summaries.has(key)) return summaries.get(key);
    const pending = (async () => {
      const status = await inspect(directory, local);
      const { ciState, checksState, checksAccessError } = await checksFor(status.pull);
      return { ...status, ciState, checksState, checksAccessError };
    })();
    summaries.set(key, pending);
    try { return await pending; }
    finally { summaries.delete(key); }
  }

  async function readDetails(directory) {
    const status = await inspect(directory, await readConversationGitLocal(directory));
    const [checks, comments] = await Promise.all([checksFor(status.pull), commentsFor(status.pull)]);
    return { ...status, ...checks, ...comments };
  }

  async function create(directory, input) {
    const local = await readConversationGitLocal(directory);
    const status = await inspect(directory, local);
    if (status.pull) return { created: false, existing: true, pull: status.pull };
    if (status.accessState !== 'ok' || status.creationBlock) throw new Error(status.accessMessage ?? status.creationBlock);
    if (!input || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 256 ||
      typeof input.body !== 'string' || input.body.length > 65536) throw new Error('Informe um título e uma descrição válidos para o PR.');
    if (input.headSha !== local.headSha || input.branch !== local.branch || input.repository !== status.repository ||
      input.baseBranch !== status.baseBranch || input.headBranch !== status.headBranch || input.source !== status.source) {
      throw new Error('A branch ou o destino do PR mudou. Atualize os dados antes de continuar.');
    }
    const { repository, source, headBranch, baseBranch, remote } = status;
    const key = (repository + '/' + source.split('/')[0]).toLowerCase() + ':' + headBranch;
    const locate = async () => (await findPulls(repository, source, headBranch))[0];
    const existing = pull => ({ created: false, existing: true, pull });
    if (inFlight.has(key)) return existing((await inFlight.get(key)).pull);
    const pending = (async () => {
      const beforePush = await locate();
      if (beforePush) return existing(beforePush);
      if (!status.remoteHeadSha && input.push !== true) throw new Error('A branch ainda não existe no remoto. Autorize o push para criar o PR.');
      if (input.push === true && status.needsPush) {
        if (status.pushBlock) throw new Error(status.pushBlock);
        const current = await readConversationGitLocal(directory);
        const remotes = await readGitRemotes(directory, current.branch);
        if (current.headSha !== local.headSha || current.branch !== local.branch ||
          remotes.remote !== remote || !sameRepo(remotes.sources.get(remote), source) || remotes.ambiguousPush.has(remote)) {
          throw new Error('A branch ou o remote de push mudou. Atualize os dados antes de continuar.');
        }
        try {
          await git(['push', '--', remote, local.headSha + ':refs/heads/' + headBranch], directory, { timeout: 60_000 });
        } catch {
          throw new Error('Git recusou o push. Verifique as credenciais, as regras da branch e os commits remotos.');
        }
      }
      const beforePost = await locate();
      if (beforePost) return existing(beforePost);
      const current = await readConversationGitLocal(directory);
      if (current.branch !== local.branch || current.headSha !== local.headSha) {
        throw new Error('A revisão local mudou. Atualize os dados antes de continuar.');
      }
      const fork = !sameRepo(source, repository);
      try {
        const { data } = await request(repoPath(repository) + '/pulls', {
          title: input.title.trim(), body: input.body, base: baseBranch,
          head: fork ? source.split('/')[0] + ':' + headBranch : headBranch,
          ...(fork ? { head_repo: source.split('/')[1] } : {}),
        });
        return { created: true, existing: false, pull: toPull(repository, data) };
      } catch (error) {
        if (error.status === 422 || /pull request already exists/i.test(error.message)) {
          const pull = await locate().catch(() => undefined);
          if (pull) return existing(pull);
          throw new Error('O GitHub recusou o PR. Verifique se a branch remota tem commits diferentes da base.');
        }
        throw new Error(accessMessages[classifyAccess(error)]);
      }
    })();
    inFlight.set(key, pending);
    try { return await pending; }
    finally { inFlight.delete(key); }
  }

  return { readSummary, readDetails, create };
}

module.exports = { createGithubPrService, githubPr: createGithubPrService(), classifyAccess, aggregateChecks };
