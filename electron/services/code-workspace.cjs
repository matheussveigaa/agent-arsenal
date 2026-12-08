const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fuzzysort = require('fuzzysort');

const execFileAsync = promisify(execFile);

const MAX_FILE_SIZE = 2 * 1024 * 1024;
const MAX_SEARCH_VISITED = 20000;
const FILE_INDEX_CACHE_TTL_MS = 3000;
const fileIndexCache = new Map();
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  'release',
  '.linux-build',
  '.cache',
  '.turbo',
  '__pycache__',
  '.venv',
  'venv',
]);

const EXTENSION_LANGUAGES = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.c': 'c',
  '.h': 'c',
  '.sql': 'sql',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.bat': 'bat',
  '.cmd': 'bat',
  '.rb': 'ruby',
  '.php': 'php',
  '.swift': 'swift',
  '.ini': 'ini',
  '.toml': 'ini',
  '.env': 'ini',
  '.dockerfile': 'dockerfile',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.lua': 'lua',
  '.r': 'r',
  '.dart': 'dart',
};

const FILENAME_LANGUAGES = {
  dockerfile: 'dockerfile',
  makefile: 'plaintext',
  '.gitignore': 'ini',
  '.gitattributes': 'ini',
  '.editorconfig': 'ini',
  '.env': 'ini',
  '.npmrc': 'ini',
};

function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/');
}

function detectLanguage(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (FILENAME_LANGUAGES[base]) return FILENAME_LANGUAGES[base];
  if (base.startsWith('.env.')) return 'ini';
  const ext = path.extname(base);
  return EXTENSION_LANGUAGES[ext] || 'plaintext';
}

function isInsideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function resolveWithinRoot(projectRoot, relativePath = '', { mustExist = true } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') {
    throw new Error('Projeto inválido.');
  }
  const normalizedRel = typeof relativePath === 'string' ? relativePath.trim() : '';
  if (path.isAbsolute(normalizedRel)) {
    throw new Error('Caminho fora do projeto não é permitido.');
  }
  const realRoot = await fs.realpath(projectRoot);
  const candidate = path.resolve(realRoot, normalizedRel);
  if (!isInsideRoot(realRoot, candidate)) {
    throw new Error('Caminho fora do projeto não é permitido.');
  }
  if (mustExist) {
    const realTarget = await fs.realpath(candidate);
    if (!isInsideRoot(realRoot, realTarget)) {
      throw new Error('Link simbólico fora do projeto não é permitido.');
    }
    return { realRoot, target: realTarget, relative: toPosix(path.relative(realRoot, realTarget)) };
  }
  const parent = path.dirname(candidate);
  const realParent = await fs.realpath(parent);
  if (!isInsideRoot(realRoot, realParent)) {
    throw new Error('Caminho fora do projeto não é permitido.');
  }
  const target = path.join(realParent, path.basename(candidate));
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) {
      const realTarget = await fs.realpath(target);
      if (!isInsideRoot(realRoot, realTarget)) {
        throw new Error('Link simbólico fora do projeto não é permitido.');
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { realRoot, target, relative: toPosix(path.relative(realRoot, target)) };
}

function isBinaryBuffer(buffer) {
  const sampleLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

async function listWorkspaceDir(projectRoot, relativePath = '') {
  const { realRoot, target, relative } = await resolveWithinRoot(projectRoot, relativePath);
  const dirents = await fs.readdir(target, { withFileTypes: true });
  const entries = [];
  for (const dirent of dirents) {
    if (dirent.isDirectory() && IGNORED_DIRS.has(dirent.name)) continue;
    const entryFull = path.join(target, dirent.name);
    let kind = dirent.isDirectory() ? 'directory' : dirent.isFile() ? 'file' : null;
    if (!kind && dirent.isSymbolicLink()) {
      try {
        const realEntry = await fs.realpath(entryFull);
        if (!isInsideRoot(realRoot, realEntry)) continue;
        const stat = await fs.stat(realEntry);
        kind = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : null;
      } catch {
        continue;
      }
    }
    if (!kind) continue;
    if (kind === 'directory' && IGNORED_DIRS.has(dirent.name)) continue;
    const entryRel = relative ? `${relative}/${dirent.name}` : dirent.name;
    entries.push({ name: dirent.name, path: entryRel, kind });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return { path: relative, entries };
}

function hasIgnoredSegment(relativePath) {
  const segments = relativePath.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (IGNORED_DIRS.has(segments[i])) return true;
  }
  return false;
}

async function collectFilesViaGit(realRoot) {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: realRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const deletedResult = await execFileAsync('git', ['ls-files', '--deleted', '-z'], {
      cwd: realRoot,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }).catch(() => ({ stdout: '' }));
    const deleted = new Set(deletedResult.stdout ? deletedResult.stdout.split('\0').filter(Boolean) : []);
    const seen = new Set();
    const files = [];
    for (const raw of stdout.split('\0')) {
      if (!raw || deleted.has(raw) || seen.has(raw)) continue;
      const normalized = raw.replace(/\\/g, '/');
      if (normalized.startsWith('../') || normalized === '..' || hasIgnoredSegment(normalized)) continue;
      seen.add(raw);
      const name = path.posix.basename(normalized);
      files.push({
        name,
        path: normalized,
        namePrepared: fuzzysort.prepare(name),
        pathPrepared: fuzzysort.prepare(normalized),
      });
    }
    return files;
  } catch {
    return null;
  }
}

async function collectFilesViaWalk(realRoot) {
  const files = [];
  const queue = [''];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_SEARCH_VISITED) {
    const currentRel = queue.shift();
    const currentDir = currentRel ? path.join(realRoot, currentRel) : realRoot;
    let dirents;
    try {
      dirents = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (visited >= MAX_SEARCH_VISITED) break;
      visited++;
      if (dirent.isDirectory()) {
        if (IGNORED_DIRS.has(dirent.name)) continue;
        queue.push(currentRel ? `${currentRel}/${dirent.name}` : dirent.name);
        continue;
      }
      if (!dirent.isFile()) continue;
      const entryRel = currentRel ? `${currentRel}/${dirent.name}` : dirent.name;
      files.push({
        name: dirent.name,
        path: entryRel,
        namePrepared: fuzzysort.prepare(dirent.name),
        pathPrepared: fuzzysort.prepare(entryRel),
      });
    }
  }
  return files;
}

async function getWorkspaceFileIndex(realRoot) {
  const cached = fileIndexCache.get(realRoot);
  if (cached && Date.now() - cached.createdAt < FILE_INDEX_CACHE_TTL_MS) {
    return cached.files;
  }
  const files = (await collectFilesViaGit(realRoot)) ?? (await collectFilesViaWalk(realRoot));
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }));
  fileIndexCache.set(realRoot, { createdAt: Date.now(), files });
  return files;
}

function invalidateWorkspaceFileCache(projectRoot) {
  if (!projectRoot) {
    fileIndexCache.clear();
    return;
  }
  fileIndexCache.delete(projectRoot);
}

async function searchWorkspaceFiles(projectRoot, query = '', limit = 80) {
  const { realRoot } = await resolveWithinRoot(projectRoot, '');
  const needle = String(query || '').trim().replace(/\\/g, '/');
  const files = await getWorkspaceFileIndex(realRoot);

  if (!needle) {
    return files.slice(0, limit).map(({ name, path: filePath }) => ({ name, path: filePath, kind: 'file' }));
  }

  const results = fuzzysort.go(needle, files, /** @type {any} */ ({
    keys: ['namePrepared', 'pathPrepared'],
    limit,
    threshold: 0.1,
    /** @param {any} r */
    scoreFn: r => {
      const nameScore = r[0] ? r[0].score : -Infinity;
      const pathScore = r[1] ? r[1].score : -Infinity;
      if (nameScore === -Infinity && pathScore === -Infinity) return -Infinity;
      const bonus = nameScore > -Infinity && !needle.includes('/') ? 0.08 : 0;
      return Math.max(nameScore + bonus, pathScore);
    },
  }));

  return /** @type {any[]} */ (Array.from(results)).map(result => ({
    name: result.obj.name,
    path: result.obj.path,
    kind: 'file',
  }));
}

async function readWorkspaceFile(projectRoot, relativePath) {
  if (!relativePath || !String(relativePath).trim()) {
    throw new Error('Informe o arquivo a ser aberto.');
  }
  const { target, relative } = await resolveWithinRoot(projectRoot, relativePath);
  const stat = await fs.stat(target);
  if (!stat.isFile()) {
    throw new Error('O caminho selecionado não é um arquivo.');
  }
  const language = detectLanguage(relative);
  if (stat.size > MAX_FILE_SIZE) {
    return {
      path: relative,
      content: '',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      language,
      binary: false,
      tooLarge: true,
    };
  }
  const buffer = await fs.readFile(target);
  if (isBinaryBuffer(buffer)) {
    return {
      path: relative,
      content: '',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      language,
      binary: true,
      tooLarge: false,
    };
  }
  return {
    path: relative,
    content: buffer.toString('utf8'),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    language,
    binary: false,
    tooLarge: false,
  };
}

async function writeWorkspaceFile(projectRoot, relativePath, content) {
  if (!relativePath || !String(relativePath).trim()) {
    throw new Error('Informe o arquivo a ser salvo.');
  }
  if (typeof content !== 'string') {
    throw new Error('Conteúdo de arquivo inválido.');
  }
  const { realRoot, target, relative } = await resolveWithinRoot(projectRoot, relativePath, { mustExist: false });
  await fs.writeFile(target, content, 'utf8');
  invalidateWorkspaceFileCache(realRoot);
  const stat = await fs.stat(target);
  return {
    path: relative,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

async function checkOpenableWorkspaceFile(projectRoot, targetPath) {
  if (!projectRoot || typeof projectRoot !== 'string') return null;
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) return null;
  let realRoot;
  try {
    realRoot = await fs.realpath(projectRoot);
  } catch {
    return null;
  }
  const trimmed = targetPath.trim();
  const candidate = path.resolve(realRoot, trimmed);
  if (!path.isAbsolute(trimmed) && !isInsideRoot(realRoot, candidate)) return null;
  let realTarget;
  try {
    realTarget = await fs.realpath(candidate);
  } catch {
    return null;
  }
  if (!isInsideRoot(realRoot, realTarget)) return null;
  let stat;
  try {
    stat = await fs.stat(realTarget);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_FILE_SIZE) return null;
  if (stat.size > 0) {
    const sampleSize = Math.min(stat.size, 8192);
    const buffer = Buffer.allocUnsafe(sampleSize);
    const handle = await fs.open(realTarget, 'r');
    try {
      const { bytesRead } = await handle.read(buffer, 0, sampleSize, 0);
      if (isBinaryBuffer(buffer.subarray(0, bytesRead))) return null;
    } finally {
      await handle.close();
    }
  }
  const relative = toPosix(path.relative(realRoot, realTarget));
  return {
    path: relative,
    size: stat.size,
    language: detectLanguage(relative),
  };
}

async function readGitOriginal(projectRoot, relativePath) {
  const { realRoot, relative } = await resolveWithinRoot(projectRoot, relativePath);
  try {
    const { stdout } = await execFileAsync('git', ['show', `HEAD:${relative}`], {
      cwd: realRoot,
      encoding: 'utf8',
      maxBuffer: MAX_FILE_SIZE + 65536,
      windowsHide: true,
    });
    return { available: true, content: stdout };
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || '');
    const reason = /not a git repository/i.test(stderr)
      ? 'Este projeto não é um repositório Git.'
      : /exists on disk, but not in|does not exist in|invalid object name/i.test(stderr)
        ? 'Arquivo ainda não versionado no HEAD do Git.'
        : 'Não foi possível obter a versão HEAD do Git.';
    return { available: false, content: '', reason };
  }
}

module.exports = {
  MAX_FILE_SIZE,
  IGNORED_DIRS,
  detectLanguage,
  checkOpenableWorkspaceFile,
  listWorkspaceDir,
  searchWorkspaceFiles,
  invalidateWorkspaceFileCache,
  readWorkspaceFile,
  writeWorkspaceFile,
  readGitOriginal,
};
