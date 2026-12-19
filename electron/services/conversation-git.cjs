const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { runGit } = require('./worktrees.cjs');

const execFileAsync = promisify(execFile);
const gitText = (directory, args) => runGit(args, directory, { timeout: 5000 })
  .then(({ stdout }) => stdout.trim()).catch(() => '');

async function readGitBranch(directory) {
  const branch = await gitText(directory, ['symbolic-ref', '--quiet', 'HEAD']);
  if (branch.startsWith('refs/heads/')) return { branch: branch.slice('refs/heads/'.length) };
  const detached = await gitText(directory, ['rev-parse', '--short', 'HEAD']);
  return detached ? { detached } : {};
}

function githubRepository(url) {
  const match = url.match(/^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i);
  return match?.[1];
}

async function listGithubPulls(repo, owner, branch, publicOnly) {
  const query = new URLSearchParams({ state: 'open', head: owner + ':' + branch, per_page: '100' });
  const endpoint = 'repos/' + repo + '/pulls?' + query;
  const signal = AbortSignal.timeout(8000);
  const rows = [];
  try {
    for (let page = 1; ; page++) {
      const response = await fetch('https://api.github.com/' + endpoint + '&page=' + page, {
        signal, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Agent-Arsenal' },
      });
      if (!response.ok) throw new Error('GitHub: ' + response.status);
      const batch = await response.json();
      if (!Array.isArray(batch)) throw new Error("Resposta de PRs inválida.");
      rows.push(...batch);
      if (!response.headers.get('link')?.includes('rel="next"')) return rows;
    }
  } catch (error) {
    if (publicOnly) throw error;
    // gh uses the user's GitHub login for private repositories and exhausted public rate limits.
    const { stdout } = await execFileAsync('gh', ['api', '--hostname', 'github.com', '--paginate', '--slurp', endpoint],
      { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout).flat();
  }
}

async function readGitRemotes(directory, branch) {
  const [remotes, push, tracking, merge, defaultPush] = await Promise.all([
    gitText(directory, ['remote', '-v']),
    gitText(directory, ['config', '--get', 'branch.' + branch + '.pushRemote']),
    gitText(directory, ['config', '--get', 'branch.' + branch + '.remote']),
    gitText(directory, ['config', '--get', 'branch.' + branch + '.merge']),
    gitText(directory, ['config', '--get', 'remote.pushDefault']),
  ]);
  const targets = new Map();
  const sources = new Map();
  const ambiguousPush = new Set();
  const pushNames = new Set();
  for (const line of remotes.split(/\r?\n/)) {
    const entry = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (!entry) continue;
    const [, name, url, kind] = entry;
    if (kind === 'push') {
      if (pushNames.has(name)) ambiguousPush.add(name);
      pushNames.add(name);
    }
    const repo = githubRepository(url);
    if (!repo) continue;
    (kind === 'fetch' ? targets : sources).set(name, repo);
  }
  const remote = push || defaultPush || [tracking, 'origin', ...sources.keys()].find(name => pushNames.has(name));
  return { targets, sources, remote, tracking, merge, ambiguousPush };
}

async function readConversationGitLocal(directory) {
  const [git, headSha] = await Promise.all([
    readGitBranch(directory),
    gitText(directory, ['rev-parse', '--verify', 'HEAD']),
  ]);
  if (!git.branch) return { ...git, headSha: headSha || undefined };
  const upstream = await gitText(directory, ['rev-parse', '--abbrev-ref', '@{upstream}']);
  const distance = upstream && headSha ? await countCommits(directory, '@{upstream}', headSha) : {};
  return { ...git, headSha: headSha || undefined, upstream: upstream || undefined, ...distance };
}

async function countCommits(directory, base, head) {
  const output = await gitText(directory, ['rev-list', '--left-right', '--count', base + '...' + head]);
  if (!output) return {};
  const [behind, ahead] = output.split(/\s+/).map(Number);
  return { ahead, behind };
}

async function listBranchPulls(directory, branch, { publicOnly = false } = {}) {
  const { targets, sources, remote, tracking, merge } = await readGitRemotes(directory, branch);
  const source = sources.get(remote);
  if (!source) return [];
  const headRefs = [branch];
  if (remote === tracking && merge.startsWith('refs/heads/') && merge.slice(11) !== branch) headRefs.push(merge.slice(11));
  const repos = [...new Set([source, ...targets.values()])];
  const results = await Promise.allSettled(repos.flatMap(repo => headRefs.map(async ref => {
    const rows = await listGithubPulls(repo, source.split('/')[0], ref, publicOnly);
    return rows.flatMap(pull => {
      const { number } = pull;
      return pull.state === 'open' && pull.head?.ref === ref &&
        pull.head?.repo?.full_name?.toLowerCase() === source.toLowerCase() &&
        Number.isSafeInteger(number) && number > 0
        ? [{ number, url: 'https://github.com/' + repo + '/pull/' + number }] : [];
    });
  })));
  const pulls = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  return [...new Map(pulls.map(pull => [pull.url, pull])).values()].sort((a, b) => a.number - b.number);
}

module.exports = { readGitBranch, readConversationGitLocal, readGitRemotes, countCommits, listBranchPulls };
