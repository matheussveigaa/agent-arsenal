// Varredura incremental e assíncrona de userData para a Telemetria.
// Uma única caminhada mede disco e descobre arquivos de sessão; o JSON de uma sessão só é
// relido quando mtime/tamanho mudam. O resultado é persistido para abrir a aba sem esperar.
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const CACHE_FILE_NAME = 'telemetry-cache.json';
const CACHE_VERSION = 1;
const FS_CONCURRENCY = 32;
const READ_CONCURRENCY = 16;
const PERSIST_INTERVAL_MS = 60_000;
const IGNORABLE_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < max && queue.length) {
      const { task, resolve, reject } = queue.shift();
      active += 1;
      task().then(resolve, reject).finally(() => {
        active -= 1;
        pump();
      });
    }
  };
  return task => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pump();
  });
}

async function ignoring(operation, fallback) {
  try {
    return await operation();
  } catch (error) {
    if (IGNORABLE_ERRORS.has(error.code)) return fallback;
    throw error;
  }
}

// Percorre `root` com I/O paralelo limitado. Links simbólicos são ignorados.
async function walkTree(root, { onFile, onDir, limit = createLimiter(FS_CONCURRENCY) }) {
  async function walk(dir, parts) {
    const entries = await limit(() => ignoring(() => fs.readdir(dir, { withFileTypes: true }), []));
    await Promise.all(entries.map(async entry => {
      if (entry.isSymbolicLink()) return;
      const childParts = [...parts, entry.name];
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        onDir(childParts);
        await walk(full, childParts);
      } else if (entry.isFile()) {
        const info = await limit(() => ignoring(() => fs.lstat(full), null));
        if (info?.isFile()) onFile(childParts, info, full);
      }
    }));
  }
  await walk(root, []);
}

// Reduz um registro de sessão aos campos usados na telemetria (cache pequeno e serializável).
function summarizeSession(record) {
  if (!record || typeof record !== 'object' || typeof record.id !== 'string') return null;
  const usage = record.usage && typeof record.usage === 'object'
    ? {
      total: record.usage.total,
      current: record.usage.current,
      nativeTotal: record.usage.nativeTotal,
      byProvider: record.usage.byProvider,
    }
    : undefined;
  const effectiveModel = record.effective?.model;
  return {
    id: record.id,
    driver: record.driver,
    agent: record.agent,
    mode: record.mode,
    model: record.model,
    effective: effectiveModel === undefined ? undefined : { model: effectiveModel },
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    usage,
  };
}

function isSessionFileName(name) {
  return name.endsWith('.json') && !name.endsWith('.chat.json') && !name.endsWith('.workflow.json');
}

// parts relativo a userData. Retorna { storageKey, inTrash } se for um JSON de sessão.
function classifySessionParts(parts) {
  if (parts[0] !== 'context-memory' || !isSessionFileName(parts[parts.length - 1] ?? '')) return null;
  if (parts.length === 6 && parts[2] === 'contexts' && parts[4] === 'sessions') return { storageKey: parts[1], inTrash: false };
  if (parts.length === 7 && parts[2] === 'trash' && parts[4] === 'payload' && parts[5] === 'sessions') return { storageKey: parts[1], inTrash: true };
  return null;
}

function emptyProject() {
  return { sizeBytes: 0, fileCount: 0, contexts: 0, handoffs: 0, trashSizeBytes: 0, trashCount: 0 };
}

function emptyScan() {
  return {
    scannedAt: 0,
    userDataExists: false,
    top: {},
    totalBytes: 0,
    totalFiles: 0,
    projects: {},
    personalSkills: { exists: false, kind: 'directory', sizeBytes: 0, fileCount: 0 },
    sessions: [],
  };
}

function createTelemetryScanner({ userDataDir, personalSkillsDir, cacheFileName = CACHE_FILE_NAME }) {
  const cacheFilePath = path.join(userDataDir, cacheFileName);
  let current = null;
  let entries = new Map(); // rel -> { m, s, summary }
  let inflight = null;
  let persisted = false;
  let lastPersistAt = 0;
  let lastStats = { files: 0, reads: 0, reused: 0, durationMs: 0 };

  function sessionsFromEntries(sessionFiles) {
    const sessions = [];
    for (const { rel, storageKey, inTrash } of sessionFiles) {
      const summary = entries.get(rel)?.summary;
      if (summary) sessions.push({ storageKey, inTrash, record: summary });
    }
    return sessions;
  }

  async function walkUserData() {
    const result = emptyScan();
    const sessionFiles = [];
    const limit = createLimiter(FS_CONCURRENCY);
    const rootInfo = await ignoring(() => fs.lstat(userDataDir), null);
    result.userDataExists = Boolean(rootInfo?.isDirectory());
    const project = key => (result.projects[key] ??= emptyProject());

    const onDir = parts => {
      if (parts.length === 1) result.top[parts[0]] ??= { kind: 'directory', sizeBytes: 0, fileCount: 0 };
      if (parts[0] !== 'context-memory') return;
      if (parts.length === 2) project(parts[1]);
      else if (parts.length === 4 && parts[2] === 'contexts') project(parts[1]).contexts += 1;
      else if (parts.length === 4 && parts[2] === 'trash') project(parts[1]).trashCount += 1;
    };

    const onFile = (parts, info) => {
      const topEntry = (result.top[parts[0]] ??= { kind: parts.length === 1 ? 'file' : 'directory', sizeBytes: 0, fileCount: 0 });
      topEntry.sizeBytes += info.size;
      topEntry.fileCount += 1;
      result.totalBytes += info.size;
      result.totalFiles += 1;
      if (parts[0] !== 'context-memory' || parts.length < 3) return;
      const stats = project(parts[1]);
      stats.sizeBytes += info.size;
      stats.fileCount += 1;
      if (parts[2] === 'trash') stats.trashSizeBytes += info.size;
      else if (parts.length === 6 && parts[2] === 'contexts' && parts[4] === 'handoffs' && parts[5].endsWith('.md')) stats.handoffs += 1;
      const session = classifySessionParts(parts);
      if (session) sessionFiles.push({ rel: parts.join('/'), m: info.mtimeMs, s: info.size, ...session });
    };

    await walkTree(userDataDir, { onFile, onDir, limit });
    return { result, sessionFiles };
  }

  async function walkPersonalSkills() {
    const stats = { exists: false, kind: 'directory', sizeBytes: 0, fileCount: 0 };
    const info = await ignoring(() => fs.lstat(personalSkillsDir), null);
    if (!info) return stats;
    if (!info.isDirectory()) return { exists: true, kind: 'file', sizeBytes: info.isFile() ? info.size : 0, fileCount: info.isFile() ? 1 : 0 };
    stats.exists = true;
    await walkTree(personalSkillsDir, {
      onDir: () => {},
      onFile: (_parts, fileInfo) => {
        stats.sizeBytes += fileInfo.size;
        stats.fileCount += 1;
      },
    });
    return stats;
  }

  async function resolveSessionEntries(sessionFiles) {
    const next = new Map();
    const limit = createLimiter(READ_CONCURRENCY);
    let reads = 0;
    await Promise.all(sessionFiles.map(async file => {
      const cached = entries.get(file.rel);
      if (cached && cached.m === file.m && cached.s === file.s) {
        next.set(file.rel, cached);
        return;
      }
      reads += 1;
      const summary = await limit(async () => {
        try {
          const raw = await fs.readFile(path.join(userDataDir, ...file.rel.split('/')), 'utf8');
          return summarizeSession(JSON.parse(raw));
        } catch {
          return null; // Arquivo malformado ou transitório: reavaliado quando mtime/tamanho mudarem.
        }
      });
      next.set(file.rel, { m: file.m, s: file.s, summary });
    }));
    entries = next;
    return reads;
  }

  async function runScan() {
    const startedAt = Date.now();
    const [{ result, sessionFiles }, personalSkills] = await Promise.all([walkUserData(), walkPersonalSkills()]);
    const reads = await resolveSessionEntries(sessionFiles);
    result.personalSkills = personalSkills;
    result.sessions = sessionsFromEntries(sessionFiles);
    result.scannedAt = Date.now();
    lastStats = {
      files: sessionFiles.length,
      reads,
      reused: sessionFiles.length - reads,
      durationMs: result.scannedAt - startedAt,
    };
    current = result;
    // Persistência faz parte da varredura (sem escrita solta depois que ela termina).
    await persist(false).catch(error => console.warn('Telemetry cache:', error.message));
    return result;
  }

  // Retorna a varredura em andamento (dedupe) ou inicia uma nova.
  function scan() {
    if (!inflight) {
      inflight = runScan().finally(() => { inflight = null; });
    }
    return inflight;
  }

  async function loadPersisted() {
    if (current || persisted) return current;
    persisted = true;
    try {
      const parsed = JSON.parse(await fs.readFile(cacheFilePath, 'utf8'));
      if (parsed?.version !== CACHE_VERSION || !parsed.scan || typeof parsed.entries !== 'object') return current;
      if (current) return current; // Uma varredura real terminou durante a leitura.
      entries = new Map(Object.entries(parsed.entries));
      const sessionFiles = [];
      for (const rel of entries.keys()) {
        const classified = classifySessionParts(rel.split('/'));
        if (classified) sessionFiles.push({ rel, ...classified });
      }
      current = { ...emptyScan(), ...parsed.scan, sessions: sessionsFromEntries(sessionFiles) };
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Telemetry cache load:', error.message);
    }
    return current;
  }

  async function writeCache(force) {
    if (!current || (!force && Date.now() - lastPersistAt < PERSIST_INTERVAL_MS)) return;
    lastPersistAt = Date.now();
    const { sessions: _sessions, ...scanData } = current;
    const payload = JSON.stringify({ version: CACHE_VERSION, scan: scanData, entries: Object.fromEntries(entries) });
    const tmp = `${cacheFilePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await fs.rename(tmp, cacheFilePath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // userData removido: nada para persistir.
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  // Gravações serializadas: rename concorrente sobre o mesmo destino falha com EPERM no Windows.
  let persistQueue = Promise.resolve();
  function persist(force) {
    const job = persistQueue.then(() => writeCache(force));
    persistQueue = job.catch(() => {});
    return job;
  }

  return {
    cacheFilePath,
    scan,
    loadPersisted,
    flush: () => persist(true),
    current: () => current,
    isScanning: () => inflight !== null,
    stats: () => ({ ...lastStats }),
  };
}

module.exports = {
  CACHE_FILE_NAME,
  createLimiter,
  createTelemetryScanner,
  emptyScan,
  summarizeSession,
  walkTree,
};
