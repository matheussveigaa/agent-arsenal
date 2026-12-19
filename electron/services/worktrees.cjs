const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30000;
const HOOK_TIMEOUT_MS = 120000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const CONFIG_RELATIVE_PATH = path.join('.arsenal', 'worktree.json');

function resolveCanonicalPath(target) {
  const resolved = path.resolve(target);
  try {
    return fsSync.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function isInside(parent, target) {
  const resolvedParent = resolveCanonicalPath(parent);
  const resolvedTarget = resolveCanonicalPath(target);
  const relative = path.relative(resolvedParent, resolvedTarget);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function isSameOrInside(parent, target) {
  const resolvedParent = resolveCanonicalPath(parent);
  const resolvedTarget = resolveCanonicalPath(target);
  if (process.platform === 'win32') {
    if (resolvedParent.toLowerCase() === resolvedTarget.toLowerCase()) return true;
  } else if (resolvedParent === resolvedTarget) {
    return true;
  }
  return isInside(resolvedParent, resolvedTarget);
}

function normalizePathKey(target) {
  const resolved = resolveCanonicalPath(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function projectHash(repoRoot) {
  const identity = process.platform === 'win32' ? path.resolve(repoRoot).toLowerCase() : path.resolve(repoRoot);
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

function worktreesBaseDir(storageRoot, repoRoot) {
  return path.join(storageRoot, 'worktrees', projectHash(repoRoot));
}

async function runGit(args, cwd, { timeout = GIT_TIMEOUT_MS } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    const stderr = String(error?.stderr ?? '').trim();
    const stdout = String(error?.stdout ?? '').trim();
    const detail = stderr || stdout || error?.message || 'Falha ao executar git.';
    const wrapped = /** @type {Error & { code?: any; stdout?: string; stderr?: string }} */ (new Error(detail));
    wrapped.code = error?.code;
    wrapped.stdout = stdout;
    wrapped.stderr = stderr;
    throw wrapped;
  }
}

function sanitizeBranchSegment(value, fallback = 'sessao') {
  const raw = typeof value === 'string' ? value.trim() : '';
  const ascii = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/-+/g, '-')
    .replace(/\.\.+/g, '-')
    .replace(/^[-/.]+|[-/.]+$/g, '');
  const trimmed = ascii.slice(0, 48).replace(/^[-/.]+|[-/.]+$/g, '');
  return trimmed || fallback;
}

function normalizeCustomBranchName(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (raw.length > 100 || /[\u0000-\u001f\u007f~^:?*[\]\\@{}\s]/.test(raw) || raw.includes('..') || raw.startsWith('-') || raw.startsWith('/') || raw.endsWith('/') || raw.endsWith('.') || raw.endsWith('.lock')) {
    throw new Error('Nome de branch inválido. Use apenas letras, números, "/", "-" ou "_".');
  }
  return raw;
}

function normalizeStringList(value, fieldName) {
  if (value === undefined || value === null) return [];
  const items = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null;
  if (!items) throw new Error(`Campo "${fieldName}" inválido em .arsenal/worktree.json.`);
  return items
    .map(item => {
      if (typeof item !== 'string') throw new Error(`Campo "${fieldName}" deve conter apenas textos.`);
      return item.trim();
    })
    .filter(Boolean);
}

function normalizeWorktreeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { copyFiles: [], setup: [], teardown: [] };
  }
  return {
    copyFiles: normalizeStringList(raw.copyFiles, 'copyFiles'),
    setup: normalizeStringList(raw.setup, 'setup'),
    teardown: normalizeStringList(raw.teardown, 'teardown'),
  };
}

async function readWorktreeConfig(repoRoot) {
  if (!repoRoot) return { copyFiles: [], setup: [], teardown: [], exists: false };
  const file = path.join(repoRoot, CONFIG_RELATIVE_PATH);
  try {
    const content = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(content);
    return { ...normalizeWorktreeConfig(parsed), exists: true };
  } catch (error) {
    if (error.code === 'ENOENT') return { copyFiles: [], setup: [], teardown: [], exists: false };
    throw new Error(`Falha ao ler ${CONFIG_RELATIVE_PATH}: ${error.message}`);
  }
}

async function saveWorktreeConfig(directory, input) {
  const info = await inspectGitRepository(directory);
  if (!info.available || !info.repoRoot) {
    throw new Error('O projeto selecionado não é um repositório Git.');
  }
  const normalized = normalizeWorktreeConfig(input);
  const file = path.join(info.repoRoot, CONFIG_RELATIVE_PATH);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  return { ...normalized, exists: true };
}

async function inspectGitRepository(directory) {
  if (!directory || !fsSync.existsSync(directory)) {
    return { available: false, repoRoot: null, currentBranch: null, hasCommits: false, config: { copyFiles: [], setup: [], teardown: [], exists: false } };
  }
  try {
    const { stdout: top } = await runGit(['rev-parse', '--show-toplevel'], directory);
    const repoRoot = path.resolve(top.trim());
    let hasCommits = true;
    try {
      await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
    } catch {
      hasCommits = false;
    }
    let currentBranch = null;
    try {
      const { stdout: branchOut } = await runGit(['symbolic-ref', '--short', 'HEAD'], repoRoot);
      currentBranch = branchOut.trim() || null;
    } catch {
      if (hasCommits) {
        const { stdout: headOut } = await runGit(['rev-parse', '--short', 'HEAD'], repoRoot);
        currentBranch = headOut.trim() || null;
      }
    }
    let config = { copyFiles: [], setup: [], teardown: [], exists: false };
    try {
      config = await readWorktreeConfig(repoRoot);
    } catch {
      // Invalid config surfaces on explicit read/create; inspection still reports repo availability.
    }
    return { available: true, repoRoot, currentBranch, hasCommits, config };
  } catch {
    return { available: false, repoRoot: null, currentBranch: null, hasCommits: false, config: { copyFiles: [], setup: [], teardown: [], exists: false } };
  }
}

function parseWorktreePorcelain(output) {
  const entries = [];
  const blocks = String(output ?? '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!lines.length) continue;
    /** @type {any} */
    const item = { path: '', head: '', branch: null, detached: false, bare: false, locked: false, prunable: false };
    for (const line of lines) {
      if (line.startsWith('worktree ')) item.path = path.resolve(line.slice('worktree '.length).trim());
      else if (line.startsWith('HEAD ')) item.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        item.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'detached') item.detached = true;
      else if (line === 'bare') item.bare = true;
      else if (line === 'locked' || line.startsWith('locked ')) item.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) item.prunable = true;
    }
    if (item.path) entries.push(item);
  }
  return entries;
}

async function getWorktreeStatus(worktreePath, baseBranch = null) {
  const exists = fsSync.existsSync(worktreePath);
  if (!exists) {
    return { exists: false, dirty: false, changedFiles: 0, ahead: 0, behind: 0, branch: null };
  }
  let dirty = false;
  let changedFiles = 0;
  try {
    const { stdout } = await runGit(['status', '--porcelain'], worktreePath);
    const lines = stdout.split(/\r?\n/).filter(line => line.trim().length > 0);
    changedFiles = lines.length;
    dirty = changedFiles > 0;
  } catch {
    // ignore
  }
  let branch = null;
  try {
    const { stdout } = await runGit(['symbolic-ref', '--short', 'HEAD'], worktreePath);
    branch = stdout.trim() || null;
  } catch {
    // detached
  }
  let ahead = 0;
  let behind = 0;
  if (baseBranch) {
    try {
      const { stdout } = await runGit(['rev-list', '--left-right', '--count', `${baseBranch}...HEAD`], worktreePath);
      const parts = stdout.trim().split(/\s+/);
      if (parts.length === 2) {
        behind = Number.parseInt(parts[0], 10) || 0;
        ahead = Number.parseInt(parts[1], 10) || 0;
      }
    } catch {
      // ignore if baseBranch no longer exists
    }
  }
  return { exists, dirty, changedFiles, ahead, behind, branch };
}

async function registeredWorktreePath(projectDir, requestedPath) {
  const info = await inspectGitRepository(projectDir);
  if (!info.available || !info.repoRoot || typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath)) {
    throw new Error('Worktree inválida.');
  }
  const { stdout } = await runGit(['worktree', 'list', '--porcelain'], info.repoRoot);
  const entry = parseWorktreePorcelain(stdout).find(item => normalizePathKey(item.path) === normalizePathKey(requestedPath));
  if (!entry || !fsSync.statSync(entry.path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('A worktree não está disponível neste repositório.');
  }
  return entry.path;
}

async function listWorktrees({ projectDir, storageRoot, knownSessions = [] }) {
  const info = await inspectGitRepository(projectDir);
  if (!info.available || !info.repoRoot) return [];
  const { stdout } = await runGit(['worktree', 'list', '--porcelain'], info.repoRoot);
  const rawList = parseWorktreePorcelain(stdout);
  const managedRoot = storageRoot ? worktreesBaseDir(storageRoot, info.repoRoot) : null;
  const repoKey = normalizePathKey(info.repoRoot);

  const sessionsByPath = new Map();
  for (const session of knownSessions) {
    if (!session?.worktree?.path) continue;
    const key = normalizePathKey(session.worktree.path);
    const list = sessionsByPath.get(key) ?? [];
    list.push(session);
    sessionsByPath.set(key, list);
  }

  const results = [];
  for (const entry of rawList) {
    const key = normalizePathKey(entry.path);
    const isMain = key === repoKey;
    const managed = Boolean(managedRoot && isInside(managedRoot, entry.path))
      || Boolean(entry.branch && entry.branch.startsWith('arsenal/'));
    const linked = sessionsByPath.get(key) ?? [];
    const baseBranch = linked[0]?.worktree?.baseBranch || info.currentBranch || null;
    const status = await getWorktreeStatus(entry.path, isMain ? null : baseBranch);
    const orphan = !isMain && managed && linked.length === 0;
    results.push({
      path: entry.path,
      head: entry.head,
      branch: entry.branch ?? status.branch,
      baseBranch,
      detached: entry.detached,
      bare: entry.bare,
      locked: entry.locked,
      prunable: entry.prunable,
      isMain,
      managed,
      orphan,
      exists: status.exists,
      dirty: status.dirty,
      changedFiles: status.changedFiles,
      ahead: status.ahead,
      behind: status.behind,
      sessions: linked.map(item => ({
        id: item.id,
        name: item.name,
        task: item.task,
        contextId: item.contextId,
        live: Boolean(item.live),
      })),
    });
  }
  return results;
}

async function copyConfiguredFiles(repoRoot, worktreePath, copyFiles) {
  const copied = [];
  for (const rel of copyFiles) {
    const src = path.resolve(repoRoot, rel);
    const dst = path.resolve(worktreePath, rel);
    if (!isInside(repoRoot, src) || !isInside(worktreePath, dst)) {
      throw new Error(`Caminho inválido em copyFiles: "${rel}" deve permanecer dentro do repositório.`);
    }
    if (!fsSync.existsSync(src)) continue;
    const stat = await fs.lstat(src);
    if (stat.isSymbolicLink()) continue;
    await fs.mkdir(path.dirname(dst), { recursive: true });
    if (stat.isDirectory()) {
      await fs.cp(src, dst, { recursive: true, force: true });
    } else {
      await fs.copyFile(src, dst);
    }
    copied.push(rel);
  }
  return copied;
}

function runShellCommand(command, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const append = chunk => {
      output = (output + chunk.toString('utf8')).slice(-32000);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Hook excedeu o tempo limite (${Math.round(HOOK_TIMEOUT_MS / 1000)}s): ${command}`));
    }, HOOK_TIMEOUT_MS);
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(output.trim());
      else reject(new Error(`Hook falhou (saída ${code}): ${command}${output.trim() ? '\n' + output.trim() : ''}`));
    });
  });
}

async function runHooks(commands, { cwd, repoRoot, branch, baseBranch }) {
  if (!commands?.length) return [];
  const env = {
    ...process.env,
    ARSENAL_WORKTREE_PATH: cwd,
    ARSENAL_REPO_ROOT: repoRoot,
    ARSENAL_WORKTREE_BRANCH: branch || '',
    ARSENAL_BASE_BRANCH: baseBranch || '',
  };
  const outputs = [];
  for (const command of commands) {
    const out = await runShellCommand(command, cwd, env);
    outputs.push({ command, output: out });
  }
  return outputs;
}

async function branchExists(repoRoot, branch) {
  try {
    await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot);
    return true;
  } catch {
    return false;
  }
}

async function resolveUniqueBranch(repoRoot, requestedBranch, label, sessionId) {
  const custom = normalizeCustomBranchName(requestedBranch);
  if (custom) {
    if (await branchExists(repoRoot, custom)) {
      throw new Error(`A branch "${custom}" já existe neste repositório.`);
    }
    return custom;
  }
  const slug = sanitizeBranchSegment(label, 'sessao');
  const shortId = (sessionId || crypto.randomUUID()).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
  let candidate = `arsenal/${slug}-${shortId}`;
  let suffix = 2;
  while (await branchExists(repoRoot, candidate)) {
    candidate = `arsenal/${slug}-${shortId}-${suffix++}`;
  }
  return candidate;
}

async function createWorktree({ projectDir, storageRoot, sessionId, branchName = undefined, baseBranch = undefined, label = undefined }) {
  const info = await inspectGitRepository(projectDir);
  if (!info.available || !info.repoRoot) {
    throw new Error('O projeto selecionado não é um repositório Git.');
  }
  if (!info.hasCommits) {
    throw new Error('O repositório Git ainda não possui commits. Faça um commit inicial antes de criar uma worktree.');
  }
  const repoRoot = info.repoRoot;
  const resolvedBase = baseBranch || info.currentBranch || 'HEAD';
  const branch = await resolveUniqueBranch(repoRoot, branchName, label, sessionId);
  const folderId = `${sanitizeBranchSegment(branch.replace(/^arsenal\//, ''), 'wt').replace(/\//g, '-')}-${crypto.randomUUID().slice(0, 6)}`;
  const baseDir = worktreesBaseDir(storageRoot, repoRoot);
  await fs.mkdir(baseDir, { recursive: true });
  const worktreePath = path.join(baseDir, folderId);

  const config = await readWorktreeConfig(repoRoot);
  await runGit(['worktree', 'add', '-b', branch, worktreePath, resolvedBase], repoRoot);

  try {
    const canonicalPath = resolveCanonicalPath(worktreePath);
    const copiedFiles = await copyConfiguredFiles(repoRoot, canonicalPath, config.copyFiles);
    const setupResults = await runHooks(config.setup, { cwd: canonicalPath, repoRoot, branch, baseBranch: resolvedBase });
    return {
      path: canonicalPath,
      branch,
      baseBranch: resolvedBase,
      repoRoot,
      createdAt: new Date().toISOString(),
      copiedFiles,
      setupResults,
    };
  } catch (error) {
    // Rollback worktree and branch if setup failed
    await runGit(['worktree', 'remove', '--force', worktreePath], repoRoot).catch(() => {});
    await runGit(['worktree', 'prune'], repoRoot).catch(() => {});
    await runGit(['branch', '-D', branch], repoRoot).catch(() => {});
    throw error;
  }
}

async function removeWorktree({ projectDir, worktreePath, branch, force = false, deleteBranch = false }) {
  const info = await inspectGitRepository(projectDir);
  if (!info.available || !info.repoRoot) {
    throw new Error('O projeto selecionado não é um repositório Git.');
  }
  const repoRoot = info.repoRoot;
  if (normalizePathKey(worktreePath) === normalizePathKey(repoRoot)) {
    throw new Error('Não é possível remover a pasta principal do repositório.');
  }
  const status = await getWorktreeStatus(worktreePath);
  if (status.exists && status.dirty && !force) {
    throw new Error(`A worktree possui ${status.changedFiles} alteração(ões) não commitada(s). Confirme a remoção forçada ou faça commit antes.`);
  }

  let config = { copyFiles: [], setup: [], teardown: [], exists: false };
  try {
    config = await readWorktreeConfig(repoRoot);
  } catch {
    if (!force) throw new Error('Falha ao ler .arsenal/worktree.json para executar teardown.');
  }

  if (status.exists && config.teardown.length) {
    try {
      await runHooks(config.teardown, { cwd: worktreePath, repoRoot, branch: branch || status.branch, baseBranch: info.currentBranch });
    } catch (error) {
      if (!force) throw error;
    }
  }

  if (status.exists) {
    const removeArgs = ['worktree', 'remove'];
    if (force) removeArgs.push('--force');
    removeArgs.push(worktreePath);
    await runGit(removeArgs, repoRoot);
  }
  await runGit(['worktree', 'prune'], repoRoot).catch(() => {});

  const targetBranch = branch || status.branch;
  if (deleteBranch && targetBranch && targetBranch !== info.currentBranch) {
    await runGit(['branch', force ? '-D' : '-d', targetBranch], repoRoot).catch(error => {
      if (!force) throw new Error(`Worktree removida, mas não foi possível excluir a branch "${targetBranch}": ${error.message}`);
    });
  }
  return { ok: true };
}

async function mergeWorktree({ projectDir, worktreePath, branch, targetBranch, mode = 'merge' }) {
  const info = await inspectGitRepository(projectDir);
  if (!info.available || !info.repoRoot) {
    throw new Error('O projeto selecionado não é um repositório Git.');
  }
  const repoRoot = info.repoRoot;
  const resolvedTarget = targetBranch || info.currentBranch;
  if (!resolvedTarget) throw new Error('Não foi possível identificar a branch de destino.');
  if (!branch) throw new Error('Worktree sem branch associada.');
  if (branch === resolvedTarget) throw new Error('A branch da worktree já é igual à branch de destino.');

  const wtStatus = await getWorktreeStatus(worktreePath);
  if (!wtStatus.exists) throw new Error('A pasta da worktree não existe mais.');
  if (wtStatus.dirty) {
    throw new Error(`Existem ${wtStatus.changedFiles} alteração(ões) não commitada(s) na worktree. Faça commit antes de executar ${mode}.`);
  }

  if (mode === 'rebase') {
    try {
      await runGit(['rebase', resolvedTarget], worktreePath);
      return { ok: true, mode: 'rebase', message: `Branch "${branch}" rebased sobre "${resolvedTarget}".` };
    } catch (error) {
      await runGit(['rebase', '--abort'], worktreePath).catch(() => {});
      throw new Error(`Conflito ao fazer rebase de "${branch}" sobre "${resolvedTarget}". O rebase foi abortado para manter a worktree limpa.\n${error.message}`);
    }
  }

  const mainStatus = await getWorktreeStatus(repoRoot);
  if (mainStatus.dirty) {
    throw new Error(`O repositório principal possui ${mainStatus.changedFiles} alteração(ões) não commitada(s). Faça commit ou stash antes do merge.`);
  }
  if (info.currentBranch !== resolvedTarget) {
    throw new Error(`O repositório principal está na branch "${info.currentBranch ?? 'detached'}", mas o destino é "${resolvedTarget}". Troque para "${resolvedTarget}" antes do merge.`);
  }
  try {
    const { stdout } = await runGit(['merge', '--no-edit', branch], repoRoot);
    return { ok: true, mode: 'merge', message: stdout.trim() || `Merge de "${branch}" em "${resolvedTarget}" concluído.` };
  } catch (error) {
    await runGit(['merge', '--abort'], repoRoot).catch(() => {});
    throw new Error(`Conflito ao fazer merge de "${branch}" em "${resolvedTarget}". O merge foi abortado para manter o repositório limpo.\n${error.message}`);
  }
}

function parseRemotePrUrl(remoteUrl, branch, baseBranch) {
  const clean = String(remoteUrl ?? '').trim().replace(/\.git$/, '');
  const encodedBranch = encodeURIComponent(branch);
  const encodedBase = baseBranch ? encodeURIComponent(baseBranch) : '';

  let host = '';
  let repoPath = '';
  const sshMatch = clean.match(/^git@([^:]+):(.+)$/);
  const httpsMatch = clean.match(/^https?:\/\/([^/]+)\/(.+)$/);
  if (sshMatch) {
    host = sshMatch[1].toLowerCase();
    repoPath = sshMatch[2];
  } else if (httpsMatch) {
    host = httpsMatch[1].toLowerCase();
    repoPath = httpsMatch[2];
  } else {
    return null;
  }

  if (host.includes('github.com')) {
    const compare = encodedBase ? `${encodedBase}...${encodedBranch}` : encodedBranch;
    return `https://${host}/${repoPath}/compare/${compare}?expand=1`;
  }
  if (host.includes('gitlab')) {
    const target = encodedBase ? `&merge_request[target_branch]=${encodedBase}` : '';
    return `https://${host}/${repoPath}/-/merge_requests/new?merge_request[source_branch]=${encodedBranch}${target}`;
  }
  if (host.includes('bitbucket.org')) {
    return `https://${host}/${repoPath}/pull-requests/new?source=${encodedBranch}`;
  }
  return null;
}

async function prepareWorktreePr({ projectDir, worktreePath, branch, baseBranch, push = false }) {
  worktreePath = await registeredWorktreePath(projectDir, worktreePath);
  const info = await inspectGitRepository(projectDir);
  if (!branch) throw new Error('Worktree sem branch associada.');
  const wtStatus = await getWorktreeStatus(worktreePath);
  if (!wtStatus.exists || wtStatus.branch !== branch) throw new Error('A branch da worktree mudou. Atualize a lista.');

  const comparison = remoteUrl => {
    const url = parseRemotePrUrl(remoteUrl, branch, baseBranch || info.currentBranch);
    if (!url || new URL(url).hostname.includes('github.com')) return null;
    return url;
  };
  const { stdout } = await runGit(['remote', 'get-url', 'origin'], worktreePath);
  const url = comparison(stdout.trim());
  if (!url) throw new Error('Use a integração de PR para o GitHub. A comparação externa está disponível para GitLab e Bitbucket.');
  if (push === true) {
    const { stdout: pushUrls } = await runGit(['remote', 'get-url', '--push', '--all', 'origin'], worktreePath);
    if (!pushUrls.trim().split(/\r?\n/).every(comparison)) {
      throw new Error('O remote de push precisa apontar para GitLab ou Bitbucket.');
    }
    await runGit(['push', '-u', '--', 'origin', branch], worktreePath, { timeout: 60_000 });
  }
  return { url, pushed: push === true };
}

function openExternalTerminal(targetPath) {
  if (!targetPath || !fsSync.existsSync(targetPath)) {
    throw new Error('A pasta da worktree não existe.');
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-Command', `Set-Location -LiteralPath '${targetPath.replace(/'/g, "''")}'`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return;
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', ['-a', 'Terminal', targetPath], { detached: true, stdio: 'ignore' });
    child.unref();
    return;
  }
  // Linux: try common terminal emulators in order
  /** @type {[string, string[]][]} */
  const candidates = [
    ['x-terminal-emulator', ['--working-directory', targetPath]],
    ['gnome-terminal', ['--working-directory', targetPath]],
    ['konsole', ['--workdir', targetPath]],
    ['xfce4-terminal', ['--working-directory', targetPath]],
    ['alacritty', ['--working-directory', targetPath]],
    ['kitty', ['--directory', targetPath]],
  ];
  for (const [bin, args] of candidates) {
    try {
      const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return;
    } catch {
      // try next
    }
  }
  throw new Error('Nenhum emulador de terminal suportado foi encontrado no Linux.');
}

module.exports = {
  runGit,
  CONFIG_RELATIVE_PATH,
  inspectGitRepository,
  readWorktreeConfig,
  saveWorktreeConfig,
  listWorktrees,
  registeredWorktreePath,
  getWorktreeStatus,
  createWorktree,
  removeWorktree,
  mergeWorktree,
  prepareWorktreePr,
  parseRemotePrUrl,
  parseWorktreePorcelain,
  sanitizeBranchSegment,
  normalizeCustomBranchName,
  worktreesBaseDir,
  openExternalTerminal,
  isSameOrInside,
};
