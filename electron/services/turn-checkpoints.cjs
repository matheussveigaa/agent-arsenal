const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { IGNORED_DIRS } = require('./code-workspace.cjs');

const execFileAsync = promisify(execFile);

const MAX_CHECKPOINT_FILE_SIZE = 5 * 1024 * 1024;
const MAX_WALK_FILES = 25000;
const MAX_CHECKPOINTS = 30;
const MAX_BLOB_BYTES = 100 * 1024 * 1024;
const MAX_DIFF_CHARS = 120000;
const DIFF_CONTEXT_LINES = 3;

const WALK_IGNORED_DIRS = new Set([
  ...IGNORED_DIRS,
  '.arsenal',
  '.checkpoints',
]);

const ALLOWED_ENV_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const SECRET_EXTENSIONS = /\.(?:pem|key|p12|pfx|jks)$/i;
const WINDOWS_RENAME_RETRIES = [20, 40, 80, 160, 250, 350, 500, 750];
const TEMPORARY_WINDOWS_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

const storeLocks = new Map();

function withStoreLock(key, operation) {
  const normalized = process.platform === 'win32' ? key.toLowerCase() : key;
  const run = (storeLocks.get(normalized) ?? Promise.resolve()).then(operation);
  const tail = run.catch(() => {});
  storeLocks.set(normalized, tail);
  void tail.then(() => {
    if (storeLocks.get(normalized) === tail) storeLocks.delete(normalized);
  });
  return run;
}

function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/');
}

function normalizeRelativeInput(relativePath) {
  return String(relativePath ?? '').trim().replace(/\\/g, '/');
}

function isInsideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function hasIgnoredSegment(relativePath) {
  const segments = relativePath.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (WALK_IGNORED_DIRS.has(segments[i])) return true;
  }
  return false;
}

function isSecretPath(relativePath) {
  const normalized = normalizeRelativeInput(relativePath);
  if (!normalized) return false;
  const base = path.posix.basename(normalized).toLowerCase();
  if (base === '.env') return true;
  if (base.startsWith('.env.')) return !ALLOWED_ENV_NAMES.has(base);
  if (SECRET_EXTENSIONS.test(base)) return true;
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519')) return true;
  if (base === '.npmrc' || base === '.netrc' || base === '.pypirc') return true;
  if (/^credentials.*\.json$/i.test(base)) return true;
  return false;
}

function isBinaryBuffer(buffer) {
  const sampleLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function resolveWithinRoot(projectRoot, relativePath = '', { mustExist = true } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') {
    throw new Error('Pasta de trabalho inválida.');
  }
  const raw = typeof relativePath === 'string' ? relativePath.trim() : '';
  if (raw.includes('\0')) {
    throw new Error('Caminho fora do projeto não é permitido.');
  }
  const normalizedRel = raw.replace(/\\/g, '/');
  if (path.isAbsolute(raw) || path.posix.isAbsolute(normalizedRel)) {
    throw new Error('Caminho fora do projeto não é permitido.');
  }
  const realRoot = await fs.realpath(projectRoot);
  const segments = normalizedRel ? normalizedRel.split('/').filter(Boolean) : [];
  if (segments.some(seg => seg === '..')) {
    throw new Error('Caminho fora do projeto não é permitido.');
  }
  const candidate = path.resolve(realRoot, ...segments);
  if (!isInsideRoot(realRoot, candidate)) {
    throw new Error('Caminho fora do projeto não é permitido.');
  }
  if (mustExist) {
    const stat = await fs.lstat(candidate);
    if (stat.isSymbolicLink()) {
      const realTarget = await fs.realpath(candidate);
      if (!isInsideRoot(realRoot, realTarget)) {
        throw new Error('Link simbólico fora do projeto não é permitido.');
      }
      return { realRoot, target: realTarget, isSymlink: true, relative: toPosix(path.relative(realRoot, realTarget)) };
    }
    const realTarget = await fs.realpath(candidate);
    if (!isInsideRoot(realRoot, realTarget)) {
      throw new Error('Link simbólico fora do projeto não é permitido.');
    }
    return { realRoot, target: realTarget, isSymlink: false, relative: toPosix(path.relative(realRoot, realTarget)) };
  }

  // Walk segments so missing nested directories still validate every existing ancestor.
  let current = realRoot;
  for (let index = 0; index < segments.length; index++) {
    const next = path.join(current, segments[index]);
    let stat;
    try {
      stat = await fs.lstat(next);
    } catch (error) {
      if (error.code === 'ENOENT') {
        const remaining = segments.slice(index);
        const target = path.join(current, ...remaining);
        if (!isInsideRoot(realRoot, target)) {
          throw new Error('Caminho fora do projeto não é permitido.');
        }
        return { realRoot, target, isSymlink: false, relative: segments.join('/') };
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      const realNext = await fs.realpath(next);
      if (!isInsideRoot(realRoot, realNext)) {
        throw new Error('Link simbólico fora do projeto não é permitido.');
      }
      if (index === segments.length - 1) {
        return { realRoot, target: next, isSymlink: true, relative: segments.join('/') };
      }
      current = realNext;
    } else {
      current = next;
    }
  }
  return { realRoot, target: current, isSymlink: false, relative: segments.join('/') };
}

async function replaceFile(temporary, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(temporary, target);
      return;
    } catch (error) {
      const wait = WINDOWS_RENAME_RETRIES[attempt];
      if (process.platform !== 'win32' || wait === undefined || !TEMPORARY_WINDOWS_ERRORS.has(error.code)) throw error;
      await delay(wait);
    }
  }
}

async function atomicWriteBuffer(target, buffer, mode = 0o600) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, buffer, { flag: 'wx', mode });
  try {
    if (process.platform !== 'win32') {
      await fs.chmod(temporary, mode).catch(() => {});
    }
    await replaceFile(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function ensureDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory()) {
    throw new Error('O diretório esperado não é uma pasta válida.');
  }
  if (process.platform !== 'win32') {
    await fs.chmod(directory, 0o700).catch(() => {});
  }
}

async function ensureWorkingDirectory(workingDirectory) {
  if (!workingDirectory || typeof workingDirectory !== 'string') {
    throw new Error('A pasta de trabalho desta sessão não foi informada.');
  }
  let stat;
  try {
    stat = await fs.stat(workingDirectory);
  } catch {
    throw new Error('A pasta de trabalho desta sessão não está disponível no disco.');
  }
  if (!stat.isDirectory()) {
    throw new Error('A pasta de trabalho desta sessão não é um diretório válido.');
  }
  return fs.realpath(workingDirectory);
}

async function isGitRepository(workingDirectory) {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'safe.directory=*', 'rev-parse', '--is-inside-work-tree'], {
      cwd: workingDirectory,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function listGitCandidatePaths(realRoot) {
  const { stdout } = await execFileAsync('git', ['-c', 'safe.directory=*', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: realRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const deletedResult = await execFileAsync('git', ['-c', 'safe.directory=*', 'ls-files', '--deleted', '-z'], {
    cwd: realRoot,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  }).catch(() => ({ stdout: '' }));
  const deleted = new Set(deletedResult.stdout ? deletedResult.stdout.split('\0').filter(Boolean) : []);
  const seen = new Set();
  const paths = [];
  for (const raw of stdout.split('\0')) {
    if (!raw || deleted.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    const normalized = raw.replace(/\\/g, '/');
    paths.push(normalized);
  }
  return paths;
}

async function listWalkCandidatePaths(realRoot, skipped) {
  const paths = [];
  const queue = [''];
  let visited = 0;

  while (queue.length > 0 && paths.length < MAX_WALK_FILES && visited < MAX_WALK_FILES * 2) {
    const currentRel = queue.shift();
    const currentDir = currentRel ? path.join(realRoot, currentRel) : realRoot;
    let dirents;
    try {
      dirents = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (paths.length >= MAX_WALK_FILES) break;
      visited++;
      const entryRel = currentRel ? `${currentRel}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (WALK_IGNORED_DIRS.has(dirent.name)) continue;
        queue.push(entryRel);
        continue;
      }
      if (dirent.isSymbolicLink()) {
        const entryFull = path.join(currentDir, dirent.name);
        try {
          const realEntry = await fs.realpath(entryFull);
          if (!isInsideRoot(realRoot, realEntry)) {
            skipped.outsideRoot += 1;
          }
        } catch {
          skipped.outsideRoot += 1;
        }
        continue;
      }
      if (!dirent.isFile()) continue;
      paths.push(entryRel);
    }
  }
  return paths;
}

async function scanWorkspace(workingDirectory, { collectBuffers = false } = {}) {
  const realRoot = await ensureWorkingDirectory(workingDirectory);
  const skipped = { secrets: 0, tooLarge: 0, outsideRoot: 0 };
  const isGitRepo = await isGitRepository(realRoot);
  const candidates = isGitRepo
    ? await listGitCandidatePaths(realRoot)
    : await listWalkCandidatePaths(realRoot, skipped);

  const files = {};
  const buffers = collectBuffers ? new Map() : null;

  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('../') || normalized === '..' || path.posix.isAbsolute(normalized) || normalized.includes('\0')) {
      skipped.outsideRoot += 1;
      continue;
    }
    if (!isGitRepo && hasIgnoredSegment(normalized)) continue;
    if (isGitRepo && (normalized === '.arsenal' || normalized.startsWith('.arsenal/') || normalized === '.git' || normalized.startsWith('.git/'))) {
      continue;
    }
    if (isSecretPath(normalized)) {
      skipped.secrets += 1;
      continue;
    }
    let resolved;
    try {
      resolved = await resolveWithinRoot(realRoot, normalized, { mustExist: true });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      skipped.outsideRoot += 1;
      continue;
    }
    if (resolved.isSymlink) {
      continue;
    }
    let stat;
    try {
      stat = await fs.lstat(resolved.target);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      skipped.outsideRoot += 1;
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > MAX_CHECKPOINT_FILE_SIZE) {
      skipped.tooLarge += 1;
      continue;
    }
    let buffer;
    try {
      buffer = await fs.readFile(resolved.target);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (buffer.length > MAX_CHECKPOINT_FILE_SIZE) {
      skipped.tooLarge += 1;
      continue;
    }
    const hash = sha256Buffer(buffer);
    files[resolved.relative] = {
      hash,
      size: buffer.length,
      mode: stat.mode & 0o777,
    };
    if (buffers) buffers.set(hash, buffer);
  }

  return { realRoot, isGitRepo, files, skipped, buffers };
}

function splitLines(text) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function myersEditScript(a, b) {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) return [];
  if (max > 4000) return null;

  const offset = max;
  let v = new Int32Array(2 * max + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        const edits = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step--) {
          const prev = trace[step];
          const ck = cx - cy;
          let prevK;
          if (ck === -step || (ck !== step && prev[offset + ck - 1] < prev[offset + ck + 1])) {
            prevK = ck + 1;
          } else {
            prevK = ck - 1;
          }
          const prevX = prev[offset + prevK];
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            cx--;
            cy--;
            edits.push({ type: 'equal', line: a[cx], oldIndex: cx, newIndex: cy });
          }
          if (cx > prevX) {
            cx--;
            edits.push({ type: 'remove', line: a[cx], oldIndex: cx });
          } else if (cy > prevY) {
            cy--;
            edits.push({ type: 'add', line: b[cy], newIndex: cy });
          }
        }
        while (cx > 0 && cy > 0) {
          cx--;
          cy--;
          edits.push({ type: 'equal', line: a[cx], oldIndex: cx, newIndex: cy });
        }
        edits.reverse();
        return edits;
      }
    }
  }
  return null;
}

function buildDiffOperations(oldLines, newLines) {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const ops = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: oldLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  const midEdits = myersEditScript(midOld, midNew);
  if (midEdits) {
    for (const edit of midEdits) {
      if (edit.type === 'equal') {
        ops.push({
          type: 'equal',
          line: edit.line,
          oldLine: prefix + edit.oldIndex + 1,
          newLine: prefix + edit.newIndex + 1,
        });
      } else if (edit.type === 'remove') {
        ops.push({ type: 'remove', line: edit.line, oldLine: prefix + edit.oldIndex + 1 });
      } else {
        ops.push({ type: 'add', line: edit.line, newLine: prefix + edit.newIndex + 1 });
      }
    }
  } else {
    for (let i = 0; i < midOld.length; i++) {
      ops.push({ type: 'remove', line: midOld[i], oldLine: prefix + i + 1 });
    }
    for (let i = 0; i < midNew.length; i++) {
      ops.push({ type: 'add', line: midNew[i], newLine: prefix + i + 1 });
    }
  }

  const suffixOldStart = oldLines.length - suffix;
  const suffixNewStart = newLines.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({
      type: 'equal',
      line: oldLines[suffixOldStart + i],
      oldLine: suffixOldStart + i + 1,
      newLine: suffixNewStart + i + 1,
    });
  }
  return ops;
}

function createUnifiedDiff(relativePath, oldText, newText) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const ops = buildDiffOperations(oldLines, newLines);

  let added = 0;
  let removed = 0;
  const changeIndices = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type === 'add') {
      added++;
      changeIndices.push(i);
    } else if (ops[i].type === 'remove') {
      removed++;
      changeIndices.push(i);
    }
  }

  if (!changeIndices.length) {
    return {
      diff: `--- a/${relativePath}\n+++ b/${relativePath}\n@@ -1,0 +1,0 @@\n (Diferença apenas em quebras de linha finais)`,
      added: 0,
      removed: 0,
      truncated: false,
    };
  }

  const hunks = [];
  let idx = 0;
  while (idx < changeIndices.length) {
    let start = Math.max(0, changeIndices[idx] - DIFF_CONTEXT_LINES);
    let end = Math.min(ops.length - 1, changeIndices[idx] + DIFF_CONTEXT_LINES);
    while (idx + 1 < changeIndices.length && changeIndices[idx + 1] - DIFF_CONTEXT_LINES <= end + 1) {
      idx++;
      end = Math.min(ops.length - 1, changeIndices[idx] + DIFF_CONTEXT_LINES);
    }
    hunks.push({ start, end });
    idx++;
  }

  const header = [`--- a/${relativePath}`, `+++ b/${relativePath}`];
  const body = [];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldCount = slice.filter(op => op.type !== 'add').length;
    const newCount = slice.filter(op => op.type !== 'remove').length;
    const firstOld = slice.find(op => op.oldLine !== undefined)?.oldLine;
    const firstNew = slice.find(op => op.newLine !== undefined)?.newLine;
    const oldStart = oldCount === 0 ? (firstNew ? Math.max(0, firstNew - 1) : 0) : firstOld;
    const newStart = newCount === 0 ? (firstOld ? Math.max(0, firstOld - 1) : 0) : firstNew;
    body.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : op.type === 'remove' ? '-' : ' ';
      body.push(`${prefix}${op.line}`);
    }
  }

  let diff = [...header, ...body].join('\n');
  let truncated = false;
  if (diff.length > MAX_DIFF_CHARS) {
    diff = diff.slice(0, MAX_DIFF_CHARS);
    const lastNewline = diff.lastIndexOf('\n');
    if (lastNewline > 0) diff = diff.slice(0, lastNewline);
    truncated = true;
  }

  return { diff, added, removed, truncated };
}

function computeStateToken(files, checkpointId) {
  const entries = Object.keys(files)
    .sort()
    .map(filePath => [filePath, files[filePath].hash]);
  return createHash('sha256')
    .update(JSON.stringify({ checkpointId, entries }))
    .digest('hex');
}

function summarizeCheckpoint(checkpoint) {
  return {
    id: checkpoint.id,
    kind: checkpoint.kind,
    phase: checkpoint.phase,
    ...(checkpoint.turnId ? { turnId: checkpoint.turnId } : {}),
    ...(checkpoint.label ? { label: checkpoint.label } : {}),
    createdAt: checkpoint.createdAt,
    ...(checkpoint.isBaseline ? { isBaseline: true } : {}),
    skipped: checkpoint.skipped ?? { secrets: 0, tooLarge: 0, outsideRoot: 0 },
  };
}

function referencedBlobBytes(checkpoints) {
  const seen = new Map();
  for (const cp of checkpoints) {
    for (const entry of Object.values(cp.files ?? {})) {
      if (entry?.hash && !seen.has(entry.hash)) {
        seen.set(entry.hash, Number(entry.size) || 0);
      }
    }
  }
  let total = 0;
  for (const size of seen.values()) total += size;
  return { totalBytes: total, hashes: new Set(seen.keys()) };
}

function createCheckpointStore(checkpointDir) {
  const manifestPath = path.join(checkpointDir, 'manifest.json');
  const blobsDir = path.join(checkpointDir, 'blobs');

  async function readManifest() {
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.checkpoints)) {
        return { version: 1, checkpoints: parsed.checkpoints };
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    return { version: 1, checkpoints: [] };
  }

  async function writeManifest(manifest) {
    await ensureDirectory(checkpointDir);
    await atomicWriteBuffer(manifestPath, Buffer.from(JSON.stringify(manifest), 'utf8'), 0o600);
  }

  async function ensureBlob(hash, buffer) {
    const blobPath = path.join(blobsDir, hash);
    try {
      const stat = await fs.lstat(blobPath);
      if (stat.isFile()) return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await atomicWriteBuffer(blobPath, buffer, 0o600);
  }

  async function readBlob(hash) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error('Identificador de blob inválido.');
    }
    const blobPath = path.join(blobsDir, hash);
    const buffer = await fs.readFile(blobPath);
    if (sha256Buffer(buffer) !== hash) {
      throw new Error(`Integridade do blob ${hash.slice(0, 12)} comprometida.`);
    }
    return buffer;
  }

  async function pruneAndGc(manifest) {
    const list = manifest.checkpoints;
    while (list.length > MAX_CHECKPOINTS) {
      // Preserve index 0 (initial baseline) and keep the recent window.
      const removeIndex = list[0]?.isBaseline && list.length > 1 ? 1 : 0;
      list.splice(removeIndex, 1);
    }

    let { totalBytes, hashes } = referencedBlobBytes(list);
    while (totalBytes > MAX_BLOB_BYTES && list.length > 1) {
      const removeIndex = list.length > 2 && list[0]?.isBaseline ? 1 : 0;
      list.splice(removeIndex, 1);
      ({ totalBytes, hashes } = referencedBlobBytes(list));
    }

    try {
      const entries = await fs.readdir(blobsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name.endsWith('.tmp')) continue;
        if (!hashes.has(entry.name)) {
          await fs.rm(path.join(blobsDir, entry.name), { force: true }).catch(() => {});
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async function captureLocked({ workingDirectory, phase, kind = 'turn', turnId, label, scan }) {
    await ensureDirectory(checkpointDir);
    await ensureDirectory(blobsDir);
    const snapshot = scan ?? await scanWorkspace(workingDirectory, { collectBuffers: true });
    for (const entry of Object.values(snapshot.files)) {
      const buf = snapshot.buffers.get(entry.hash);
      if (buf) await ensureBlob(entry.hash, buf);
    }

    const manifest = await readManifest();
    const isBaseline = manifest.checkpoints.length === 0;
    const checkpoint = {
      id: randomUUID(),
      kind,
      phase,
      ...(turnId ? { turnId } : {}),
      ...(label ? { label: String(label).slice(0, 180) } : {}),
      createdAt: new Date().toISOString(),
      workingDirectory: snapshot.realRoot,
      isGitRepo: snapshot.isGitRepo,
      isBaseline,
      skipped: snapshot.skipped,
      files: snapshot.files,
    };
    manifest.checkpoints.push(checkpoint);
    await pruneAndGc(manifest);
    await writeManifest(manifest);
    return summarizeCheckpoint(checkpoint);
  }

  function findReferenceCheckpoint(checkpoints, target) {
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      if (checkpoints[i].phase === 'after' && checkpoints[i].kind !== 'pre-restore') {
        return checkpoints[i];
      }
    }
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      if (checkpoints[i].phase === 'before' && checkpoints[i].kind !== 'pre-restore') {
        return checkpoints[i];
      }
    }
    return target;
  }

  async function computeDelta({ workingDirectory, checkpointId }) {
    const manifest = await readManifest();
    const target = manifest.checkpoints.find(cp => cp.id === checkpointId);
    if (!target) {
      throw new Error('Checkpoint não encontrado para esta sessão.');
    }
    const scan = await scanWorkspace(workingDirectory, { collectBuffers: true });
    const reference = findReferenceCheckpoint(manifest.checkpoints, target);
    const stateToken = computeStateToken(scan.files, checkpointId);
    const allPaths = Array.from(new Set([
      ...Object.keys(scan.files),
      ...Object.keys(target.files ?? {}),
    ])).sort((a, b) => a.localeCompare(b));

    const items = [];
    for (const relPath of allPaths) {
      if (isSecretPath(relPath)) continue;
      const cur = scan.files[relPath];
      const tgt = target.files?.[relPath];
      if (cur?.hash === tgt?.hash) continue;

      const action = !cur && tgt ? 'create' : cur && !tgt ? 'delete' : 'modify';
      const ref = reference.files?.[relPath];
      let conflict = null;
      if (ref && cur && ref.hash !== cur.hash) conflict = 'modified-after-turn';
      else if (!ref && cur) conflict = 'created-after-turn';
      else if (ref && !cur) conflict = 'deleted-after-turn';

      items.push({ relPath, action, conflict, cur, tgt });
    }

    const skipped = {
      secrets: Math.max(scan.skipped.secrets, target.skipped?.secrets ?? 0),
      tooLarge: Math.max(scan.skipped.tooLarge, target.skipped?.tooLarge ?? 0),
      outsideRoot: Math.max(scan.skipped.outsideRoot, target.skipped?.outsideRoot ?? 0),
    };

    return { manifest, target, scan, reference, stateToken, items, skipped };
  }

  return {
    checkpointDir,
    async capture(options) {
      return withStoreLock(checkpointDir, () => captureLocked(options));
    },
    async list() {
      return withStoreLock(checkpointDir, async () => {
        const manifest = await readManifest();
        return manifest.checkpoints.map(summarizeCheckpoint);
      });
    },
    async get(checkpointId) {
      return withStoreLock(checkpointDir, async () => {
        const manifest = await readManifest();
        return manifest.checkpoints.find(cp => cp.id === checkpointId) ?? null;
      });
    },
    async previewRestore({ workingDirectory, checkpointId }) {
      return withStoreLock(checkpointDir, async () => {
        const { target, scan, stateToken, items, skipped } = await computeDelta({ workingDirectory, checkpointId });
        const files = [];
        let createCount = 0;
        let modifyCount = 0;
        let deleteCount = 0;
        let conflictCount = 0;

        for (const item of items) {
          if (item.action === 'create') createCount++;
          else if (item.action === 'modify') modifyCount++;
          else deleteCount++;
          if (item.conflict) conflictCount++;

          const curBuffer = item.cur ? (scan.buffers.get(item.cur.hash) ?? Buffer.alloc(0)) : Buffer.alloc(0);
          const tgtBuffer = item.tgt ? await readBlob(item.tgt.hash) : Buffer.alloc(0);
          const binary = (item.cur && isBinaryBuffer(curBuffer)) || (item.tgt && isBinaryBuffer(tgtBuffer));

          if (binary) {
            files.push({
              path: item.relPath,
              action: item.action,
              conflict: item.conflict,
              binary: true,
              diff: '',
              added: 0,
              removed: 0,
            });
          } else {
            const curText = item.cur ? curBuffer.toString('utf8') : '';
            const tgtText = item.tgt ? tgtBuffer.toString('utf8') : '';
            const { diff, added, removed, truncated } = createUnifiedDiff(item.relPath, curText, tgtText);
            files.push({
              path: item.relPath,
              action: item.action,
              conflict: item.conflict,
              binary: false,
              diff,
              added,
              removed,
              ...(truncated ? { truncated: true } : {}),
            });
          }
        }

        return {
          checkpoint: summarizeCheckpoint(target),
          workingDirectory: scan.realRoot,
          isGitRepo: scan.isGitRepo,
          stateToken,
          files,
          skipped,
          counts: {
            total: files.length,
            create: createCount,
            modify: modifyCount,
            delete: deleteCount,
            conflicts: conflictCount,
          },
        };
      });
    },
    async applyRestore({ workingDirectory, checkpointId, stateToken, includePaths }) {
      return withStoreLock(checkpointDir, async () => {
        const { target, scan, stateToken: currentStateToken, items, skipped } = await computeDelta({ workingDirectory, checkpointId });
        if (stateToken && stateToken !== currentStateToken) {
          throw new Error('Os arquivos no disco mudaram após a prévia. Atualize a prévia antes de restaurar.');
        }

        const selection = Array.isArray(includePaths) ? new Set(includePaths.map(normalizeRelativeInput)) : null;
        const selected = selection ? items.filter(item => selection.has(item.relPath)) : items;
        if (!selected.length) {
          throw new Error('Selecione ao menos um arquivo para restaurar.');
        }

        // Verify all selected paths before modifying anything on disk.
        const planned = [];
        for (const item of selected) {
          if (isSecretPath(item.relPath)) continue;
          const resolved = await resolveWithinRoot(scan.realRoot, item.relPath, { mustExist: item.action === 'delete' });
          if (resolved.isSymlink) {
            throw new Error(`Link simbólico não pode ser sobrescrito ou removido na restauração: ${item.relPath}`);
          }
          let buffer = null;
          if (item.action === 'create' || item.action === 'modify') {
            buffer = await readBlob(item.tgt.hash);
          }
          planned.push({ ...item, resolved, buffer });
        }

        if (!planned.length) {
          throw new Error('Nenhum arquivo elegível para restauração.');
        }

        const preRestore = await captureLocked({
          workingDirectory: scan.realRoot,
          phase: 'pre-restore',
          kind: 'pre-restore',
          turnId: target.id,
          label: `Antes de restaurar (${target.label || target.phase})`,
          scan,
        });

        const dirsToPrune = new Set();
        const appliedPaths = [];
        for (const item of planned) {
          if (item.action === 'create' || item.action === 'modify') {
            await fs.mkdir(path.dirname(item.resolved.target), { recursive: true });
            const mode = item.tgt?.mode && item.tgt.mode > 0 ? item.tgt.mode : 0o644;
            await atomicWriteBuffer(item.resolved.target, item.buffer, mode);
            appliedPaths.push(item.relPath);
          } else {
            await fs.unlink(item.resolved.target);
            appliedPaths.push(item.relPath);
            dirsToPrune.add(path.dirname(item.resolved.target));
          }
        }

        const protectedRoots = new Set([
          scan.realRoot,
          path.join(scan.realRoot, '.git'),
          path.join(scan.realRoot, '.arsenal'),
        ]);
        const sortedDirs = Array.from(dirsToPrune).sort((a, b) => b.length - a.length);
        for (const startDir of sortedDirs) {
          let dir = startDir;
          while (dir && isInsideRoot(scan.realRoot, dir) && !protectedRoots.has(dir)) {
            try {
              await fs.rmdir(dir);
            } catch {
              break;
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
          }
        }

        return {
          checkpointId: preRestore.id,
          targetCheckpointId: target.id,
          appliedCount: appliedPaths.length,
          appliedPaths,
          skipped,
          isGitRepo: scan.isGitRepo,
        };
      });
    },
  };
}

module.exports = {
  MAX_CHECKPOINT_FILE_SIZE,
  MAX_WALK_FILES,
  MAX_CHECKPOINTS,
  MAX_BLOB_BYTES,
  isSecretPath,
  resolveWithinRoot,
  isGitRepository,
  scanWorkspace,
  createUnifiedDiff,
  createCheckpointStore,
};
